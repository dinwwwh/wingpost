import { decode, naddrEncode, neventEncode, npubEncode } from 'nostr-tools/nip19'
import {
  type Event,
  finalizeEvent,
  getPublicKey,
  validateEvent,
  verifyEvent,
} from 'nostr-tools/pure'

import { errMsg } from '../../core/errors'
import { placed } from '../photo-places'
import { articleOf, asImage, asMarkdown, type Photos, photosIn } from './article'
import { articleWords, firstLink } from './count'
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
// What people say to an article is no note, and passing one on is no repost.
const [PASSED_ON, COMMENT, ARTICLE] = [16, 1111, 30_023]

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

const FILE = /^\S+?\.(?:(jpe?g|png|webp|gif|avif)|mp4|mov|webm)(?:\?\S*)?$/i
/** The words of a note without the links of its files, and those files. */
function read(e: Event, names?: Map<string, Profile>) {
  const alts = new Map(
    e.tags
      .filter((t) => t[0] === 'imeta')
      .map((t) => [linkOf(t), t.find((x) => x.startsWith('alt '))?.slice(4)]),
  )
  const files: (ReplyFile & { url: string })[] = []
  const text = e.content
    .replace(/\S+/g, (word) => {
      const at = word.search(/https?:\/\//i)
      const [url, photo] = (at >= 0 && FILE.exec(word.slice(at))) || []
      if (!url) return word
      const picture = photo && url.startsWith('https:') ? url : undefined
      files.push({ kind: photo ? 'photo' : 'video', url, picture, alt: alts.get(url) })
      return word.slice(0, at)
    })
    .replace(WHO, (m, code: string) => {
      const name = names?.get(keyIn(code) ?? '')?.name
      return name ? `@${name}` : m
    })
    .trim()
  return { text, files }
}

/** An article keeps its address when it changes: "30023:<who>:<its name>". A note has only an id. */
const isArticle = (id: string | undefined): id is string => !!id?.startsWith(`${ARTICLE}:`)
const addressOf = (e: Event) =>
  e.kind === ARTICLE
    ? `${ARTICLE}:${e.pubkey}:${e.tags.find((t) => t[0] === 'd')?.[1] ?? ''}`
    : e.id
/** What finds a note or an article. */
function one(id: string): Filter {
  if (!isArticle(id)) return { kinds: [NOTE, COMMENT], ids: [id] }
  const [, author, ...name] = id.split(':')
  return { 'kinds': [ARTICLE], 'authors': [author], '#d': [name.join(':')] }
}
/** The tag that leads to it. */
const to = (id: string, ...more: string[]) => [isArticle(id) ? 'a' : 'e', id, ...more]

/** What a note or a comment answers, and the one its conversation began with. */
function answered(e: Event) {
  const tag = (name: string) => e.tags.find((t) => t[0] === name)?.[1]
  if (e.kind === COMMENT) {
    const root = tag('A') ?? tag('E')
    return { root, to: tag('k') === String(COMMENT) ? tag('e') : (tag('a') ?? tag('e') ?? root) }
  }
  const all = e.tags.filter((t) => /^[ea]$/.test(t[0]) && t[3] !== 'mention')
  const root = all.find((t) => t[3] === 'root') ?? all[0]
  const near = all.find((t) => t[3] === 'reply') ?? (root?.[3] === 'root' ? root : all.at(-1))
  return { root: root?.[1], to: near?.[1] }
}

/** How a note or an article is named in a link, or in the words of another. */
function codeOf(ctx: PlatformCtx, id: string, author = me(ctx)) {
  const relays = relaysOf(ctx).slice(0, 1)
  if (!isArticle(id)) return neventEncode({ id, author, relays })
  const [, pubkey, ...name] = id.split(':')
  return naddrEncode({ kind: ARTICLE, pubkey, identifier: name.join(':'), relays })
}
const urlOf = (ctx: PlatformCtx, id: string, author?: string) =>
  `https://njump.me/${codeOf(ctx, id, author)}`

/** The tags of an answer to `near`, in the conversation that began with `root`. */
const under = (relay: string, root: string, near: string): Tags => [
  to(root, relay, 'root'),
  ...(near === root ? [] : [to(near, relay, 'reply')]),
]
/** The same of a comment: `root` has the tags for what all of them are under. */
const comment = (root: Tags, parent: Tags): Tags => [
  ...root.map(([name, ...rest]) => [name.toUpperCase(), ...rest]),
  ...parent,
]

async function newNote(ctx: PlatformCtx, part: PublishPart, files: Tags) {
  let { text } = part
  const tags: Tags = []
  const link = part.quotes && firstLink(text)
  if (link) {
    text = text.replace(link, `nostr:${codeOf(ctx, part.quotes!)}`)
    tags.push(['q', part.quotes!, relaysOf(ctx)[0], me(ctx)])
  }
  const words = wordsOf(text)
  if (part.warning || part.sensitive)
    tags.push(['content-warning', part.warning || part.sensitive!])
  return {
    content: [words.content, files.map(linkOf).join('\n')].filter(Boolean).join('\n\n'),
    tags: [...tags, ...words.tags, ...files],
  }
}

type Ref = { id: string; root: string; by: string; top?: Tags }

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
      replyRef: JSON.stringify({
        id: e.id,
        root: root ?? e.id,
        by: e.pubkey,
        // An answer to a comment says what all of them are under.
        ...(e.kind === COMMENT && { top: e.tags.filter((t) => /^[A-Z]$/.test(t[0])) }),
      } satisfies Ref),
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
    const there = await ask(ctx, one(id))
    const tags = [to(id), ['k', String(isArticle(id) ? ARTICLE : (there[0]?.kind ?? NOTE))]]
    // Some relays only delete what is named by its own id.
    if (isArticle(id)) tags.unshift(...there.map((e) => to(e.id)))
    await tell(ctx, 'Taking the post off Nostr', sign(ctx, DELETE, '', tags))
  },

  async find(ctx, { text, since, done }) {
    const all = await ask(ctx, { kinds: [NOTE], authors: [me(ctx)], since: seconds(since) - 60 })
    const { content } = wordsOf(text)
    return among(all, done, (e: Event) =>
      // The link of a quoted post became its name there.
      e.tags.some((t) => t[0] === 'q')
        ? content.startsWith(e.content.split(/nostr:(?:nevent|naddr)1/)[0])
        : content
          ? e.content.startsWith(content)
          : e.tags.some((t) => t[0] === 'imeta'),
    )
  },

  async fetchReplies(ctx, since) {
    const id = me(ctx)
    const from = seconds(since)
    const [theirs, deeper, own] = await Promise.all([
      ask(ctx, { 'kinds': [NOTE, COMMENT], '#p': [id], 'since': from }, { relays: wide(ctx) }),
      // Comments that answer others, under an article.
      ask(ctx, { 'kinds': [COMMENT], '#P': [id], 'since': from }, { relays: wide(ctx) }),
      ask(ctx, { kinds: [NOTE, COMMENT], authors: [id], since: from }),
    ])
    const all = new Map([...theirs, ...deeper].map((e) => [e.id, e]))
    const out: RemoteReply[] = await theirReplies(ctx, [...all.values()])
    for (const e of own.filter((e) => e.pubkey === id && verifyEvent(e))) {
      const { to: post } = answered(e)
      if (post)
        out.push({
          mine: true,
          remoteId: e.id,
          postRemoteId: post,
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
    const { id, root, by, top } = JSON.parse(replyRef) as Ref
    const { content, tags } = wordsOf(text)
    const files: Tags = photo ? [photo] : []
    const [relay] = relaysOf(ctx)
    const words = [content, ...files.map(linkOf)].filter(Boolean).join('\n\n')
    const note = sign(ctx, top ? COMMENT : NOTE, words, [
      ...(top
        ? comment(top, [
            ['e', id, relay, by],
            ['k', String(COMMENT)],
          ])
        : under(relay, root, id)),
      ['p', by],
      ...tags,
      ...files,
    ])
    return { id: await tell(ctx, 'Nostr reply', note) }
  },

  async like(ctx, { id, ref, liked }, on) {
    const { by, top } = JSON.parse(ref) as Ref
    const its = (what: string, kind: number) => [
      ['e', what],
      ['k', String(kind)],
    ]
    return tell(
      ctx,
      'Nostr like',
      on
        ? sign(ctx, LIKE, '+', [...its(id, top ? COMMENT : NOTE), ['p', by]])
        : sign(ctx, DELETE, '', its(liked!, LIKE)),
    )
  },

  async repost(ctx, id) {
    const [note] = await ask(ctx, one(id), { most: 1 })
    if (!note) throw new ApiError('The post is no longer on your relays.', 404)
    const [relay] = relaysOf(ctx)
    const tags = [
      ['e', note.id, relay],
      ['p', note.pubkey],
      ...(isArticle(id) ? [to(id, relay), ['k', String(ARTICLE)]] : []),
    ]
    const kind = isArticle(id) ? PASSED_ON : REPOST
    await tell(ctx, 'Nostr repost', sign(ctx, kind, JSON.stringify(note), tags))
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
      const [notes, articles] = [some.filter((x) => !isArticle(x)), some.filter(isArticle)]
      const relays = wide(ctx)
      const kinds = [NOTE, COMMENT, REPOST, PASSED_ON, LIKE]
      const [about, more, quotes] = await Promise.all([
        notes.length ? ask(ctx, { kinds, '#e': notes }, { relays }) : [],
        articles.length ? ask(ctx, { kinds, '#a': articles }, { relays }) : [],
        ask(ctx, { 'kinds': [NOTE], '#q': some }, { relays }),
      ])
      for (const e of [...about, ...more]) {
        if (e.kind === NOTE || e.kind === COMMENT) count(answered(e).to, 'replies', e)
        else if (e.content !== '-') {
          const post = e.tags.findLast((t) => t[0] === 'a') ?? e.tags.findLast((t) => t[0] === 'e')
          count(post?.[1], e.kind === LIKE ? 'likes' : 'reposts', e)
        }
      }
      for (const e of quotes) count(e.tags.find((t) => t[0] === 'q')?.[1], 'reposts', e)
    }
    return out
  },
}

/** A picture that the article starts with is its cover. */
const OPENS = /^!\[[^\]\n]*\]\((https?:(?:\\.|\([^\s()]*\)|[^\s()\\])+)\)\s*/

