import { decode, neventEncode, npubEncode } from 'nostr-tools/nip19'
import {
  type Event,
  finalizeEvent,
  getPublicKey,
  validateEvent,
  verifyEvent,
} from 'nostr-tools/pure'

import { errMsg } from '../../core/errors'
import { firstLink } from './count'
import {
  among,
  ApiError,
  type FileThere,
  jsonOrThrow,
  type MediaFile,
  type Metrics,
  must,
  type OnAccount,
  type Platform,
  type PlatformCtx,
  type PublishPart,
  type RemoteReply,
  type ReplyFile,
  SetupError,
  tagOf,
  type TheirReply,
  unclear,
  uploadEach,
} from './types'

// Nostr has no company and no accounts: a key signs each note, and relays (servers anyone can run)
// keep and pass on what they are sent. Each thing the account does is an "event" of some kind.
const [PROFILE, NOTE, FOLLOWS, DELETE, REPOST, LIKE] = [0, 1, 3, 5, 6, 7]
const [MUTED, RELAYS, SERVERS, SIGN_IN, UPLOAD] = [10_000, 10_002, 10_063, 22_242, 24_242]

/** Where most people are. */
const USUAL = ['wss://relay.damus.io', 'wss://relay.primal.net', 'wss://nos.lol']
/** Keeps everyone's name and list of relays. */
const INDEX = 'wss://purplepag.es'
/** Keeps the photos and videos, which a note only links to. */
const FILES = 'https://blossom.primal.net'
/** The most a relay gives at once. */
const PAGE = 500

type Filter = { kinds: number[]; authors?: string[]; since?: number; until?: number } & Record<
  string,
  unknown
>
type Token = { relays: string[]; files?: string }
type Tags = string[][]

const seconds = (d: Date | number) => Math.floor(+d / 1000)
const now = () => seconds(Date.now())
const host = (url: string) => new URL(url).host

function keyOf(ctx: PlatformCtx): Uint8Array {
  const typed = ctx.keys.privateKey?.trim() ?? ''
  if (/^npub1/i.test(typed))
    throw new SetupError(
      'This is your public key, which everyone may see. Paste the private one: it starts with nsec1.',
    )
  if (/^[0-9a-f]{64}$/i.test(typed)) return Uint8Array.fromHex(typed)
  try {
    const { type, data } = decode(typed.toLowerCase())
    if (type === 'nsec') return data
  } catch {}
  throw new SetupError('This is not a private key of Nostr. It starts with nsec1.')
}
const me = (ctx: PlatformCtx) => getPublicKey(keyOf(ctx))

const sign = (ctx: PlatformCtx, kind: number, content: string, tags: Tags, at = now()) =>
  finalizeEvent({ kind, content, tags, created_at: at }, keyOf(ctx))

/** The relays typed, as many people do: with commas, spaces or lines between them, and no wss://. */
function typedRelays(ctx: PlatformCtx) {
  const typed = (ctx.keys.relays ?? '').split(/[\s,]+/).filter(Boolean)
  return typed.map((r) => {
    const url = /^wss?:\/\//i.test(r) ? r : `wss://${r}`
    if (!URL.canParse(url)) throw new SetupError(`“${r}” is not the address of a relay.`)
    return url
  })
}
/** Those typed, else those the account names in its own list, else the usual ones. */
function relaysOf(ctx: PlatformCtx): string[] {
  const typed = typedRelays(ctx)
  if (typed.length) return typed
  const own = (ctx.token as Token | undefined)?.relays
  return own?.length ? own : USUAL
}

/** Where to look for who someone is. */
const known = (ctx: PlatformCtx) => [...new Set([...relaysOf(ctx), ...USUAL, INDEX])]

/** Where people may have answered: many write only to the usual ones. */
const wide = (ctx: PlatformCtx) => (typedRelays(ctx).length ? relaysOf(ctx) : known(ctx))

