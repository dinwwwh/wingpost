import { BRAND } from '../../brand'
import { errMsg } from '../../core/errors'
import { languageName } from '../subtitles'
import { addDays, fromZoned, zoned } from '../time'
import { withMention, youtubeText, youtubeWords } from './count'
import {
  among,
  ApiError,
  AuthExpiredError,
  countries,
  jsonOrThrow,
  lookAtSignIn,
  type MediaFile,
  type Metrics,
  must,
  NO_SUBTITLES,
  type OnAccount,
  PartGoneError,
  peekJson,
  type Platform,
  type PlatformCtx,
  pollWait,
  putInPieces,
  refuseWrongApp,
  type RemoteReply,
  REPLY_PAGES,
  sentNothing,
  SetupError,
  signInRefused,
} from './types'

// YouTube lets people who only manage a channel work in YouTube Studio, not through an app.
const NO_CHANNEL =
  'This Google account has no YouTube channel of its own. If you only manage one for someone else, its owner has to sign in: you can send them a link. Or pick another account, or create a channel at youtube.com.'
const API = 'https://www.googleapis.com/youtube/v3'
const UPLOAD = 'https://www.googleapis.com/upload/youtube/v3'
/** What a piece of a video is: Google takes only whole multiples of 256 KB. */
const PIECE = 16 * 1024 * 1024
/** Videos up to this long that are not wider than tall are Shorts. */
const SHORT_SECONDS = 180

type Token = {
  token: string
  refresh: string
  /** When `token` runs out: an hour after it was made. */
  exp: number
  /** The app it belongs to. */
  clientId: string
  scopes: string[]
  /** The channel. */
  id?: string
}

const appOf = ({ keys }: PlatformCtx) => {
  if (!keys.clientId || !keys.clientSecret)
    throw new SetupError('Add the Google Client ID and Client secret')
  return { id: keys.clientId.trim(), secret: keys.clientSecret.trim() }
}
const tokenOf = (ctx: PlatformCtx): Token => {
  const t = ctx.token as Token | undefined
  if (!t?.token) throw new SetupError('Connect your YouTube channel first')
  if (t.clientId !== appOf(ctx).id)
    throw new AuthExpiredError('This sign-in belongs to another Google app. Reconnect YouTube.')
  return t
}

const KEYS = 'Client ID or Client secret. Copy both again.'

const askToken = (ctx: PlatformCtx, form: Record<string, string>) => {
  const { id, secret } = appOf(ctx)
  return ctx.fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    body: new URLSearchParams({ ...form, client_id: id, client_secret: secret }),
  })
}

/** Asks Google for tokens, with a code from its sign-in page or the refresh token. */
async function getToken(ctx: PlatformCtx, what: string, form: Record<string, string>) {
  const { id } = appOf(ctx)
  const res = await askToken(ctx, form)
  if ([400, 401].includes(res.status)) {
    const { error } = await peekJson(res)
    if (/client/.test(error ?? ''))
      throw new AuthExpiredError(`${what} failed: Google refused the ${KEYS}`)
    if (error === 'invalid_grant' && form.refresh_token)
      throw new AuthExpiredError(
        'Google signed Wingpost out. Reconnect YouTube. If this comes back every week, your Google app is still in testing: open Audience there and press Publish app.',
      )
  }
  const r = await jsonOrThrow(res, what)
  return {
    token: must<string>(r.access_token, what),
    // It comes with the first one only.
    refresh: r.refresh_token as string | undefined,
    exp: Date.now() + Number(r.expires_in ?? 3600) * 1000,
    clientId: id,
    scopes: (r.scope ?? '').split(' ').map((s: string) => s.replace(SCOPE, '')),
  }
}
const SCOPE = 'https://www.googleapis.com/auth/'

async function renew(ctx: PlatformCtx) {
  const old = tokenOf(ctx)
  const { refresh, ...next } = await getToken(ctx, 'YouTube sign-in renewal', {
    grant_type: 'refresh_token',
    refresh_token: old.refresh,
  })
  const t: Token = { ...old, ...next, refresh: refresh ?? old.refresh }
  ctx.saveToken(t)
  return (ctx.token = t)
}
/** The account's token, renewed when it has less than five minutes left. */
const fresh = async (ctx: PlatformCtx) =>
  tokenOf(ctx).exp - Date.now() < 300_000 ? renew(ctx) : tokenOf(ctx)

/** Until Google counts from 0 again: midnight in California. */
function toMidnight() {
  const zone = 'America/Los_Angeles'
  const now = new Date()
  return +fromZoned(addDays(zoned(now, zone).date, 1), '00:01', zone) - +now
}