const altOf = (file: string[]) => file.find((x) => x.startsWith('alt '))?.slice(4) ?? ''

/**
 * `files`: what was uploaded for it, the first as its cover but for the `photos` that its words
 * place. `tags`: what stays when it changes.
 */
function articleEvent(
  ctx: PlatformCtx,
  { title, body, tags: topics }: ReturnType<typeof articleOf>,
  files: Tags,
  tags: Tags,
  photos: Photos,
  at = now(),
) {
  const words = wordsOf(body)
  let content = asMarkdown(words.content, photos)
  // Those its words place are among them too.
  const between = Array.from(photos.values(), (x) => x.url)
  const others = files.filter((f) => {
    const i = between.indexOf(linkOf(f)!)
    if (i >= 0) between.splice(i, 1)
    return i < 0
  })
  let [cover] = others.map(linkOf)
  if (!cover)
    content = content.replace(OPENS, (_, url: string) => {
      cover = url.replace(/\\(.)/g, '$1')
      return ''
    })
  const rest = others.slice(1).map((f) => asImage({ url: linkOf(f)!, alt: altOf(f) }))
  const found = [...words.tags, ...topics.map((t) => ['t', t.toLowerCase()])]
  return sign(
    ctx,
    ARTICLE,
    [content, ...rest].join('\n\n'),
    [
      ...tags,
      ['title', title],
      ...(cover ? [['image', cover]] : []),
      ...new Map(found.map((t) => [t.join(), t])).values(),
      ...files,
    ],
    at,
  )
}

