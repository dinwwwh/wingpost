import { BRAND } from '../../brand'
import { httpUrl } from '../../core/errors'
import { MATRIX_NAME } from '../from-channel'
import { chatHtml, withoutMarkdown } from '../markdown'
import {
  type Account,
  ApiError,
  AuthExpiredError,
  fileName,
  jsonOrThrow,
  type MediaFile,
  type Metrics,
  must,
  type OnAccount,
  peekJson,
  pickMedia,
  type Platform,
  type PlatformCtx,
  type RemoteReply,
  type ReplyFile,
  SetupError,
} from './types'

type Room = { id: string; name: string; handle?: string }
/** The sign-in, where its server is, the rooms it can post to and the one it posts to. */
type Token = { home: string; access: string; user: string; found: Room[]; room?: string }

type Event = {
  type: string
  event_id: string
  sender: string
  origin_server_ts: number
  state_key?: string
  content: any
  unsigned?: any
}

/** "@ana:example.org", as typed, and the server its name ends with. */
function nameOf(ctx: PlatformCtx) {
  const typed = ctx.keys.username?.trim() ?? ''
  const host = /^@[^:\s]+:([\w.-]+(?::\d+)?)$/.exec(typed)?.[1]
  if (!host) throw new SetupError('A Matrix name looks like @ana:matrix.org')
  return { user: typed, host }
}

/** Where the server of a name answers apps: it may be elsewhere, and says so on its own site. */
async function homeOf(ctx: PlatformCtx, host: string) {
  const res = await ctx.fetch(`https://${host}/.well-known/matrix/client`).catch(() => undefined)
  const said = res?.ok ? (await peekJson(res))['m.homeserver']?.base_url : undefined
  return (said && httpUrl(said)?.href.replace(/\/+$/, '')) || `https://${host}`
}