/** Any call as the account. The answer as it is: some say where to go on, in a header. */
async function send(ctx: PlatformCtx, what: string, url: string, init: RequestInit = {}) {
  const go = (t: Token) => {
    const headers = new Headers(init.headers)
    headers.set('authorization', `Bearer ${t.token}`)
    return ctx.fetch(url, { ...init, headers })
  }
  // Nothing goes out while the token is renewed, so a failure there is safe to try again.
  const no = (e: unknown) => {
    throw sentNothing(e)
  }
  let res = await go(await fresh(ctx).catch(no))
  if (res.status === 401) res = await go(await renew(ctx).catch(no))
  // 308: go on with the upload.
  if (res.ok || res.status === 308) return res
  const reason = (await peekJson(res)).error?.errors?.[0]?.reason as string | undefined
  if (reason === 'youtubeSignupRequired') throw new SetupError(NO_CHANNEL)
  if (/quota|^dailyLimit|^uploadLimit/i.test(reason ?? ''))
    throw Object.assign(
      new ApiError(
        reason === 'uploadLimitExceeded'
          ? `${what} failed: YouTube takes no more videos on this channel today.`
          : `${what} failed: your Google app has used up what YouTube allows it in a day. It starts again at midnight in California.`,
        res.status,
      ),
      { retryable: true, retryAfterMs: toMidnight() },
    )
  const wait = reason === 'rateLimitExceeded' ? 60_000 : 0
  await jsonOrThrow(res, what, wait).catch((e) => {
    throw wait ? Object.assign(e as Error, { retryable: true }) : e
  })
  return res
}