/** Tells a relay something, and hears it until `hear` gives an answer. Signs in where it asks for that. */
function talk<T>(
  ctx: PlatformCtx,
  relay: string,
  first: unknown[],
  hear: (m: any[], say: (m: unknown[]) => void) => T | undefined,
) {
  return new Promise<T>((ok, no) => {
    const ws = ctx.socket(relay)
    let over = false
    let challenge = ''
    let signIn: Event | undefined
    const say = (m: unknown[]) => {
      late.refresh()
      ws.send(JSON.stringify(m))
    }
    const end = (f: () => void) => {
      over = true
      clearTimeout(late)
      ws.close()
      f()
    }
    const fail = (why: string) => end(() => no(new Error(`${host(relay)} ${why}`)))
    // Once it was told something, it may have taken it.
    let told = false
    const silent = (why: string) => {
      const e = new Error(`${host(relay)} ${why}`)
      if (told) unclear(e)
      end(() => no(e))
    }
    const late = setTimeout(() => silent('did not answer'), 10_000)
    ws.addEventListener('open', () => {
      told = true
      say(first)
    })
    for (const x of ['error', 'close'])
      ws.addEventListener(x, () => silent(told ? 'did not answer' : 'cannot be reached'))
    ws.addEventListener('message', ({ data }) => {
      if (over) return
      try {
        const m = JSON.parse(String(data))
        if (m[0] === 'AUTH') challenge = m[1]
        else if (m[0] === 'OK' && m[1] === signIn?.id)
          m[2] ? say(first) : fail(`lets this account not in: ${m[3]}`)
        else if (
          String(m[0] === 'OK' ? m[3] : m[2]).startsWith('auth-required') &&
          challenge &&
          !signIn
        ) {
          const tags = [
            ['relay', relay],
            ['challenge', challenge],
          ]
          say(['AUTH', (signIn = sign(ctx, SIGN_IN, '', tags))])
        } else {
          const heard = hear(m, say)
          if (heard !== undefined) end(() => ok(heard))
        }
      } catch (e) {
        fail(errMsg(e))
      }
    })
  })
}

/** What each relay said, or one failure when none did. */
async function each<T>(relays: string[], fn: (relay: string) => Promise<T>) {
  const all = await Promise.allSettled(relays.map(fn))
  const said = all.filter((r) => r.status === 'fulfilled').map((r) => r.value)
  if (!said.length)
    throw new ApiError(
      `No relay took part: ${all.map((r) => errMsg((r as PromiseRejectedResult).reason)).join('; ')}`,
      503,
    )
  return said
}

/** The events the relays have, the newest first. `most`: how many are enough. */
async function ask(
  ctx: PlatformCtx,
  filter: Filter,
  { most = 20 * PAGE, relays = relaysOf(ctx) } = {},
): Promise<Event[]> {
  const limit = Math.min(most, PAGE)
  const all = await each(relays, (relay) => {
    const got = new Map<string, Event>()
    let page = 0
    let before = 0
    let until: number | undefined
    return talk(ctx, relay, ['REQ', 'wp', { ...filter, limit }], (m, say) => {
      if (m[0] === 'EVENT') {
        page++
        if (!validateEvent(m[2])) return // not an event at all
        got.set((m[2] as Event).id, m[2] as Event)
        until = Math.min(until ?? Infinity, m[2].created_at)
      } else if (m[0] === 'CLOSED') throw new Error(`refused the question: ${m[2]}`)
      else if (m[0] === 'EOSE') {
        // Some relays give fewer at once than asked for.
        const more = page >= Math.min(limit, 50) && got.size > before && got.size < most
        page = 0
        before = got.size
        // The same second again: what it shares with the page before is there already.
        if (more) say(['REQ', 'wp', { ...filter, limit, until }])
        else return [...got.values()]
      }
    })
  })
  const once = new Map(all.flat().map((e) => [e.id, e]))
  return [...once.values()].toSorted((a, b) => b.created_at - a.created_at)
}

