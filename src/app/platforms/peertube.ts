import { errMsg } from '../../core/errors'
import { LINK_RE, peertubeWords } from './count'
import { server } from './mastodon'
import {
  among,
  ApiError,
  AuthExpiredError,
  fewAtATime,
  jsonOrThrow,
  type MediaFile,
  type Metrics,
  must,
  newest,
  NO_SUBTITLES,
  type OnAccount,
  PartGoneError,
  peekJson,
  type Platform,
  type PlatformCtx,
  type PublishPart,
  putInPieces,
  type RemoteReply,
  renewOnce,
  REPLY_PAGES,
  sentNothing,
  SetupError,
  unclear,
} from './types'

/** What a piece of a video is. */
const PIECE = 16 * 1024 * 1024
/** Who can see a video, as PeerTube counts them. */
const SEEN_BY = { public: 1, unlisted: 2, private: 3 }

/** `id`: with its server, as every server counts from 1. */
type Channel = { id: string; name: string; label: string; picture?: string }
type Token = {
  token: string
  /** Good for one renewal, which brings the next one. */
  refresh: string
  /** When `token` runs out: a day after it was made, as most servers have it. */
  exp: number
  /** The server's own client, which every app signs in as. */
  client: { client_id: string; client_secret: string }
  /** The account that signed in. */
  account?: string
  /** Its channels, and the one posted to. */
  channels?: Channel[]
  id?: string
}

const at = (ctx: PlatformCtx) => server(ctx).origin

async function getToken(ctx: PlatformCtx, client: Token['client'], form: Record<string, string>) {
  const { code, ...rest } = form
  const what = 'PeerTube sign-in'
  const res = await ctx.fetch(`${at(ctx)}/api/v1/users/token`, {
    method: 'POST',
    headers: code ? { 'x-peertube-otp': code } : undefined,
    body: new URLSearchParams({ ...client, ...rest }),
  })
  if ([400, 401].includes(res.status)) {
    const { code: why } = await peekJson(res)
    if (/two_factor/.test(why))
      throw new SetupError(
        code
          ? 'The two-factor code is not right, or too old. Enter your password and a new code.'
          : 'This account asks for a two-factor code. Enter your password and the code your app shows now.',
      )
    if (why === 'invalid_grant')
      throw new AuthExpiredError(
        rest.password
          ? `${server(ctx).host} does not take this username and password.`
          : 'PeerTube signed Wingpost out. Enter your password again.',
      )
  }
  const r = await jsonOrThrow(res, what)
  return {
    token: must<string>(r.access_token, what),
    refresh: must<string>(r.refresh_token, what),
    exp: Date.now() + Number(r.expires_in ?? 3600) * 1000,
    client,
  }
}

async function signIn(ctx: PlatformCtx): Promise<Token> {
  const { username, password } = ctx.keys
  const code = ctx.keys.code?.replace(/\s/g, '')
  if (!password) throw new AuthExpiredError('Enter your PeerTube password.')
  const { host } = server(ctx)
  const res = await ctx.fetch(`${at(ctx)}/api/v1/oauth-clients/local`)
  const { client_id, client_secret } = await peekJson(res)
  if (!client_id && (res.ok || res.status === 404))
    throw new SetupError(`${host} is not a PeerTube server. Check its address.`)
  if (!client_id) await jsonOrThrow(res, 'PeerTube sign-in')
  const t = await getToken(
    ctx,
    { client_id, client_secret },
    { grant_type: 'password', username: username.trim().replace(/^@/, ''), password, code },
  )
  ctx.saveToken(t)
  return (ctx.token = t)
}

const renew = (ctx: PlatformCtx, old: Token) =>
  renewOnce(ctx, old, () =>
    getToken(ctx, old.client, { grant_type: 'refresh_token', refresh_token: old.refresh }),
  )

/** The sign-in, renewed when it has less than `ms` left. */
async function fresh(ctx: PlatformCtx, ms = 60_000) {
  const t = ctx.token as Token | undefined
  if (!t) return signIn(ctx)
  return t.exp - Date.now() < ms ? renew(ctx, t) : t
}