/** A call of the Data API: `path?query`, with JSON both ways. */
async function api(ctx: PlatformCtx, what: string, path: string, method = 'GET', body?: unknown) {
  const res = await send(ctx, what, `${API}/${path}`, {
    method,
    headers: body ? { 'content-type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  })
  return jsonOrThrow(res, what)
}
const query = (q: Record<string, string | undefined>) =>
  new URLSearchParams(Object.entries(q).filter((x): x is [string, string] => !!x[1])).toString()

/** The channel signed in to. */
async function me(ctx: PlatformCtx, part: string) {
  const r = await api(ctx, 'YouTube account check', `channels?mine=true&part=${part}`)
  if (!r.items?.[0]) throw new SetupError(NO_CHANNEL)
  return r.items[0]
}

/** How long people watch these videos on average: from YouTube Analytics, which is allowed apart. */
async function watched(ctx: PlatformCtx, ids: string): Promise<[id: string, seconds: number][]> {
  if (!tokenOf(ctx).scopes.includes('yt-analytics.readonly')) return []
  const asked = query({
    ids: 'channel==MINE',
    // From YouTube's first day on.
    startDate: '2005-02-14',
    endDate: new Date().toISOString().slice(0, 10),
    dimensions: 'video',
    metrics: 'views,averageViewDuration',
    filters: `video==${ids}`,
    sort: '-views',
    maxResults: '200',
  })
  const what = 'YouTube watch time'
  try {
    const res = await send(ctx, what, `https://youtubeanalytics.googleapis.com/v2/reports?${asked}`)
    const { rows = [] } = await jsonOrThrow(res, what)
    return rows.map(([id, , seconds]: [string, number, number]) => [id, seconds])
  } catch (e) {
    // Such as an app without that API turned on: the other numbers show all the same.
    ctx.log(what, errMsg(e))
    return []
  }
}

/** Sends the video in pieces and returns its id. */
async function upload(
  ctx: PlatformCtx,
  video: MediaFile,
  words: { snippet: object; status: object },
  silent: boolean | undefined,
  last: () => void,
) {
  const about = { ...words, snippet: { ...words.snippet, categoryId: await category(ctx) } }
  const what = `YouTube upload of ${video.name}`
  const how = query({
    uploadType: 'resumable',
    part: Object.keys(about).join(','),
    // Unless told otherwise, YouTube tells them all.
    notifySubscribers: silent ? 'false' : undefined,
  })
  const opened = await send(ctx, what, `${UPLOAD}/videos?${how}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json; charset=UTF-8',
      'x-upload-content-length': String(video.size),
      'x-upload-content-type': video.mime,
    },
    body: JSON.stringify(about),
  })
  const to = must(opened.headers.get('location'), what)
  const put = (range: string, body?: Blob) =>
    send(ctx, what, to, { method: 'PUT', headers: { 'content-range': range }, body })
  return must<string>((await putInPieces(ctx, what, video, PIECE, put, last)).id, what)
}

const wordsOf = (text: string, video: MediaFile) =>
  youtubeWords(text || video.name.replace(/\.\w+$/, ''))

/**
 * Lets people see a video sent ahead, with its words as they are now. Undefined: it was deleted
 * there, or YouTube could not use it.
 */
async function show(ctx: PlatformCtx, id: string, about: { snippet: object; status: object }) {
  const r = await api(ctx, 'YouTube video check', `videos?part=snippet,status&id=${id}`)
  const now = r.items?.[0]
  if (!now || ['failed', 'rejected', 'deleted'].includes(now.status.uploadStatus)) return
  await api(
    ctx,
    'Showing the video on YouTube',
    `videos?part=${Object.keys(about).join(',')}`,
    'PUT',
    {
      ...about,
      id,
      snippet: { ...keptOf(now.snippet), ...about.snippet },
      // What is left out goes back to how YouTube has it for a new video.
      status: {
        embeddable: now.status.embeddable,
        license: now.status.license,
        publicStatsViewable: now.status.publicStatsViewable,
        selfDeclaredMadeForKids: now.status.selfDeclaredMadeForKids,
        ...about.status,
      },
    },
  )
  return id
}

const drop = (ctx: PlatformCtx, id: string) =>
  api(ctx, 'Deleting from YouTube', `videos?id=${id}`, 'DELETE').catch((e) => {
    if (!(e instanceof ApiError) || e.status !== 404) throw e
  })

/** What an edit takes off unless it is sent again; the category must be there. */
const keptOf = ({ categoryId, tags, defaultLanguage, defaultAudioLanguage }: any) => ({
  categoryId,
  tags,
  defaultLanguage,
  defaultAudioLanguage,
})

/** Waits up to 5 minutes for YouTube to work on a video. False: it is not done, or it failed. */
async function processed(ctx: PlatformCtx, id: string) {
  for (let n = 0; n < 62; n++) {
    await pollWait(ctx, n)
    const r = await api(ctx, 'YouTube video check', `videos?part=processingDetails&id=${id}`)
    const now = r.items?.[0]?.processingDetails?.processingStatus
    if (now !== 'processing') return now === 'succeeded'
  }
  return false
}

/** The playlists of the channel. */
async function playlists(ctx: PlatformCtx) {
  const out: { id: string; name: string }[] = []
  let pageToken: string | undefined
  do {
    const q = query({ part: 'snippet', mine: 'true', maxResults: '50', pageToken })
    const r = await api(ctx, 'YouTube playlists', `playlists?${q}`)
    for (const x of r.items) out.push({ id: x.id, name: x.snippet.title.normalize('NFC').trim() })
    pageToken = r.nextPageToken
  } while (pageToken)
  return out
}

/** Gives a video that is out its playlist, subtitles and cover. Returns what YouTube did not take. */
async function finish(ctx: PlatformCtx, video: MediaFile, id: string, playlist?: string) {
  const left: string[] = []
  if (playlist)
    try {
      const to = (await playlists(ctx)).find((x) => x.name === playlist)
      if (!to) left.push(`Not put on a playlist: the channel has none named “${playlist}”.`)
      else
        await api(ctx, 'YouTube playlist', 'playlistItems?part=snippet', 'POST', {
          snippet: { playlistId: to.id, resourceId: { kind: 'youtube#video', videoId: id } },
        })
    } catch (e) {
      ctx.log('YouTube playlist', errMsg(e))
      left.push(`Not put on the playlist “${playlist}”. Add it on YouTube.`)
    }
  const { subtitles } = video
  if (subtitles)
    try {
      const form = `wingpost${crypto.randomUUID()}`
      const about = {
        snippet: {
          videoId: id,
          language: subtitles.lang,
          name: languageName(subtitles.lang),
        },
      }
      await send(ctx, 'YouTube subtitles', `${UPLOAD}/captions?uploadType=multipart&part=snippet`, {
        method: 'POST',
        headers: { 'content-type': `multipart/related; boundary=${form}` },
        body: `--${form}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(about)}\r\n--${form}\r\nContent-Type: application/octet-stream\r\n\r\n${subtitles.srt}\r\n--${form}--\r\n`,
      })
    } catch (e) {
      ctx.log('YouTube subtitles', errMsg(e))
      left.push(NO_SUBTITLES)
    }
  const cover = await video.still(1280)
  if (cover)
    try {
      // A Short takes one only once YouTube has worked on it.
      const short =
        (video.seconds ?? 0) <= SHORT_SECONDS && (video.width ?? 0) <= (video.height ?? 0)
      if (short && !(await processed(ctx, id))) throw new Error('YouTube is still working on it')
      await send(ctx, 'YouTube cover', `${UPLOAD}/thumbnails/set?videoId=${id}`, {
        method: 'POST',
        headers: { 'content-type': 'image/jpeg' },
        body: cover,
      })
    } catch (e) {
      ctx.log('YouTube cover', errMsg(e))
      left.push(
        e instanceof ApiError && e.status === 403
          ? 'The cover was left off: YouTube takes one only from a channel with a confirmed phone number (youtube.com/verify).'
          : 'The cover was left off.',
      )
    }
  return left.join(' ')
}

/** Why YouTube refuses a video once it has looked at it; other reasons are told by their name. */
const REFUSED: Record<string, string> = {
  length:
    'The video was refused. YouTube takes over 15 minutes only from a channel with a confirmed phone number (youtube.com/verify).',
  duplicate: 'The video was refused: your channel has the same one already.',
}

const watch = (id: string) => `https://www.youtube.com/watch?v=${id}`

/** The newest videos of the channel, `pages` of 50, a new one within a minute or so. */
async function uploads(ctx: PlatformCtx, pages: number) {
  const { contentDetails } = await me(ctx, 'contentDetails')
  return videosIn(ctx, contentDetails.relatedPlaylists.uploads, pages)
}
async function videosIn(ctx: PlatformCtx, list: string, pages: number) {
  const out: { id: string; at: Date; title: string; description: string; to: string }[] = []
  let pageToken: string | undefined
  for (let n = 0; n < pages && (!n || pageToken); n++) {
    const part = 'snippet,contentDetails,status'
    const q = query({ part, playlistId: list, maxResults: '50', pageToken })
    // A channel with no video yet has no such list.
    const r = await api(ctx, 'YouTube videos', `playlistItems?${q}`).catch((e) => {
      if (e instanceof ApiError && e.status === 404) return { items: [] }
      throw e
    })
    for (const x of r.items)
      out.push({
        id: x.contentDetails.videoId,
        at: new Date(x.contentDetails.videoPublishedAt ?? x.snippet.publishedAt),
        title: x.snippet.title,
        description: x.snippet.description,
        to: x.status?.privacyStatus,
      })
    pageToken = r.nextPageToken
  }
  return out
}

/**
 * The category of the channel's newest video, for the next one. YouTube uses the person's own
 * "upload defaults" only on its site, and puts what an app sends in "People & Blogs".
 */
async function category(ctx: PlatformCtx): Promise<string | undefined> {
  try {
    const [newest] = await uploads(ctx, 1)
    if (!newest) return
    const r = await api(ctx, 'YouTube category', `videos?part=snippet&id=${newest.id}`)
    return r.items?.[0]?.snippet.categoryId
  } catch (e) {
    // Not worth a post that fails.
    ctx.log('YouTube category', errMsg(e))
  }
}

/** An answer goes under the first comment, and names whom it is for when that is another one. */
type Ref = { parent: string; who?: string }

/** Where nobody can watch a video, over someone else's music or film in it. */
function blockedIn(limits?: { allowed?: string[]; blocked?: string[] }) {
  const { allowed, blocked = [] } = limits ?? {}
  if (!allowed && !blocked.length) return null
  const region = new Intl.DisplayNames('en', { type: 'region' })
  const names = (codes: string[]) => countries(codes.map((c) => region.of(c) ?? c))
  const where = !allowed
    ? `is blocked in ${names(blocked)}`
    : allowed.length
      ? `can only be watched in ${names(allowed)}`
      : 'is blocked in every country'
  return `The video ${where}, most likely over music or a clip that belongs to someone else. YouTube Studio says more.`
}

export const youtube: Platform = {
  id: 'youtube',
  name: 'YouTube',
  short: 'yt',
  // Of the description. The first line is the title.
  limit: 5000,
  about: 'Post videos and Shorts to your YouTube channel, and answer comments.',
  guest: {
    they: 'Google says it has not verified the app, as it is made only for this. Press Advanced, then Go to Wingpost, and tick the permission. If you opened this page inside another app, such as a chat, open it in your browser first: Google asks for that.',
  },
  hint: 'Uses your own free app at Google, made in about 10 minutes. It can send 100 videos a day.',
  stuck:
    '“Access blocked” with error 403: the app is still in testing. In Google Cloud open Audience and press Publish app.',
  fields: [
    {
      key: 'clientId',
      label: 'Client ID',
      placeholder: '1234-abc.apps.googleusercontent.com',
      secret: false,
      app: true,
    },
    { key: 'clientSecret', label: 'Client secret', secret: true, app: true },
  ],
  permissions: [
    {
      id: 'youtube.force-ssl',
      label:
        'See, edit, and permanently delete your YouTube videos, ratings, comments and captions',
      why: 'Post videos with their subtitles, answer comments, and read the numbers. Google has no narrower one for all of it.',
      need: 'required',
    },
    {
      id: 'yt-analytics.readonly',
      label: 'View YouTube Analytics reports for your YouTube content',
      why: 'How long people watch each video.',
      need: 'optional',
    },
    {
      id: 'youtube.readonly',
      label: 'View your YouTube account',
      why: 'Google wants it along with the one above.',
      need: 'optional',
    },
  ],
  guide: ({ callbackUrl }) => [
    {
      title: 'Turn on the YouTube API',
      text: 'Open Google Cloud with any Google account. Create a project if it asks for one, then press Enable on YouTube Data API v3. It is free.',
      link: {
        href: 'https://console.cloud.google.com/apis/library/youtube.googleapis.com',
        label: 'Open Google Cloud',
      },
    },
    {
      title: 'Turn on YouTube Analytics, if you like',
      text: 'With it you see how long people watch each video. Press Enable in the same project.',
      link: {
        href: 'https://console.cloud.google.com/apis/library/youtubeanalytics.googleapis.com',
        label: 'Open YouTube Analytics API',
      },
    },
    {
      title: 'Set up the sign-in page',
      text: 'Press Get started. Name the app Wingpost, give your email, and pick External. Then open Audience and press Publish app: while the app is in testing, Google signs you out every 7 days. It needs no review, as only you use it.',
      link: {
        href: 'https://console.cloud.google.com/auth/overview',
        label: 'Open Google Auth Platform',
      },
    },
    {
      title: 'Create the client',
      text: 'Pick Web application, and paste this under Authorized redirect URIs.',
      link: {
        href: 'https://console.cloud.google.com/auth/clients/create',
        label: 'Create a client',
      },
      copy: { label: 'Authorized redirect URI', value: callbackUrl },
    },
    {
      title: 'Copy the Client ID and secret',
      text: 'Google shows the secret only now. Paste both here and save.',
    },
    {
      title: 'Connect',
      text: 'Pick the account or channel to post to. Only its owner can connect it, not someone who manages it in YouTube Studio. Google says it has not verified the app: it is your own, so press Advanced, then Go to Wingpost. Tick the permissions and continue.',
      perms: true,
    },
    {
      title: 'Say whether your videos are for kids',
      text: 'In YouTube Studio, open Settings, Channel, Advanced settings. Wingpost leaves it as you set it there.',
      link: { href: 'https://studio.youtube.com', label: 'Open YouTube Studio' },
    },
  ],
  oauth: true,
  httpsCallback: 'but on localhost',
  threads: false,
  firstComment: true,
  covers: true,
  subtitles: 'any',
  ai: 'all',
  paid: true,
  silent: true,
  visibility: {
    unlisted:
      'anyone with the link. It is not on your channel page or in searches, but on a public playlist people can find it.',
    private:
      'only you. You can finish it in YouTube Studio, such as with an end screen, and publish it there.',
  },
  noPrivateComments: true,
  playlist: async (ctx) => (await playlists(ctx)).map((x) => x.name),
  media: {
    maxImages: 0,
    needed: true,
    videoAlt: false,
    // 12 hours once the channel has a confirmed phone number (see test).
    maxVideoSeconds: 15 * 60,
    longVideos:
      'For longer ones, confirm your phone number at youtube.com/verify, then press Test connection in Settings › Channels.',
  },
  inboxEvery: 15,

  granted: (ctx) => (ctx.token as Token | undefined)?.scopes,

  async test(ctx) {
    const c = await me(ctx, 'snippet,status')
    const id = must<string>(c.id, 'YouTube account check')
    const t = tokenOf(ctx)
    if (t.id !== id) ctx.saveToken((ctx.token = { ...t, id }))
    return {
      id,
      name: c.snippet.title,
      handle: c.snippet.customUrl,
      picture: c.snippet.thumbnails?.medium?.url ?? c.snippet.thumbnails?.default?.url,
      media:
        c.status?.longUploadsStatus === 'allowed'
          ? { maxVideoSeconds: 12 * 3600, longVideos: '' }
          : undefined,
    }
  },

  async authorize(ctx, redirectUri, state) {
    // With the right keys Google refuses this code, else the keys.
    const asked = askToken(ctx, {
      grant_type: 'authorization_code',
      code: '-',
      redirect_uri: redirectUri,
    })
    await refuseWrongApp(asked, 'Google', KEYS)
    const page = `https://accounts.google.com/o/oauth2/v2/auth?${query({
      client_id: appOf(ctx).id,
      redirect_uri: redirectUri,
      response_type: 'code',
      scope: ctx.scopes.map((s) => SCOPE + s).join(' '),
      state,
      // For a token that can be renewed, each time.
      access_type: 'offline',
      prompt: 'select_account consent',
    })}`
    // Google leads to a page that says what is wrong, named in base64 in its address.
    const { to = '' } = (await lookAtSignIn(ctx, page)) ?? {}
    const error = URL.parse(to)?.searchParams.get('authError') ?? ''
    if (Buffer.from(error, 'base64').includes('redirect_uri_mismatch'))
      throw new SetupError(
        `The Google app does not know ${BRAND.name}'s address yet. Open its client in Google's console and add ${redirectUri} under Authorized redirect URIs. It may take a few minutes to work.`,
      )
    return page
  },

  async callback(ctx, params, redirectUri) {
    signInRefused(params, 'Google')
    const t = await getToken(ctx, 'Google sign-in', {
      grant_type: 'authorization_code',
      code: must(params.get('code'), 'Google sign-in'),
      redirect_uri: redirectUri,
    })
    if (!t.scopes.includes('youtube.force-ssl'))
      throw new SetupError(
        'Google did not let Wingpost use your YouTube channel. Connect again and tick the permissions.',
      )
    ctx.saveToken((ctx.token = { ...t, refresh: must(t.refresh, 'Google sign-in') }))
    return this.test(ctx)
  },

  renew: fresh,

  async publish(ctx, [post, ...more], progress) {
    const { text, media, ai, paid, visibility, playlist, silent } = post
    let id = progress.done[0]
    if (!id) {
      const video = must(
        media.find((m) => m.kind === 'video'),
        'YouTube upload',
      )
      const about = {
        snippet: wordsOf(text, video),
        status: {
          privacyStatus: visibility ?? 'public',
          ...(ai && { containsSyntheticMedia: true }),
        },
        // Left out, YouTube takes it as not said.
        paidProductPlacementDetails: { hasPaidProductPlacement: !!paid },
      }
      id =
        (progress.early && (await show(ctx, progress.early, about))) ||
        (await upload(ctx, video, about, silent, () => progress.sending(0)))
      progress.created(0, id)
      const left = await finish(ctx, video, id, playlist)
      if (left) progress.created(0, id, left)
    }
    const [comment] = more
    if (comment && !progress.done[1]) {
      progress.sending(1)
      const r = await api(ctx, 'YouTube comment', 'commentThreads?part=snippet', 'POST', {
        snippet: {
          videoId: id,
          topLevelComment: { snippet: { textOriginal: youtubeText(comment.text) } },
        },
      }).catch(async (e) => {
        if (!(e instanceof ApiError) || e.status !== 404) throw e
        // A new video may take a moment to be found.
        if ((await api(ctx, 'YouTube video check', `videos?part=id&id=${id}`)).items?.length)
          throw Object.assign(e, { retryable: true })
        throw new PartGoneError(
          'The video was deleted on YouTube, so the first comment has nothing to go under. Take YouTube off this post, or delete the post.',
        )
      })
      progress.created(1, r.id)
    }
    return { id, url: watch(id) }
  },

  early: {
    // Its words, and who can see it, are said when it is due.
    holds: ({ media, silent }) => [media.find((m) => m.kind === 'video')!.id, silent],
    send(ctx, { text, media, silent }) {
      const video = media.find((m) => m.kind === 'video')!
      const about = { snippet: wordsOf(text, video), status: { privacyStatus: 'private' } }
      return upload(ctx, video, about, silent, () => {})
    },
    async drop(ctx, id) {
      const r = await api(ctx, 'YouTube video check', `videos?part=status&id=${id}`)
      if (r.items?.[0]?.status.privacyStatus === 'private') await drop(ctx, id)
    },
    refused: (ctx, id) => youtube.takenBack!(ctx, id),
  },

  async remove(ctx, { id, i }) {
    // Its comments go with the video.
    if (i) return
    await drop(ctx, id)
  },

  async takenBack(ctx, id, shown) {
    const r = await api(ctx, 'YouTube video check', `videos?part=status,contentDetails&id=${id}`)
    // None: deleted on YouTube, by the person.
    const [video] = r.items ?? []
    const { uploadStatus, rejectionReason: why, privacyStatus: to } = video?.status ?? {}
    if (uploadStatus === 'uploaded') return undefined
    if (uploadStatus === 'failed')
      return 'The video could not be read. Save it again as MP4 (H.264) and post it again.'
    if (uploadStatus !== 'rejected') {
      if (!shown) return null
      if (to === 'private')
        return 'The video is private there, so only you can see it. If you did not choose that, YouTube Studio says why.'
      const { regionRestriction, contentRating } = video?.contentDetails ?? {}
      return (
        blockedIn(regionRestriction) ??
        (contentRating?.ytRating === 'ytAgeRestricted'
          ? 'Only adults who are signed in can watch the video. If you did not choose that, YouTube Studio says why.'
          : null)
      )
    }
    // termsOfUse: "terms of use".
    const reason = why?.replace(/[A-Z]/g, (c: string) => ` ${c.toLowerCase()}`)
    return (
      REFUSED[why] ??
      `The video was refused (${reason ?? 'no reason given'}). YouTube Studio says more.`
    )
  },

  async edit(ctx, { ids: [id], text }) {
    const r = await api(ctx, 'YouTube video check', `videos?part=snippet&id=${id}`)
    const now = r.items?.[0]?.snippet
    if (!now) throw new ApiError('The video is not on YouTube any more', 404)
    return api(ctx, 'Changing the video on YouTube', 'videos?part=snippet', 'PUT', {
      id,
      snippet: { ...keptOf(now), ...youtubeWords(text) },
    })
  },

  findLags: true,
  async find(ctx, { i, text, parts, since, done }) {
    if (i) {
      const words = youtubeText(text)
      const q = query({ part: 'snippet', videoId: done[0], order: 'time', maxResults: '100' })
      const r = await api(ctx, 'YouTube comments', `commentThreads?${q}`)
      const mine = r.items
        .map((x: any) => x.snippet.topLevelComment)
        .filter((c: any) => c.snippet.authorChannelId?.value === tokenOf(ctx).id)
      return among(mine, done, (c) => c.snippet.textOriginal === words)
    }
    const { title } = youtubeWords(text || parts[0].media[0].name.replace(/\.\w+$/, ''))
    // Not one sent ahead, which nobody sees yet.
    const hidden = parts[0].visibility === 'private'
    const list = (await uploads(ctx, 1)).filter(
      (v) => v.at >= since && (hidden || v.to !== 'private'),
    )
    return among(list, done, (v) => v.title === title)
  },

  async fetchReplies(ctx, since) {
    const { id: own } = tokenOf(ctx)
    const out: RemoteReply[] = []
    /** How many answers each comment had, where YouTube listed only some of them. */
    const before = ctx.memo.get<Record<string, number>>() ?? {}
    const seen: typeof before = {}
    let pageToken: string | undefined
    // Those YouTube holds back until you look at them. They come only when asked for, and once you
    // let one through in YouTube Studio it is older than the last check.
    const held = query({
      part: 'snippet,replies',
      allThreadsRelatedToChannelId: own,
      moderationStatus: 'heldForReview',
      maxResults: '100',
      textFormat: 'plainText',
    })
    const waiting = await api(ctx, 'YouTube comments', `commentThreads?${held}`).catch((e) =>
      ctx.log('comments held for review', errMsg(e)),
    )
    for (let page = 0; page < REPLY_PAGES && (!page || pageToken); page++) {
      const q = query({
        part: 'snippet,replies',
        allThreadsRelatedToChannelId: own,
        order: 'time',
        maxResults: '100',
        textFormat: 'plainText',
        pageToken,
      })
      const r = await api(ctx, 'YouTube comments', `commentThreads?${q}`)
      for (const t of [...((!page && waiting?.items) || []), ...r.items]) {
        const { topLevelComment: top, videoId, totalReplyCount: total } = t.snippet
        let answers: any[] = t.replies?.comments ?? []
        if (total > answers.length) {
          seen[t.id] = total
          if (before[t.id] !== total) {
            const all = query({
              part: 'snippet',
              parentId: t.id,
              maxResults: '100',
              textFormat: 'plainText',
            })
            answers = (await api(ctx, 'YouTube comments', `comments?${all}`)).items
          }
        }
        const all = [top, ...answers]
          .map((c) => ({ ...c, at: new Date(c.snippet.publishedAt) }))
          .toSorted((a, b) => +a.at - +b.at)
        let theirs: string | undefined
        for (const c of all) {
          const { snippet: s, at } = c
          const mine = s.authorChannelId?.value === own
          // All under one comment is one conversation, so yours answers whoever spoke before it.
          if (!mine) theirs = c.id
          if (at < since) continue
          if (mine) {
            if (theirs)
              out.push({
                mine,
                remoteId: c.id,
                postRemoteId: theirs,
                text: s.textDisplay ?? '',
                createdAt: at,
              })
            continue
          }
          const ref: Ref = {
            parent: top.id,
            who: c.id === top.id ? undefined : s.authorDisplayName,
          }
          out.push({
            remoteId: c.id,
            threadKey: top.id,
            postRemoteId: videoId,
            authorName: s.authorDisplayName,
            authorHandle: s.authorDisplayName,
            text: s.textDisplay ?? '',
            createdAt: at,
            replyRef: JSON.stringify(ref),
            url: `${watch(videoId)}&lc=${c.id}`,
            files: s.imageUrl ? [{ kind: 'photo' }] : undefined,
            hidden: s.moderationStatus === 'heldForReview',
          })
        }
      }
      // Newest first. An answer under an older comment is found on the first page, if anywhere.
      const oldest = r.items.at(-1)?.snippet.topLevelComment.snippet.publishedAt
      if (!oldest || new Date(oldest) < since) break
      pageToken = r.nextPageToken
    }
    ctx.memo.set(seen)
    return out
  },

  replyMention: (ref) => (JSON.parse(ref) as Ref).who,
  async reply(ctx, ref, text) {
    const { parent, who } = JSON.parse(ref) as Ref
    const { id } = await api(ctx, 'YouTube reply', 'comments?part=snippet', 'POST', {
      snippet: { parentId: parent, textOriginal: youtubeText(withMention(who, text)) },
    })
    return { id }
  },
  removeReply: (ctx, id) =>
    api(ctx, 'Deleting the reply on YouTube', `comments?id=${id}`, 'DELETE').catch(async (e) => {
      // One that is gone already is a "400 processingFailure", as other faults are.
      if (!(e instanceof ApiError) || ![400, 404].includes(e.status)) throw e
      if ((await api(ctx, 'YouTube comments', `comments?part=id&id=${id}`)).items?.length) throw e
    }),
  hide: (ctx, { id }, on) =>
    api(
      ctx,
      'YouTube comment',
      `comments/setModerationStatus?${query({ id, moderationStatus: on ? 'rejected' : 'published' })}`,
      'POST',
    ),

  async metrics(ctx, ids) {
    const out: Record<string, Metrics> = {}
    for (let i = 0; i < ids.length; i += 50) {
      const some = ids.slice(i, i + 50).join(',')
      const r = await api(ctx, 'YouTube numbers', `videos?part=statistics&maxResults=50&id=${some}`)
      for (const { id, statistics: n } of r.items)
        out[id] = {
          impressions: Number(n.viewCount ?? 0),
          likes: Number(n.likeCount ?? 0),
          reposts: 0,
          replies: Number(n.commentCount ?? 0),
        }
      for (const [id, seconds] of await watched(ctx, some))
        if (out[id] && seconds) out[id].watchedSeconds = seconds
    }
    return out
  },

  async followers(ctx) {
    const { statistics: n } = await me(ctx, 'statistics')
    return n.hiddenSubscriberCount ? undefined : Number(n.subscriberCount)
  },

  async compare(ctx, handle) {
    const who = /^UC[\w-]{22}$/.test(handle) ? { id: handle } : { forHandle: `@${handle}` }
    const part = 'snippet,statistics,contentDetails'
    const r = await api(ctx, 'YouTube channel', `channels?${query({ part, ...who })}`)
    const c = r.items?.[0]
    if (!c) throw new ApiError('No such channel', 404)
    const newest = await videosIn(ctx, c.contentDetails.relatedPlaylists.uploads, 1)
    const ids = newest.map((v) => v.id).join()
    const numbers = ids
      ? await api(ctx, 'YouTube numbers', `videos?${query({ part: 'statistics', id: ids })}`)
      : { items: [] }
    const of = new Map<string, any>(numbers.items.map((v: any) => [v.id, v.statistics]))
    return {
      id: c.id,
      name: c.snippet.title,
      handle: c.snippet.customUrl?.replace(/^@/, '') ?? c.id,
      url: `https://www.youtube.com/channel/${c.id}`,
      followers: c.statistics.hiddenSubscriberCount
        ? undefined
        : Number(c.statistics.subscriberCount),
      back: newest.length < 50 ? undefined : newest.at(-1)!.at,
      posts: newest.flatMap((v) => {
        const n = of.get(v.id)
        const engagements = Number(n?.likeCount ?? 0) + Number(n?.commentCount ?? 0)
        // Its owner may hide them.
        const views = n?.viewCount === undefined ? undefined : Number(n.viewCount)
        return n ? { at: v.at, url: watch(v.id), text: v.title, engagements, views } : []
      }),
    }
  },

  posts: async (ctx) =>
    (await uploads(ctx, 2))
      .filter((v) => v.to === 'public')
      .map((v): OnAccount => ({
        id: v.id,
        url: watch(v.id),
        at: v.at,
        text: [v.title, v.description].filter(Boolean).join('\n\n'),
        files: 'video',
      })),
}