/** Sends an event to all relays. One that took it is enough: apps read from several. */
async function tell(ctx: PlatformCtx, what: string, event: Event) {
  const refused: string[] = []
  let maybe = false
  await each(relaysOf(ctx), (relay) =>
    talk(ctx, relay, ['EVENT', event], (m) => {
      if (m[0] !== 'OK' || m[1] !== event.id) return
      if (m[2] || m[3]?.startsWith('duplicate')) return true
      refused.push(m[3])
      throw new Error(`refused it: ${m[3]}`)
    }).catch((e) => {
      maybe ||= !!e.unclear
      throw e
    }),
  ).catch((e) => {
    const error = new ApiError(
      `${what} failed. ${errMsg(e)}`,
      // Said by all that answered, but for "slow down": it stays that way.
      refused.length && !refused.some((r) => /^(rate-limited|error)/.test(r)) ? 400 : 503,
    )
    throw maybe ? unclear(error) : error
  })
  return event.id
}

/** The newest of each kind, which takes the place of those before it. */
const newestOf = (all: Event[], kind: number, author?: string) =>
  all.find((e) => e.kind === kind && (!author || e.pubkey === author) && verifyEvent(e))

type Profile = { name: string; handle: string; picture?: string }
function profileOf(key: string, e: Event | undefined): Profile {
  let p: any = {}
  try {
    p = JSON.parse(e?.content ?? '{}') ?? {}
  } catch {}
  const npub = npubEncode(key)
  const short = `${npub.slice(0, 10)}…${npub.slice(-4)}`
  const text = (x: unknown) => (typeof x === 'string' ? x.trim() : '')
  return {
    name: text(p.display_name) || text(p.name) || short,
    handle: text(p.nip05).replace(/^_@/, '') || short,
    picture: text(p.picture).startsWith('https://') ? text(p.picture) : undefined,
  }
}
/** Who these keys are. */
async function whoAre(ctx: PlatformCtx, keys: string[]) {
  const all = keys.length
    ? await ask(ctx, { kinds: [PROFILE], authors: keys }, { most: PAGE, relays: known(ctx) }).catch(
        () => [],
      )
    : []
  return new Map(keys.map((k) => [k, profileOf(k, newestOf(all, PROFILE, k))]))
}

/** Someone's key in a text, as people paste it. */
const WHO = /(?<![\w/:.])(?:nostr:|@)?((?:npub|nprofile)1[0-9a-z]{50,})/g
function keyIn(code: string) {
  try {
    const d = decode(code)
    return d.type === 'npub' ? d.data : d.type === 'nprofile' ? d.data.pubkey : undefined
  } catch {}
}