/** An article: a title, and words with headings, lists, links and pictures between them. */
nostr.asArticle = {
  ...nostr,
  look: 'nostr-article',
  summary: true,
  limit: 70_000,
  threads: false,
  media: {
    maxImages: 20,
    keepsExif: true,
    noVideo: 'takes no videos in an article. Put a link to it on a line of its own.',
  },

  async publish(ctx, [part, ...comments], progress) {
    if (!ctx.token) await nostr.test(ctx)
    const [relay] = relaysOf(ctx)
    const [id = ''] = progress.done
    let at = id
    if (!at) {
      const files = await uploadEach(part.media, (m) => upload(ctx, m))
      const warning = part.warning || part.sensitive
      const words = articleOf(part)
      const { between } = placed(words.body, part.media)
      const photos = new Map(
        between.map((m) => [m.n!, { url: linkOf(files[part.media.indexOf(m)])!, alt: m.alt }]),
      )
      const about = [
        ['d', crypto.randomUUID().slice(0, 18)],
        ['published_at', String(now())],
        ...(warning ? [['content-warning', warning]] : []),
        ...(part.summary ? [['summary', part.summary]] : []),
      ]
      const made = articleEvent(ctx, words, files, about, photos)
      progress.sending(0)
      await tell(ctx, 'Nostr article', made)
      at = addressOf(made)
      progress.created(0, at)
    }
    for (const [i, c] of comments.entries()) {
      if (progress.done[i + 1]) continue
      const files = await uploadEach(c.media, (m) => upload(ctx, m))
      const { content, tags } = await newNote(ctx, c, files)
      const [it] = await ask(ctx, one(at), { most: 1 }).catch(() => [])
      const top = [to(at, relay, me(ctx)), ['k', String(ARTICLE)], ['p', me(ctx)]]
      const said = sign(ctx, COMMENT, content, [
        ...comment(top, [...top, ...(it ? [['e', it.id, relay, it.pubkey]] : [])]),
        ...tags,
      ])
      progress.sending(i + 1)
      progress.created(i + 1, await tell(ctx, 'Nostr comment', said))
    }
    return { id: at, url: urlOf(ctx, at) }
  },

  // The newest one with its name takes the place of those before it.
  async edit(ctx, { ids: [id], text }) {
    const [old] = await ask(ctx, one(id))
    if (!old) throw new ApiError('The article is no longer on your relays.', 404)
    const which = (...names: string[]) => old.tags.filter((t) => names.includes(t[0]))
    const kept = which('d', 'published_at', 'content-warning', 'summary')
    const at = Math.max(now(), old.created_at + 1)
    // One that its words placed on top is its cover.
    const cover = which('image')[0]?.[1] ?? ''
    const file = which('imeta').find((f) => cover.startsWith(linkOf(f)!))
    const top = asImage({ url: cover, alt: altOf(file ?? []) })
    const made = articleEvent(
      ctx,
      articleWords(text),
      which('imeta'),
      kept,
      photosIn(`${top}\n\n${old.content}`),
      at,
    )
    await tell(ctx, 'Changing the article on Nostr', made)
  },

  async find(ctx, item) {
    const filter = { authors: [me(ctx)], since: seconds(item.since) - 60 }
    if (item.i) {
      const { content } = wordsOf(item.text)
      const all = await ask(ctx, { ...filter, kinds: [COMMENT] })
      return among(all, item.done, (e: Event) => e.content.startsWith(content))
    }
    const { title } = articleOf(item.parts[0])
    const all = (await ask(ctx, { ...filter, kinds: [ARTICLE] })).map((e) => ({
      id: addressOf(e),
      title: e.tags.find((t) => t[0] === 'title')?.[1],
    }))
    return among(all, item.done, (x) => x.title === title)
  },
}