/** Any call as the account. */
async function send(ctx: PlatformCtx, what: string, path: string, init: RequestInit = {}) {
  const go = (t: Token) => {
    const headers = new Headers(init.headers)
    headers.set('authorization', `Bearer ${t.token}`)
    return ctx.fetch(new URL(path, `${at(ctx)}/api/v1/`), { ...init, headers })
  }
  // Nothing goes out while the token is renewed, so a failure there is safe to try again.
  const no = (e: unknown) => {
    throw sentNothing(e)
  }
  const t = await fresh(ctx).catch(no)
  let res = await go(t)
  if (res.status === 401) res = await go(await renew(ctx, t).catch(no))
  // 308: go on with the upload.
  if (!res.ok && res.status !== 308) await jsonOrThrow(res, what)
  return res
}

/** A call with JSON both ways, or a form with files. */
async function api(ctx: PlatformCtx, what: string, path: string, method = 'GET', body?: unknown) {
  const form = body instanceof FormData
  const res = await send(ctx, what, path, {
    method,
    headers: body && !form ? { 'content-type': 'application/json' } : undefined,
    body: form ? body : body ? JSON.stringify(body) : undefined,
  })
  return jsonOrThrow(res, what)
}

const gone = (e: unknown) => {
  if (!(e instanceof ApiError) || e.status !== 404) throw e
}

/** The words of a post, its first #hashtags as tags too, and what PeerTube is told of it. */
function about(ctx: PlatformCtx, part: PublishPart, video: MediaFile) {
  const { text, visibility, ai, paid, warning, sensitive } = part
  const words = peertubeWords(text || video.name.replace(/\.\w+$/, ''))
  const tags = [...text.replace(LINK_RE, ' ').matchAll(/#([\p{L}\p{M}\p{N}_]{2,30})/gu)]
  return {
    channelId: Number((ctx.token as Token).id!.split('/')[1]),
    name: words.title,
    description: words.description || null,
    tags: [...new Set(tags.map(([, t]) => t))].slice(0, 5),
    privacy: SEEN_BY[visibility ?? 'public'],
    nsfw: !!(warning || sensitive),
    nsfwSummary: warning ? warning.padEnd(3, '.') : null,
    // Violent, and explicit.
    nsfwFlags: sensitive === 'graphic' ? 1 : sensitive === 'adult' ? 2 : 0,
    // Contains it, or not said; a paid partnership, or none. Servers before PeerTube 9 know neither.
    aiUsage: ai ? 3 : 1,
    commercialContent: paid ? 3 : 1,
    // Seen once every size of it is ready.
    waitTranscoding: true,
  }
}

/** Sends the video in pieces and returns its id. */
async function upload(
  ctx: PlatformCtx,
  video: MediaFile,
  words: ReturnType<typeof about>,
  last: () => void,
) {
  const what = `PeerTube upload of ${video.name}`
  const opened = await send(ctx, what, 'videos/upload-resumable', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-upload-content-length': String(video.size),
      'x-upload-content-type': video.mime,
    },
    body: JSON.stringify({ ...words, filename: video.name }),
  })
  const to = must(opened.headers.get('location'), what)
  let all = false
  const put = (range: string, body?: Blob) =>
    send(ctx, what, to, {
      method: 'PUT',
      headers: { 'content-range': range, 'content-type': 'application/octet-stream' },
      body,
    }).catch((e) => {
      // Asked about an upload that is done, it knows nothing of it.
      throw all && !body ? unclear(e) : e
    })
  const done = await putInPieces(ctx, what, video, PIECE, put, () => {
    all = true
    last()
  })
  return must<string>(done.video?.uuid, what)
}

/** The playlists the account made, of any of its channels. */
async function playlists(ctx: PlatformCtx) {
  const name = (ctx.token as Token).account!.split('/').at(-1)
  const out: { id: number; name: string }[] = []
  for (let more = true; more;) {
    const q = `video-playlists?playlistType=1&count=100&start=${out.length}`
    const { data } = await api(ctx, 'PeerTube playlists', `accounts/${name}/${q}`)
    for (const x of data) out.push({ id: x.id, name: x.displayName.normalize('NFC').trim() })
    more = data.length === 100
  }
  return out
}