/** The words as apps read them, with the tags that make its #tags and people work. */
function wordsOf(text: string) {
  const people = new Set<string>()
  const content = text.replace(WHO, (m, code: string) => {
    const key = keyIn(code)
    if (!key) return m
    people.add(key)
    return `nostr:${code}`
  })
  const topics = [...content.matchAll(/(?<=^|\s)#([\p{L}\p{M}\p{N}_]+)/gu)].map((m) =>
    m[1].toLowerCase(),
  )
  const tags = [...[...people].map((p) => ['p', p]), ...[...new Set(topics)].map((t) => ['t', t])]
  return { content, tags }
}

/** Puts a file on the media server, and gives its link with what apps want to know of it. */
async function upload(ctx: PlatformCtx, m: MediaFile): Promise<string[]> {
  const server = ctx.keys.files?.trim() || (ctx.token as Token | undefined)?.files || FILES
  const hash = new Bun.CryptoHasher('sha256')
  for await (const chunk of m.file.stream()) hash.update(chunk)
  const sha = hash.digest('hex')
  const tags = [
    ['t', 'upload'],
    ['x', sha],
    ['expiration', String(now() + 3600)],
  ]
  const pass = JSON.stringify(sign(ctx, UPLOAD, 'Upload a file', tags))
  const res = await ctx.fetch(`${server.replace(/\/+$/, '')}/upload`, {
    method: 'PUT',
    headers: {
      'authorization': `Nostr ${Buffer.from(pass).toString('base64url')}`,
      'content-type': m.mime,
      'x-sha-256': sha,
    },
    body: m.file,
  })
  const what = `Upload to ${host(server)}`
  const why = res.headers.get('x-reason')
  if (!res.ok && why) throw new ApiError(`${what} failed: ${why} (${res.status})`, res.status)
  const { url } = await jsonOrThrow(res, what)
  return [
    'imeta',
    `url ${must(url, what)}`,
    `m ${m.mime}`,
    `x ${sha}`,
    ...(m.width && m.height ? [`dim ${m.width}x${m.height}`] : []),
    ...(m.alt ? [`alt ${m.alt.replace(/\s+/g, ' ')}`] : []),
  ]
}
const linkOf = (imeta: string[]) => imeta.find((x) => x.startsWith('url '))?.slice(4)

const FILE = /https?:\/\/\S+?\.(?:(jpe?g|png|webp|gif|avif)|mp4|mov|webm)(?:\?\S*)?(?=\s|$)/gi
/** The words of a note without the links of its files, and those files. */
function read(e: Event, names?: Map<string, Profile>) {
  const alts = new Map(
    e.tags
      .filter((t) => t[0] === 'imeta')
      .map((t) => [linkOf(t), t.find((x) => x.startsWith('alt '))?.slice(4)]),
  )
  const files: (ReplyFile & { url: string })[] = []
  const text = e.content
    .replace(FILE, (url: string, photo?: string) => {
      const picture = photo && url.startsWith('https:') ? url : undefined
      files.push({ kind: photo ? 'photo' : 'video', url, picture, alt: alts.get(url) })
      return ''
    })
    .replace(WHO, (m, code: string) => {
      const name = names?.get(keyIn(code) ?? '')?.name
      return name ? `@${name}` : m
    })
    .trim()
  return { text, files }
}

/** What a note answers, and the one its conversation began with. */
function answered(e: Event) {
  const all = e.tags.filter((t) => t[0] === 'e' && t[3] !== 'mention')
  const root = all.find((t) => t[3] === 'root') ?? all[0]
  const to = all.find((t) => t[3] === 'reply') ?? (root?.[3] === 'root' ? root : all.at(-1))
  return { root: root?.[1], to: to?.[1] }
}

const urlOf = (ctx: PlatformCtx, id: string, author: string) =>
  `https://njump.me/${neventEncode({ id, author, relays: relaysOf(ctx).slice(0, 1) })}`

/** The tags of an answer to `to`, in the conversation that began with `root`. */
const under = (relay: string, root: string, to: string): Tags => [
  ['e', root, relay, 'root'],
  ...(to === root ? [] : [['e', to, relay, 'reply']]),
]

async function newNote(ctx: PlatformCtx, part: PublishPart, files: Tags) {
  let { text } = part
  const tags: Tags = []
  const link = part.quotes && firstLink(text)
  if (link) {
    const relays = relaysOf(ctx).slice(0, 1)
    text = text.replace(
      link,
      `nostr:${neventEncode({ id: part.quotes!, relays, author: me(ctx) })}`,
    )
    tags.push(['q', part.quotes!, relays[0], me(ctx)])
  }
  const words = wordsOf(text)
  if (part.warning || part.sensitive)
    tags.push(['content-warning', part.warning || part.sensitive!])
  return {
    content: [words.content, files.map(linkOf).join('\n')].filter(Boolean).join('\n\n'),
    tags: [...tags, ...words.tags, ...files],
  }
}

/** Notes of others as the Inbox keeps them. */
async function theirReplies(ctx: PlatformCtx, found: Event[]): Promise<TheirReply[]> {
  const id = me(ctx)
  const muted = await ask(ctx, { kinds: [MUTED], authors: [id] }, { most: 5 }).catch(() => [])
  const away = new Set(
    newestOf(muted, MUTED)
      ?.tags.filter((t) => t[0] === 'p')
      .map((t) => t[1]),
  )
  // Anyone can claim to be anyone: only the signature tells.
  const notes = found.filter((e) => e.pubkey !== id && verifyEvent(e))
  const named = notes.flatMap((e) =>
    [...e.content.matchAll(WHO)].map((m) => keyIn(m[1])).filter((k) => k !== undefined),
  )
  const people = await whoAre(ctx, [...new Set([...notes.map((e) => e.pubkey), ...named])])
  return notes.map((e) => {
    const { root, to } = answered(e)
    const quoted = e.tags.find((t) => t[0] === 'q')?.[1]
    const { name, handle } = people.get(e.pubkey)!
    return {
      remoteId: e.id,
      threadKey: `nostr:${e.pubkey}:${root ?? e.id}`,
      postRemoteId: to ?? quoted,
      authorName: name,
      authorHandle: handle,
      ...read(e, people),
      // Its author sets the time.
      createdAt: new Date(Math.min(e.created_at * 1000, Date.now())),
      replyRef: JSON.stringify({ id: e.id, root: root ?? e.id, by: e.pubkey }),
      url: urlOf(ctx, e.id, e.pubkey),
      unwanted: away.has(e.pubkey),
    }
  })
}

export const nostr: Platform = {
  id: 'nostr',
  name: 'Nostr',
  short: 'n',
  limit: 10_000,
  about: 'Post notes on Nostr, and answer what people say to them.',
  hint: 'Paste the private key of your Nostr account.',
  fields: [
    { key: 'privateKey', label: 'Private key', placeholder: 'nsec1…', secret: true },
    {
      key: 'relays',
      label: 'Relays (only if not those of your account)',
      placeholder: 'relay.damus.io, nos.lol',
      secret: false,
      loose: true,
      optional: true,
    },
    {
      key: 'files',
      label: 'Media server (Blossom)',
      placeholder: FILES,
      secret: false,
      loose: true,
      optional: true,
    },
  ],
  guide: () => [
    {
      title: 'Copy your private key',
      text: 'Your Nostr app has it in its settings, under Keys or Backup. It starts with nsec1. No Nostr account yet? Make one in an app such as Primal or Damus first.',
      link: { href: 'https://nostrapps.com', label: 'Nostr apps' },
      perms: true,
    },
    {
      title: 'Know what you give',
      text: 'On Nostr this key is the account, and it can never be changed. Whoever has it can post as you for good. It stays on your server and in its backups, so set a backup password.',
    },
  ],
  permissions: [
    {
      id: 'key',
      label: 'Private key',
      why: 'Signs your posts and replies. Nostr has no keys that can do less, and none that you can revoke.',
      need: 'required',
    },
  ],
  oauth: false,
  threads: 'replies',
  firstComment: true,
  warning: 'own',
  sensitive: true,
  impressions: false,
  media: { maxImages: 20, mixed: true, keepsExif: true, maxVideoBytes: 100_000_000 },

  async test(ctx) {
    const id = me(ctx)
    if (ctx.keys.files && !/^https?:\/\/[^/]/.test(ctx.keys.files))
      throw new SetupError('The address of the media server starts with https://')
    const all = await ask(
      ctx,
      { kinds: [PROFILE, RELAYS, SERVERS], authors: [id] },
      { most: 50, relays: known(ctx) },
    )
    // Only addresses on the internet: the list may have been written by another app long ago.
    const listed = (kind: number, tag: string, start: RegExp) =>
      (newestOf(all, kind)?.tags ?? [])
        .filter((t) => t[0] === tag && start.test(t[1]) && URL.canParse(t[1]))
        .map((t) => t[1])
    const relays = listed(RELAYS, 'r', /^wss:\/\/(?!localhost|[\d.]+[:/]|\[)[^/]+\.[^/]+/i)
    const [files] = listed(SERVERS, 'server', /^https:\/\/(?!localhost|[\d.]+[:/]|\[)[^/]+\.[^/]+/i)
    ctx.saveToken({ relays: [...new Set(relays)].slice(0, 8), files } satisfies Token)
    return { id, ...profileOf(id, newestOf(all, PROFILE)) }
  },

  async publish(ctx, parts, progress) {
    // Its relays are not known after a change of the keys that was not tested.
    if (!ctx.token) await nostr.test(ctx)
    const [relay] = relaysOf(ctx)
    const ids = [...progress.done]
    // Apps sort by the second a note was made in: each part needs one of its own.
    let at = now() - parts.length
    for (const [i, part] of parts.entries()) {
      if (ids[i]) continue
      const files = await uploadEach(part.media, (m) => upload(ctx, m))
      const { content, tags } = await newNote(ctx, part, files)
      if (i) tags.push(...under(relay, ids[0], ids[i - 1]), ['p', me(ctx)])
      const note = sign(ctx, NOTE, content, tags, ++at)
      progress.sending(i)
      ids[i] = await tell(ctx, 'Nostr post', note)
      progress.created(i, ids[i])
    }
    return { id: ids[0], url: urlOf(ctx, ids[0], me(ctx)) }
  },

  async remove(ctx, { id }) {
    const tags = [
      ['e', id],
      ['k', String(NOTE)],
    ]
    await tell(ctx, 'Taking the post off Nostr', sign(ctx, DELETE, '', tags))
  },

  async find(ctx, { text, since, done }) {
    const all = await ask(ctx, { kinds: [NOTE], authors: [me(ctx)], since: seconds(since) - 60 })
    const { content } = wordsOf(text)
    return among(all, done, (e: Event) =>
      // The link of a quoted post became its name there.
      e.tags.some((t) => t[0] === 'q')
        ? content.startsWith(e.content.split('nostr:nevent1')[0])
        : content
          ? e.content.startsWith(content)
          : e.tags.some((t) => t[0] === 'imeta'),
    )
  },

  async fetchReplies(ctx, since) {
    const id = me(ctx)
    const from = seconds(since)
    const [theirs, own] = await Promise.all([
      ask(ctx, { 'kinds': [NOTE], '#p': [id], 'since': from }, { relays: wide(ctx) }),
      ask(ctx, { kinds: [NOTE], authors: [id], since: from }),
    ])
    const out: RemoteReply[] = await theirReplies(ctx, theirs)
    for (const e of own.filter((e) => e.pubkey === id && verifyEvent(e))) {
      const { to } = answered(e)
      if (to)
        out.push({
          mine: true,
          remoteId: e.id,
          postRemoteId: to,
          ...read(e),
          createdAt: new Date(e.created_at * 1000),
          url: urlOf(ctx, e.id, id),
        })
    }
    return out
  },

  async watch(ctx, word, since) {
    const tag = tagOf(word).toLowerCase()
    const filter = { 'kinds': [NOTE], '#t': [tag], 'since': seconds(since) }
    return theirReplies(ctx, await ask(ctx, filter, { most: 40, relays: wide(ctx) }))
  },

  replyPhoto: upload,
  async reply(ctx, replyRef, text, photo) {
    const ref = JSON.parse(replyRef)
    const { content, tags } = wordsOf(text)
    const files: Tags = photo ? [photo] : []
    const note = sign(ctx, NOTE, [content, ...files.map(linkOf)].filter(Boolean).join('\n\n'), [
      ...under(relaysOf(ctx)[0], ref.root, ref.id),
      ['p', ref.by],
      ...tags,
      ...files,
    ])
    return { id: await tell(ctx, 'Nostr reply', note) }
  },

  async like(ctx, { id, ref, liked }, on) {
    const its = (what: string, kind: number) => [
      ['e', what],
      ['k', String(kind)],
    ]
    return tell(
      ctx,
      'Nostr like',
      on
        ? sign(ctx, LIKE, '+', [...its(id, NOTE), ['p', JSON.parse(ref).by]])
        : sign(ctx, DELETE, '', its(liked!, LIKE)),
    )
  },

  async repost(ctx, id) {
    const [note] = await ask(ctx, { kinds: [NOTE], ids: [id] }, { most: 1 })
    if (!note) throw new ApiError('The post is no longer on your relays.', 404)
    const tags = [
      ['e', id, relaysOf(ctx)[0]],
      ['p', note.pubkey],
    ]
    await tell(ctx, 'Nostr repost', sign(ctx, REPOST, JSON.stringify(note), tags))
  },

  async posts(ctx, since) {
    const id = me(ctx)
    const all = await ask(
      ctx,
      { kinds: [NOTE], authors: [id], ...(since && { since: seconds(since) }) },
      { most: 100 },
    )
    return all.filter(verifyEvent).map((e): OnAccount => {
      const { text, files } = read(e)
      const warning = e.tags.find((t) => t[0] === 'content-warning')
      return {
        id: e.id,
        url: urlOf(ctx, e.id, id),
        at: new Date(e.created_at * 1000),
        text,
        after: answered(e).to,
        warning: warning && (warning[1] || 'Sensitive'),
        files: files.some((f) => f.kind === 'video')
          ? 'video'
          : files.length
            ? files.length > 1
              ? 'photos'
              : 'photo'
            : undefined,
      }
    })
  },

  async filesOn(ctx, id): Promise<FileThere[]> {
    const [note] = await ask(ctx, { kinds: [NOTE], ids: [id] }, { most: 1 })
    return note ? read(note).files.map(({ url, alt }) => ({ url, alt })) : []
  },

  /** What the relays that count know: each has only some of the followers. */
  async followers(ctx) {
    const filter = { 'kinds': [FOLLOWS], '#p': [me(ctx)] }
    const counts = await each(wide(ctx), (relay) =>
      talk(ctx, relay, ['COUNT', 'wp', filter], (m) => {
        if (m[0] === 'COUNT') return Number(m[2]?.count)
        if (m[0] === 'CLOSED' || m[0] === 'NOTICE') throw new Error('does not count')
      }),
    ).catch(() => [])
    return counts.length ? Math.max(...counts) : undefined
  },

  async metrics(ctx, ids) {
    const id = me(ctx)
    const out: Record<string, Metrics> = {}
    const who: Record<string, Set<string>> = {}
    for (const x of ids) out[x] = { likes: 0, reposts: 0, replies: 0 }
    const count = (post: string | undefined, what: 'likes' | 'reposts' | 'replies', e: Event) => {
      // The parts of a thread count as answers here, as everywhere: Analytics takes them off.
      if (!post || !out[post] || (e.pubkey === id && what !== 'replies')) return
      // One like of each person, but every answer.
      const seen = (who[`${what} ${post}`] ??= new Set())
      seen.add(what === 'replies' ? e.id : e.pubkey)
      out[post][what] = seen.size
    }
    for (let i = 0; i < ids.length; i += 50) {
      const some = ids.slice(i, i + 50)
      const [about, quotes] = await Promise.all([
        ask(ctx, { 'kinds': [NOTE, REPOST, LIKE], '#e': some }, { relays: wide(ctx) }),
        ask(ctx, { 'kinds': [NOTE], '#q': some }, { relays: wide(ctx) }),
      ])
      for (const e of about) {
        if (e.kind === NOTE) count(answered(e).to, 'replies', e)
        else if (e.content !== '-')
          count(e.tags.findLast((t) => t[0] === 'e')?.[1], e.kind === LIKE ? 'likes' : 'reposts', e)
      }
      for (const e of quotes) count(e.tags.find((t) => t[0] === 'q')?.[1], 'reposts', e)
    }
    return out
  },
}