async function signIn(ctx: PlatformCtx): Promise<Token> {
  const { user, host } = nameOf(ctx)
  const { password } = ctx.keys
  if (!password) throw new AuthExpiredError('Enter your Matrix password.')
  const home = await homeOf(ctx, host)
  const res = await ctx.fetch(`${home}/_matrix/client/v3/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      type: 'm.login.password',
      identifier: { type: 'm.id.user', user },
      password,
      initial_device_display_name: BRAND.name,
    }),
  })
  if (!res.ok) {
    const { errcode } = await peekJson(res)
    if (errcode === 'M_FORBIDDEN')
      throw new AuthExpiredError(`${host} does not take this name and password.`)
    if (!errcode || errcode === 'M_UNRECOGNIZED' || errcode === 'M_UNKNOWN')
      throw new SetupError(
        res.status < 500
          ? `${host} takes no sign-in with a password. Check the name, or use an account that has one.`
          : `${host} does not answer. Try again soon.`,
      )
  }
  const r = await jsonOrThrow(res, 'Matrix sign-in')
  const t = { home, access: must<string>(r.access_token, 'Matrix sign-in'), user: r.user_id }
  ctx.saveToken({ ...t, found: [] } satisfies Token)
  return (ctx.token = { ...t, found: [] })
}

const tokenOf = (ctx: PlatformCtx): Token => {
  if (!ctx.token) throw new SetupError('Test the channel first, so it is found.')
  return ctx.token
}

/** Any call as the account. */
async function api(
  ctx: PlatformCtx,
  what: string,
  path: string,
  method = 'GET',
  body?: object | Blob,
) {
  const { home, access } = tokenOf(ctx)
  const file = body instanceof Blob
  const res = await ctx.fetch(`${home}/_matrix/${path}`, {
    method,
    headers: {
      authorization: `Bearer ${access}`,
      ...(body && { 'content-type': file ? body.type : 'application/json' }),
    },
    body: file ? body : body && JSON.stringify(body),
  })
  if (res.status === 401)
    throw new AuthExpiredError(`Matrix signed ${BRAND.name} out. Enter your password again.`)
  return jsonOrThrow(res, what)
}

const roomOf = (ctx: PlatformCtx) => {
  const { room } = tokenOf(ctx)
  if (!room) throw new SetupError('Test the channel first, so it is found.')
  return room
}
/** For what is not there. */
function orNone(e: unknown): Record<string, any> {
  if (e instanceof ApiError && e.status === 404) return {}
  throw e
}
/** A call about the room posted to. */
const inRoom = (ctx: PlatformCtx, what: string, path: string, method?: string, body?: object) =>
  api(ctx, what, `client/v3/rooms/${encodeURIComponent(roomOf(ctx))}/${path}`, method, body)

/** What `GET /sync` says of the rooms the account is in, and only of what is asked for. */
async function look(ctx: PlatformCtx, room: object) {
  const none = { types: [] }
  const filter = {
    presence: none,
    account_data: { types: ['m.direct'] },
    room: { ephemeral: none, account_data: none, timeline: { limit: 1 }, ...room },
  }
  const q = new URLSearchParams({ filter: JSON.stringify(filter), timeout: '0' })
  return api(ctx, 'Matrix rooms', `client/v3/sync?${q}`)
}

/** The rooms it can post to, those it has a say in first. */
async function rooms(ctx: PlatformCtx): Promise<Room[]> {
  const { user } = tokenOf(ctx)
  const types = ['create', 'name', 'canonical_alias', 'encryption', 'power_levels']
  const r = await look(ctx, { state: { types: types.map((t) => `m.room.${t}`) } })
  const direct = new Set(
    (r.account_data?.events ?? [])
      .filter((e: Event) => e.type === 'm.direct')
      .flatMap((e: Event) => Object.values(e.content).flat()),
  )
  const found = Object.entries<any>(r.rooms?.join ?? {}).flatMap(([id, { state, timeline }]) => {
    const all: Event[] = [...state.events, ...timeline.events]
    const of = (type: string) =>
      all.findLast((e) => e.type === `m.room.${type}` && e.state_key === '')
    const made: Event | undefined = of('create')
    // A space holds rooms. In an encrypted room, posts would be the only ones anyone could read.
    if (direct.has(id) || made?.content.type === 'm.space' || of('encryption')) return []
    const makers = [made?.sender, ...(made?.content.additional_creators ?? [])]
    // Who made a room can do anything there: rooms from version 12 on do not list them.
    const maker = Number(made?.content.room_version) >= 12 && makers.includes(user)
    const may = of('power_levels')?.content ?? { users: { [makers[0]]: 100 } }
    const power: number = maker ? Infinity : (may.users?.[user] ?? may.users_default ?? 0)
    if (power < (may.events?.['m.room.message'] ?? may.events_default ?? 0)) return []
    const handle: string | undefined = of('canonical_alias')?.content.alias
    const name: string | undefined = of('name')?.content.name || handle
    return name ? [{ id, name, handle, power }] : []
  })
  return found
    .toSorted((a, b) => (a.power === b.power ? 0 : b.power - a.power))
    .map(({ power: _, ...room }) => room)
}

/** Posts go to this room from now on. */
async function use(ctx: PlatformCtx, id: string | undefined, found: Room[]): Promise<Account> {
  const t = tokenOf(ctx)
  const room = found.find((x) => x.id === id)
  ctx.saveToken((ctx.token = { ...t, found, room: room?.id ?? id } satisfies Token))
  if (!room)
    throw new AuthExpiredError('This account can’t post in the room any more. Pick another one.')
  const most = await api(ctx, 'Matrix file limit', 'client/v1/media/config').catch(() => ({}))
  const bytes = most['m.upload.size'] ?? undefined
  return {
    id: room.id,
    name: room.name,
    handle: room.handle ?? t.user,
    media: { maxImageBytes: bytes, maxVideoBytes: bytes },
  }
}

const PERSON = new RegExp(`(?<![\\w/@.])${MATRIX_NAME}`, 'g')
/** The words, with bold and links for apps that show them, and the people named in them. */
function words(text: string) {
  const people = [...new Set(text.match(PERSON))]
  const body = withoutMarkdown(text.trim())
  const html = chatHtml(text.trim(), (x) =>
    x.replace(PERSON, (m) => `<a href="https://matrix.to/#/${m}">${m}</a>`),
  )
  return {
    'body': body,
    ...(html !== Bun.escapeHTML(body) && {
      format: 'org.matrix.custom.html',
      formatted_body: html,
    }),
    // Only who is named here is told: without it, apps look for names in the words.
    'm.mentions': people.length ? { user_ids: people } : {},
  }
}

/** Sends a file to the server, for nobody to see yet, and gives the message that shows it. */
async function upload(ctx: PlatformCtx, m: MediaFile, text = '') {
  const what = `Matrix upload of ${m.name}`
  const name = fileName(m)
  const file = new Blob([m.file], { type: m.mime })
  const path = `media/v3/upload?${new URLSearchParams({ filename: name })}`
  const { content_uri } = await api(ctx, what, path, 'POST', file)
  return {
    msgtype: m.kind === 'video' ? 'm.video' : 'm.image',
    url: must<string>(content_uri, what),
    info: {
      mimetype: m.mime,
      size: m.file.size,
      ...(m.width && m.height && { w: m.width, h: m.height }),
      ...(m.seconds && { duration: Math.round(m.seconds * 1000) }),
    },
    // With a name beside it, the words are shown below the file.
    ...(text.trim()
      ? { filename: name, ...words(text) }
      : { 'body': m.alt || name, 'm.mentions': {} }),
  }
}

/** A room can be made an encrypted one later: what is sent from here would be there for all to read. */
async function stillOpen(ctx: PlatformCtx) {
  const found = await inRoom(ctx, 'Matrix room', 'state/m.room.encryption').catch(orNone)
  if (found.algorithm) throw new AuthExpiredError('The room is encrypted now. Pick another one.')
}

/** On the first message of each part, to find it by should an answer get lost. */
const KEY = 'app.wingpost.key'
/** On the other files of a part: its first message, and which file it is. */
const FIRST = 'app.wingpost.first'
const NTH = 'app.wingpost.file'

const send = async (ctx: PlatformCtx, what: string, type: string, once: string, content: object) =>
  must<string>(
    // The same `once` again is the same message: the server answers with the one it has.
    (await inRoom(ctx, what, `send/${type}/${encodeURIComponent(once)}`, 'PUT', content)).event_id,
    what,
  )
const say = (ctx: PlatformCtx, what: string, once: string, content: object) =>
  send(ctx, what, 'm.room.message', once, content)

/** In the thread under a message, answering another one there. */
const under = (root: string, last: string, falls = true) => ({
  'm.relates_to': {
    'rel_type': 'm.thread',
    'event_id': root,
    // For apps that know no threads.
    'is_falling_back': falls,
    'm.in_reply_to': { event_id: last },
  },
})

/** What people wrote and how they reacted, the newest first, until `enough`. */
async function history(ctx: PlatformCtx, enough: (e: Event) => boolean, pages = 20) {
  const out: Event[] = []
  const names = new Map<string, string>()
  const types = ['m.room.message', 'm.reaction']
  const filter = JSON.stringify({ types, lazy_load_members: true })
  let from: string | undefined
  for (let i = 0; i < pages; i++) {
    const q = new URLSearchParams({ dir: 'b', limit: '100', filter, ...(from && { from }) })
    const { chunk, state, end } = await inRoom(ctx, 'Matrix messages', `messages?${q}`)
    for (const e of (state ?? []) as Event[])
      if (e.type === 'm.room.member' && e.content.displayname)
        names.set(e.state_key!, e.content.displayname)
    out.push(...chunk)
    from = end
    if (!from || chunk.some(enough)) break
  }
  return { all: out, names }
}

/** The other files of the part that begins with this message. They were sent right after it. */
async function othersOf(ctx: PlatformCtx, first: string): Promise<Event[]> {
  const what = 'Matrix messages'
  const about = `context/${encodeURIComponent(first)}?limit=0`
  const { end } = await inRoom(ctx, what, about).catch(orNone)
  if (!end) return []
  const filter = JSON.stringify({ types: ['m.room.message'], senders: [tokenOf(ctx).user] })
  const q = new URLSearchParams({ dir: 'f', limit: '100', filter, from: end })
  const { chunk } = await inRoom(ctx, what, `messages?${q}`)
  return chunk.filter((e: Event) => e.content[FIRST] === first)
}

const relation = (e: Event) => e.content['m.relates_to'] ?? {}
/** What a message answers: the last one before it in a thread is only named for older apps. */
const answers = (e: Event): string | undefined => {
  const r = relation(e)
  if (r.rel_type === 'm.thread' && r.is_falling_back) return r.event_id
  return r['m.in_reply_to']?.event_id ?? (r.rel_type === 'm.thread' ? r.event_id : undefined)
}
/** A message, not a change of one, nor one that was deleted. */
const isMessage = (e: Event) =>
  e.type === 'm.room.message' && !!e.content.msgtype && relation(e).rel_type !== 'm.replace'

const FILES: Record<string, ReplyFile['kind']> = { 'm.image': 'photo', 'm.video': 'video' }
/** The words of a message as last changed, and its file. */
function read(e: Event) {
  const now = e.unsigned?.['m.relations']?.['m.replace']?.content?.['m.new_content'] ?? e.content
  const kind = FILES[now.msgtype]
  const said = String(now.body ?? '')
  // Older apps put what they answer before the words: "> <@ana:…> …".
  const text = answers(e) ? said.replace(/^(?:> .*\n)+\n?/, '') : said
  if (!kind) return { text, files: [] }
  const words = now.filename && now.filename !== said ? text : ''
  return { text: words, files: [{ kind, alt: words ? undefined : said }] }
}

const urlOf = (ctx: PlatformCtx, id: string) => {
  const { room, found, user } = tokenOf(ctx)
  const to = found.find((x) => x.id === room)?.handle ?? room!
  return `https://matrix.to/#/${encodeURIComponent(to)}/${encodeURIComponent(id)}?via=${user.replace(/^[^:]*:/, '')}`
}

export const matrix: Platform = {
  id: 'matrix',
  name: 'Matrix',
  short: 'mx',
  // A message holds 65,000 bytes, with its words in it twice.
  limit: 8000,
  about: 'Post to a Matrix room, and answer who writes back.',
  hint: 'No developer app needed. Your password is used once, to sign in, and not kept.',
  fields: [
    { key: 'username', label: 'Matrix name', placeholder: '@ana:matrix.org', secret: false },
    { key: 'password', label: 'Password', secret: true, once: true },
  ],
  permissions: [
    {
      id: 'sign-in',
      label: 'A sign-in to your account',
      why: `Matrix has no smaller permission for apps. You can end it in your Matrix app under Sessions, where it is named ${BRAND.name}.`,
      need: 'required',
    },
  ],
  guide: () => [],
  addAnother: 'join the other room in your Matrix app first, then test again',
  oauth: false,
  // In the thread under the post, as people answer there.
  threads: 'replies',
  firstComment: true,
  impressions: false,
  media: { maxImages: 20, mixed: true },

  async test(ctx) {
    if (!ctx.token) await signIn(ctx)
    const found = await rooms(ctx)
    const { room } = tokenOf(ctx)
    if (!found.length && !room)
      throw new SetupError(
        'This account is in no room that it can post to. Join one in your Matrix app, then test again. Encrypted rooms do not work.',
      )
    return use(ctx, room ?? found[0].id, found)
  },

  choices(ctx) {
    const { room, found = [] } = (ctx.token ?? {}) as Partial<Token>
    return found.length > 1 || !found.some((x) => x.id === room) ? found : []
  },

  async choose(ctx, id) {
    return use(ctx, id, await rooms(ctx))
  },

  async publish(ctx, parts, progress) {
    await stillOpen(ctx)
    const ids = [...progress.done]
    for (const [i, { text, media }] of parts.entries()) {
      const files = pickMedia(media, this.media)
      const key = progress.key(i)
      const at = i ? under(ids[0], ids[i - 1]) : {}
      const again = !!ids[i]
      // The text goes with the first file. One that failed after it is sent on the next try.
      if (!again) {
        const said = files.length
          ? await upload(ctx, files[0], text)
          : { msgtype: 'm.text', ...words(text) }
        progress.sending(i)
        ids[i] = await say(ctx, 'Matrix post', `${key}|0`, { ...said, ...at, [KEY]: key })
        progress.created(i, ids[i])
      }
      const out = again && files.length > 1 ? await othersOf(ctx, ids[i]) : []
      for (const [n, m] of files.entries()) {
        if (!n || out.some((e) => e.content[NTH] === n)) continue
        const mark = { [FIRST]: ids[i], [NTH]: n }
        await say(ctx, 'Matrix post', `${key}|${n}`, { ...(await upload(ctx, m)), ...at, ...mark })
      }
    }
    return { id: ids[0], url: urlOf(ctx, ids[0]) }
  },

  async edit(ctx, { ids: [id], text }) {
    const what = 'Matrix edit'
    await stillOpen(ctx)
    const { content }: Event = await inRoom(ctx, what, `event/${encodeURIComponent(id)}`)
    if (!content.msgtype) throw new ApiError('The message is gone', 404)
    const { msgtype, url, info, filename = content.body } = content
    const now = { msgtype, ...(url && { url, info, filename }), ...words(text) }
    await say(ctx, what, crypto.randomUUID(), {
      ...now,
      // Nobody is told again.
      'm.mentions': {},
      'body': `* ${now.body}`,
      'm.new_content': now,
      'm.relates_to': { rel_type: 'm.replace', event_id: id },
    })
  },

  async remove(ctx, { id }) {
    const what = 'Matrix delete'
    for (const x of [...(await othersOf(ctx, id)).map((e) => e.event_id), id])
      await inRoom(ctx, what, `redact/${encodeURIComponent(x)}/${crypto.randomUUID()}`, 'PUT', {})
  },

  async find(ctx, { key, since }) {
    const { user } = tokenOf(ctx)
    const { all } = await history(ctx, (e) => e.origin_server_ts < +since)
    return all.find((e) => e.sender === user && e.content[KEY] === key)?.event_id ?? null
  },

  async pin(ctx, id) {
    const path = 'state/m.room.pinned_events'
    const { pinned = [] } = await inRoom(ctx, 'Matrix pin', path).catch(orNone)
    if (!pinned.includes(id))
      await inRoom(ctx, 'Matrix pin', path, 'PUT', { pinned: [...pinned, id] })
  },

  async fetchReplies(ctx, since) {
    const { user } = tokenOf(ctx)
    const { all, names } = await history(ctx, (e) => e.origin_server_ts < +since)
    const known = new Map<string, Event | null>(all.map((e) => [e.event_id, e]))
    const get = async (id: string) => {
      if (!known.has(id))
        known.set(
          id,
          await inRoom(ctx, 'Matrix message', `event/${encodeURIComponent(id)}`).catch((e) => {
            // Deleted, or from before the account joined.
            if (e instanceof ApiError && [403, 404].includes(e.status)) return null
            throw e
          }),
        )
      return known.get(id)
    }
    /** The message a conversation began with. */
    const top = async (id: string): Promise<string> => {
      for (let n = 0; n < 20; n++) {
        const e = await get(id)
        const to = e && (e.content[FIRST] ?? answers(e))
        if (!to) break
        id = to
      }
      return id
    }
    const out: RemoteReply[] = []
    for (const e of all.toReversed()) {
      if (!isMessage(e) || e.origin_server_ts < +since) continue
      const to = answers(e)
      const mine = e.sender === user
      const about = {
        remoteId: e.event_id,
        ...read(e),
        createdAt: new Date(e.origin_server_ts),
        url: urlOf(ctx, e.event_id),
      }
      const postRemoteId = to && ((await get(to))?.content[FIRST] ?? to)
      if (mine) {
        // Not the parts of a thread sent from here.
        if (postRemoteId && !e.content[KEY] && !e.content[FIRST])
          out.push({ ...about, mine, postRemoteId })
        continue
      }
      const root = await top(e.event_id)
      const toMe =
        e.content['m.mentions']?.user_ids?.includes(user) ||
        (await get(root))?.sender === user ||
        (to && (await get(to))?.sender === user)
      if (!toMe) continue
      const thread = relation(e).rel_type === 'm.thread' ? relation(e).event_id : undefined
      out.push({
        ...about,
        threadKey: `matrix:${root}`,
        postRemoteId,
        authorName: names.get(e.sender) ?? e.sender.slice(1).split(':')[0],
        authorHandle: e.sender,
        replyRef: JSON.stringify({ id: e.event_id, thread, by: e.sender }),
      })
    }
    return out
  },

  replyPhoto: (ctx, photo) => upload(ctx, photo),
  async reply(ctx, replyRef, text, photo) {
    const { id, thread, by } = JSON.parse(replyRef)
    await stillOpen(ctx)
    const said = words(text)
    const { user_ids = [] } = said['m.mentions']
    const content = {
      ...(photo && { ...photo, filename: photo.body }),
      ...(!photo && { msgtype: 'm.text' }),
      ...(text.trim() ? said : photo && { filename: undefined }),
      // Who is answered is told.
      'm.mentions': { user_ids: [...new Set([by, ...user_ids])] },
      ...(thread
        ? under(thread, id, false)
        : { 'm.relates_to': { 'm.in_reply_to': { event_id: id } } }),
    }
    return { id: await say(ctx, 'Matrix reply', crypto.randomUUID(), content) }
  },

  async like(ctx, { id, liked }, on) {
    const what = 'Matrix reaction'
    const { user } = tokenOf(ctx)
    if (!on) {
      const path = `redact/${encodeURIComponent(liked!)}/${crypto.randomUUID()}`
      await inRoom(ctx, what, path, 'PUT', {})
      return
    }
    const like = { rel_type: 'm.annotation', event_id: id, key: '👍' }
    try {
      return await send(ctx, what, 'm.reaction', crypto.randomUUID(), { 'm.relates_to': like })
    } catch (e) {
      if (!(e instanceof ApiError && e.status === 400)) throw e
      // Liked already, in a Matrix app.
      const path = `client/v1/rooms/${encodeURIComponent(roomOf(ctx))}/relations/${encodeURIComponent(id)}/m.annotation/m.reaction?limit=100`
      const { chunk = [] } = await api(ctx, what, path)
      const mine = chunk.find((x: Event) => x.sender === user && relation(x).key === like.key)
      if (!mine) throw e
      return mine.event_id
    }
  },

  async posts(ctx, since = new Date(0)) {
    const { user } = tokenOf(ctx)
    const { all } = await history(ctx, (e) => e.origin_server_ts < +since)
    const files = new Map<string, number>()
    for (const e of all)
      if (e.content[FIRST]) files.set(e.content[FIRST], (files.get(e.content[FIRST]) ?? 0) + 1)
    return all
      .filter((e) => e.sender === user && isMessage(e) && !answers(e) && !e.content[FIRST])
      .filter((e) => e.origin_server_ts >= +since)
      .map((e): OnAccount => {
        const { text, files: own } = read(e)
        return {
          id: e.event_id,
          url: urlOf(ctx, e.event_id),
          at: new Date(e.origin_server_ts),
          text,
          files: files.get(e.event_id) ? 'photos' : (own[0]?.kind as 'photo' | 'video' | undefined),
        }
      })
  },

  /** Who is in the room, but for the account itself. */
  async followers(ctx) {
    const id = roomOf(ctx)
    const r = await look(ctx, {
      rooms: [id],
      state: { types: ['m.room.name'], lazy_load_members: true },
    })
    const all = r.rooms?.join?.[id]?.summary?.['m.joined_member_count']
    return all && all - 1
  },

  async metrics(ctx, ids) {
    const { user } = tokenOf(ctx)
    const left = new Set(ids)
    const { all } = await history(ctx, (e) => left.delete(e.event_id) && !left.size)
    const out: Record<string, Metrics> = {}
    const who: Record<string, Set<string>> = {}
    // The oldest of them may be further back than was read.
    for (const e of all)
      if (ids.includes(e.event_id)) out[e.event_id] = { likes: 0, reposts: 0, replies: 0 }
    for (const e of all) {
      if (e.type === 'm.reaction') {
        const to = relation(e).event_id
        // One like of each person, whatever signs they put.
        if (!out[to] || e.sender === user) continue
        out[to].likes = (who[to] ??= new Set()).add(e.sender).size
      } else if (isMessage(e) && !e.content[FIRST]) {
        const r = relation(e)
        const to = r.rel_type === 'm.thread' ? r.event_id : answers(e)
        if (to && out[to]) out[to].replies++
      }
    }
    return out
  },
}