/** Gives a video its playlist, cover and subtitles. Returns what PeerTube did not take. */
async function finish(ctx: PlatformCtx, video: MediaFile, id: string, playlist?: string) {
  const left: string[] = []
  if (playlist)
    try {
      const to = (await playlists(ctx)).find((x) => x.name === playlist)
      if (!to) left.push(`Not put on a playlist: the channel has none named “${playlist}”.`)
      else
        await api(ctx, 'PeerTube playlist', `video-playlists/${to.id}/videos`, 'POST', {
          videoId: id,
        })
    } catch (e) {
      ctx.log('PeerTube playlist', errMsg(e))
      left.push(`Not put on the playlist “${playlist}”. Add it on PeerTube.`)
    }
  const { subtitles } = video
  if (subtitles)
    try {
      const form = new FormData()
      form.set('captionfile', new Blob([subtitles.srt]), 'subtitles.srt')
      await api(ctx, 'PeerTube subtitles', `videos/${id}/captions/${subtitles.lang}`, 'PUT', form)
    } catch (e) {
      ctx.log('PeerTube subtitles', errMsg(e))
      left.push(NO_SUBTITLES)
    }
  const cover = await video.still(1280)
  if (cover)
    try {
      const form = new FormData()
      // Before PeerTube 8 the large one was a file of its own.
      for (const as of ['thumbnailfile', 'previewfile']) form.set(as, cover, 'cover.jpg')
      await api(ctx, 'PeerTube cover', `videos/${id}`, 'PUT', form)
    } catch (e) {
      ctx.log('PeerTube cover', errMsg(e))
      left.push('The cover was left off.')
    }
  return left.join(' ')
}

/** The account's newest videos, 100 a page: those of the channel, seen by others or not. */
async function videos(ctx: PlatformCtx, page = 0) {
  const q = `users/me/videos?sort=-createdAt&count=100&start=${page * 100}`
  const { data } = await api(ctx, 'PeerTube videos', q)
  const list: any[] = data.filter((v: any) => isOurs(ctx, v.channel))
  return { list, more: data.length === 100 }
}

const look = (ctx: PlatformCtx, id: string) => api(ctx, 'PeerTube video check', `videos/${id}`)
const drop = (ctx: PlatformCtx, id: string) =>
  api(ctx, 'Deleting from PeerTube', `videos/${id}`, 'DELETE').catch(gone)
const watch = (ctx: PlatformCtx, id: string) => `${at(ctx)}/w/${id}`

const idOf = (ctx: PlatformCtx, c: { id: number }) => `${server(ctx).host}/${c.id}`
const isOurs = (ctx: PlatformCtx, c: { id: number }) => idOf(ctx, c) === (ctx.token as Token).id
const channelOf = (t: Token) => t.channels?.find((c) => c.id === t.id) ?? t.channels?.[0]
const accountOf = (ctx: PlatformCtx, c: Channel) => ({
  id: c.id,
  name: c.label,
  handle: `${c.name}@${server(ctx).host}`,
  picture: c.picture,
})

/** What an answer goes under. */
type Ref = { video: string; comment: number }

export const peertube: Platform = {
  id: 'peertube',
  name: 'PeerTube',
  short: 'pt',
  // Of the description. The first line is the title.
  limit: 10_000,
  about: 'Post videos to your channel on any PeerTube server, and answer comments.',
  hint: 'No developer app needed. Your password is used once, to sign in, and not kept.',
  fields: [
    { key: 'server', label: 'Server', placeholder: 'framatube.org', secret: false },
    { key: 'username', label: 'Username or email', secret: false },
    { key: 'password', label: 'Password', secret: true, once: true },
    {
      key: 'code',
      label: 'Two-factor code',
      placeholder: 'If you use one',
      secret: true,
      once: true,
      optional: true,
    },
  ],
  permissions: [
    {
      id: 'sign-in',
      label: 'A sign-in to your account',
      why: 'PeerTube has no smaller permission for apps. You can end it in PeerTube under My account, Token sessions.',
      need: 'required',
    },
  ],
  guide: () => [],
  addAnother: 'make another channel in PeerTube first, then test again',
  oauth: false,
  threads: false,
  firstComment: true,
  covers: true,
  subtitles: 'any',
  ai: 'all',
  paid: true,
  warning: 'own',
  maxWarning: 250,
  sensitive: true,
  visibility: {
    unlisted: 'anyone with the link. It is not on your channel page or in searches.',
    private: 'only you. You can publish it on your PeerTube server later.',
  },
  playlist: async (ctx) => (await playlists(ctx)).map((x) => x.name),
  media: { maxImages: 0, needed: true, videoAlt: false },

  async test(ctx) {
    const me = await api(ctx, 'PeerTube account check', 'users/me')
    // Those someone else invited the account to, too (PeerTube 8).
    const list = [...me.videoChannels, ...(me.videoChannelCollaborations ?? [])]
    const channels = list.map((c: any): Channel => {
      const picture = (c.avatars ?? []).toSorted((a: any, b: any) => b.width - a.width)[0]
      return {
        id: idOf(ctx, c),
        name: c.name,
        label: c.displayName,
        picture: picture && (picture.fileUrl ?? at(ctx) + picture.path),
      }
    })
    if (!channels.length)
      throw new SetupError(
        'This account has no channel. Make one in PeerTube, under My library, Channels.',
      )
    const was: Token = await newest(ctx.token)
    const t = { ...was, account: me.account.url, channels }
    t.id = channelOf(t)!.id
    // Only when new: a call running meanwhile could not save the token it renews.
    if (!Bun.deepEquals(t, was)) ctx.saveToken(t)
    ctx.token = t
    const most = [me.videoQuota, me.videoQuotaDaily].filter((n) => n >= 0)
    return {
      ...accountOf(ctx, channelOf(t)!),
      media: { maxVideoBytes: most.length ? Math.min(...most) : undefined },
    }
  },
  // Every day, as a sign-in not used for two weeks ends.
  renew: (ctx) => fresh(ctx, 2 * 86400_000),
  choices: (ctx) =>
    ((ctx.token as Token | undefined)?.channels ?? []).map((c) => ({ id: c.id, name: c.label })),
  async choose(ctx, id) {
    const t: Token = { ...(await newest(ctx.token as Token)), id }
    ctx.saveToken((ctx.token = t))
    return accountOf(ctx, must(channelOf(t), 'PeerTube channel'))
  },

  async publish(ctx, [post, ...more], progress) {
    let id = progress.done[0]
    if (!id) {
      const video = must(
        post.media.find((m) => m.kind === 'video'),
        'PeerTube upload',
      )
      const words = about(ctx, post, video)
      const ahead = progress.early
      // One deleted there meanwhile goes again.
      const shown =
        ahead &&
        (await api(ctx, 'Showing the video on PeerTube', `videos/${ahead}`, 'PUT', words).then(
          () => true,
          gone,
        ))
      id = shown ? ahead : await upload(ctx, video, words, () => progress.sending(0))
      progress.created(0, id)
      const left = await finish(ctx, video, id, post.playlist)
      if (left) progress.created(0, id, left)
    }
    const [comment] = more
    if (comment && !progress.done[1]) {
      progress.sending(1)
      const to = `videos/${id}/comment-threads`
      const r = await api(ctx, 'PeerTube comment', to, 'POST', { text: comment.text }).catch(
        (e) => {
          gone(e)
          throw new PartGoneError(
            'The video was deleted on PeerTube, so the first comment has nothing to go under. Take PeerTube off this post, or delete the post.',
          )
        },
      )
      progress.created(1, `${id}/${must(r.comment?.id, 'PeerTube comment')}`)
    }
    return { id, url: watch(ctx, id) }
  },

  early: {
    // Its words, and who can see it, are said when it is due.
    holds: ({ media }) => media.find((m) => m.kind === 'video')!.id,
    send(ctx, part) {
      const video = part.media.find((m) => m.kind === 'video')!
      return upload(ctx, video, about(ctx, { ...part, visibility: 'private' }, video), () => {})
    },
    async drop(ctx, id) {
      const now = await look(ctx, id).catch(gone)
      if (now?.privacy.id === SEEN_BY.private) await drop(ctx, id)
    },
    refused: (ctx, id) => peertube.takenBack!(ctx, id),
  },

  async remove(ctx, { id, i }) {
    // Its comments go with the video.
    if (!i) await drop(ctx, id)
  },

  async takenBack(ctx, id, shown) {
    const now = await look(ctx, id)
    if (/fail/i.test(now.state.label))
      return 'The server could not work on the video. Save it again as MP4 (H.264) and post it again.'
    // Published: it was worked on, and moved to where the server keeps its videos.
    if (now.state.id !== 1) return undefined
    if (!shown || !now.blacklisted) return null
    return `The moderators of ${server(ctx).host} have to let the video through before others can see it${now.blacklistedReason ? `. They say: ${now.blacklistedReason}` : '.'}`
  },

  edit(ctx, { ids: [id], text, warning }) {
    const { title, description } = peertubeWords(text)
    return api(ctx, 'Changing the video on PeerTube', `videos/${id}`, 'PUT', {
      name: title,
      description: description || null,
      ...(warning && { nsfw: true, nsfwSummary: warning.padEnd(3, '.') }),
    })
  },

  async find(ctx, { i, text, parts, since, done }) {
    if (i) {
      const [id] = done
      const { data } = await api(
        ctx,
        'PeerTube comments',
        `videos/${id}/comment-threads?sort=-createdAt&count=100`,
      )
      const mine = data
        .filter((c: any) => c.account?.url === (ctx.token as Token).account)
        .map((c: any) => ({ id: `${id}/${c.id}`, text: c.text }))
      return among(mine, done, (c) => c.text === text.trim())
    }
    const { title } = peertubeWords(text || parts[0].media[0].name.replace(/\.\w+$/, ''))
    // Not one sent ahead, which nobody sees yet.
    const hidden = parts[0].visibility === 'private'
    const list = (await videos(ctx)).list
      .filter((v) => new Date(v.createdAt) >= since)
      .filter((v) => hidden || v.privacy.id !== SEEN_BY.private)
      .map((v) => ({ id: v.uuid, name: v.name }))
    return among(list, done, (v) => v.name === title)
  },

  async fetchReplies(ctx, since) {
    const { account } = ctx.token as Token
    const out: RemoteReply[] = []
    const channels = new Map<string, Promise<any>>()
    /** Whose video it is: PeerTube 7 does not say so with a comment. */
    const channel = async ({ uuid, channel }: any) => {
      if (channel) return channel
      if (!channels.has(uuid)) channels.set(uuid, look(ctx, uuid).catch(gone))
      return (await channels.get(uuid))?.channel
    }
    for (let page = 0; page < REPLY_PAGES; page++) {
      const { data } = await api(
        ctx,
        'PeerTube comments',
        `users/me/videos/comments?sort=-createdAt&count=100&start=${page * 100}`,
      )
      for (const c of data) {
        const createdAt = new Date(c.createdAt)
        if (createdAt < since) continue
        const on = await channel(c.video)
        if (!on || !isOurs(ctx, on)) continue
        const remoteId = `${c.video.uuid}/${c.id}`
        const text = c.text
        if (c.account?.url === account) {
          if (c.inReplyToCommentId)
            out.push({
              mine: true,
              remoteId,
              postRemoteId: `${c.video.uuid}/${c.inReplyToCommentId}`,
              text,
              createdAt,
            })
          continue
        }
        const ref: Ref = { video: c.video.uuid, comment: c.id }
        out.push({
          remoteId,
          threadKey: `${c.video.uuid}/${c.threadId}`,
          postRemoteId: c.video.uuid,
          authorName: c.account?.displayName ?? 'Someone',
          authorHandle: c.account && `${c.account.name}@${c.account.host}`,
          text,
          createdAt,
          replyRef: JSON.stringify(ref),
          url: `${watch(ctx, c.video.uuid)};threadId=${c.threadId}`,
          hidden: c.heldForReview,
        })
      }
      if (data.length < 100 || new Date(data.at(-1).createdAt) < since) break
    }
    return out
  },

  async reply(ctx, ref, text) {
    const { video, comment } = JSON.parse(ref) as Ref
    const to = `videos/${video}/comments/${comment}`
    const r = await api(ctx, 'PeerTube reply', to, 'POST', { text })
    return { id: `${video}/${must(r.comment?.id, 'PeerTube reply')}` }
  },
  async removeReply(ctx, id) {
    const [video, comment] = id.split('/')
    const what = 'Deleting the reply on PeerTube'
    await api(ctx, what, `videos/${video}/comments/${comment}`, 'DELETE').catch(gone)
  },

  async metrics(ctx, ids) {
    const out: Record<string, Metrics> = {}
    for (let page = 0; page < 10 && !ids.every((id) => out[id]); page++) {
      const { list, more } = await videos(ctx, page)
      for (const v of list)
        if (ids.includes(v.uuid))
          out[v.uuid] = {
            impressions: v.views,
            likes: v.likes,
            reposts: 0,
            replies: v.comments ?? 0,
          }
      if (!more) break
    }
    // How long people watch them on average. An old server does not say.
    await fewAtATime(
      Object.entries(out).filter(([, n]) => n.impressions),
      async ([id, n]) => {
        const path = `videos/${id}/stats/overall`
        const stats = await api(ctx, 'PeerTube watch time', path).catch(() => null)
        if (stats?.averageWatchTime) n.watchedSeconds = stats.averageWatchTime
      },
    )
    return out
  },

  async stayed(ctx, id) {
    const what = 'PeerTube viewers who stayed'
    const { data } = (await api(ctx, what, `videos/${id}/stats/retention`)) as {
      data: { second: number; retentionPercent: number }[]
    }
    const last = data.at(-1)?.second || 1
    return data.map((x) => [x.second / last, x.retentionPercent])
  },

  async followers(ctx) {
    const { name } = must(channelOf(ctx.token as Token), 'PeerTube channel')
    return (await api(ctx, 'PeerTube channel', `video-channels/${name}`)).followersCount
  },

  async compare(ctx, handle) {
    const c = await api(ctx, 'PeerTube channel', `video-channels/${encodeURIComponent(handle)}`)
    const path = `video-channels/${encodeURIComponent(handle)}/videos?sort=-publishedAt&count=30`
    const { data, total } = await api(ctx, 'PeerTube videos', path)
    return {
      id: idOf(ctx, c),
      name: c.displayName,
      handle: `${c.name}@${c.host}`,
      url: c.url,
      followers: c.followersCount,
      back: total > data.length ? new Date(data.at(-1).publishedAt) : undefined,
      posts: data.map((v: any) => ({
        at: new Date(v.publishedAt),
        url: v.url,
        text: v.name,
        engagements: (v.likes ?? 0) + (v.comments ?? 0),
        views: v.views,
      })),
    }
  },

  async posts(ctx, since) {
    const { list } = await videos(ctx)
    const out = list
      .filter((v) => v.privacy.id === SEEN_BY.public && v.state.id === 1 && !v.isLive)
      .filter((v) => !since || new Date(v.publishedAt) >= since)
    // The list has only the start of a long description.
    for (const v of out)
      if (v.description?.length >= 250) v.description = (await look(ctx, v.uuid)).description
    return out.map((v): OnAccount => ({
      id: v.uuid,
      url: watch(ctx, v.uuid),
      at: new Date(v.publishedAt),
      text: [v.name, v.description].filter(Boolean).join('\n\n'),
      files: 'video',
      warning: v.nsfwSummary || undefined,
      sensitive: v.nsfw && !v.nsfwSummary ? 'adult' : undefined,
    }))
  },
  async filesOn(ctx, id) {
    const v = await look(ctx, id)
    const files = [...v.files, ...v.streamingPlaylists.flatMap((p: any) => p.files)]
    // Some servers keep the sound apart. A video may also have none.
    const seen = files.filter((f: any) => f.hasVideo !== false)
    const whole = seen.filter((f: any) => f.hasAudio !== false)
    const from = whole.length ? whole : files.length === seen.length ? seen : []
    return [{ url: from.toSorted((a: any, b: any) => b.size - a.size)[0]?.fileUrl }]
  },
}
