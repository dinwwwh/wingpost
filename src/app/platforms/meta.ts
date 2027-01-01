import { isIP } from 'node:net'

import { errMsg } from '../../core/errors'
import { isPrivateAddress } from '../../core/public-fetch'
import { andList } from '../../core/words'
import {
  among,
  ApiError,
  type Audience,
  AuthExpiredError,
  countries,
  fewAtATime,
  type FileThere,
  isRetryable,
  jsonOrThrow,
  type LostItem,
  type MediaFile,
  type Metrics,
  must,
  type OnAccount,
  PartlyRead,
  peekJson,
  type PlatformCtx,
  pollOf,
  pollWait,
  type RemoteReply,
  REPLY_PAGES,
  SetupError,
  signInRefused,
  tokenOrThrow,
  TRAITS,
  TWICE,
} from './types'

/** Meta's "make a new container and try again" codes, and two it does not explain. */
const TRY_AGAIN = [2207001, 2207003, 2207032, 2207053, 2207076, 2207082]
/**
 * A clear no among codes that mean something else: a link or words against Facebook's rules, ones
 * people reported, an identity still to confirm (two codes), an account restricted for some days, a
 * role on the Page that may not post, a security check to do first.
 */
const REFUSED = [1404102, 1404132, 1346003, 1404078, 4854002, 1404112, 2853006, 1404006]
const CONFIRM =
  'Meta asks something of you first: sign in at facebook.com, or open the Instagram app, and do what it says.'
/** What to do before a lost sign-in is made again, by Meta's subcode: else the new one ends too. */
const FIRST: Record<number, string> = {
  459: CONFIRM,
  464: CONFIRM, // an account not confirmed yet
  490: CONFIRM,
  492: 'You no longer have a role on the Page, or it wants two-factor authentication on your Facebook account.',
}
/**
 * Meta cannot publish what it was just given yet: Instagram's "not ready" and "does not exist",
 * Threads' "Media Not Found".
 */
const NOT_READY = [2207027, 2207008, 4279009]

/**
 * The JSON answer of Meta's Graph API (Facebook, Instagram, Threads), or the error to throw. Its
 * error codes:
 * - 190 is a lost sign-in (`expired` says what to do), sometimes with something to do first.
 * - 4, 17, 32, 341, 613 and 80000-80099 (per Page or Instagram account) are rate limits, sent as
 *   400 or 403 and treated as a 429, so background work rests instead of trying every few minutes.
 *   Not Instagram's 4/2207051 ("we restrict certain activity"): sending it again makes it worse,
 *   and people have seen it for posts that went out.
 * - 368 ("temporarily blocked from posting") and 1390008 ("posting too fast") pass with time, but
 *   not with a subcode of `REFUSED`: that is about the post, or who sends it.
 * - Instagram's 2207042 is its 24-hour publishing limit: tried again some hours later.
 * - Instagram's "try again" errors (Meta slow to fetch the file, a container not made) are tried
 *   again, except on a call that `creates` what people see (a post, a comment), which may have
 *   gone out all the same: that is told as no clear answer (a 500).
 * - 1/2853006 says the person's role on the Page does not let them post: a clear no.
 * - 1 and 2 are "something went wrong": Instagram has said so of posts that went out, so on such a
 *   call they (and 2207051) are no clear answer either.
 * - A rate limit waits as long as Meta's usage header says, 15 minutes at least.
 * - A post not ready to be published yet sent nothing: tried again.
 */
export async function graphJson(
  res: Response,
  what: string,
  expired: string,
  creates = false,
): Promise<any> {
  if (res.ok) return jsonOrThrow(res, what)
  const err = (await peekJson(res))?.error ?? {}
  const sub = err.error_subcode
  const e: ApiError = await jsonOrThrow(res, what).catch((x) => x)
  // The object is not there (a post deleted on Meta): only that one is skipped where it is read.
  if (
    (err.code === 100 && (sub === 33 || err.type === 'GraphMethodException')) ||
    (err.code === 10 && /does not exist/i.test(err.message))
  )
    throw new NotThere(e.message, res.status)
  if ([err.code, sub].some((x) => x === 2874008 || (x >= 2932001 && x <= 2932010)))
    throw new NoInsights('Facebook counts no views here', res.status)
  if (err.code === 10 && /not enough viewers/i.test(err.message))
    throw new NoInsights('Not enough viewers yet', res.status)
  const reconnect = expired.split('. ')[1]
  // The app itself: one Meta blocked or nobody used for 90 days (code 200), or a deleted one (190).
  if (/^API access (blocked|deactivated)/i.test(err.message))
    throw new AuthExpiredError(
      `Meta has switched off your app. Open it at developers.facebook.com/apps and do what Meta asks there. ${reconnect}`,
    )
  if (/application has been deleted/i.test(err.message))
    throw new AuthExpiredError(
      'Your Meta app was deleted. Make a new one, as the setup guide shows, and paste its keys.',
    )
  if (err.code === 190 && FIRST[sub]) throw new AuthExpiredError(`${FIRST[sub]} ${reconnect}`)
  if (err.code === 190 || (err.type === 'OAuthException' && res.status === 401))
    throw new AuthExpiredError(expired)
  if (err.code === 9004 || sub === 2207052)
    throw new NoDownload(`${what} failed: ${NO_DOWNLOAD}`, 400)
  // "Duplicate posts cannot be published consecutively."
  if (err.code === 506)
    throw new ApiError(
      'Facebook has just had a post with these words. To post them again, change them a little.',
      TWICE,
    )
  // Said as a missing permission, which it is not.
  if (sub === 1609008 || sub === 1611248)
    throw new ApiError(
      'Facebook takes some links to its own posts, videos and events only from its app. Take the link out, or copy it from the address bar of your browser.',
      400,
    )
  // "Invalid user id".
  if (err.code === 110)
    throw new NoSuchUser(
      `${what} failed: one of the people tagged or invited cannot be. Check the usernames, and that their accounts are public.`,
      400,
    )
  const limited =
    sub !== 2207051 &&
    ([4, 17, 32, 341, 613].includes(err.code) || (err.code >= 80000 && err.code < 80100))
  // A permission never given, or taken away since (on Threads, a private profile's end after 90 days).
  // Not with Instagram's numbers for a post itself: someone who cannot be tagged (210), an account
  // with too few followers for a trial reel (10).
  const ofPost = sub >= 2207000 && sub < 2208000
  if (!ofPost && (err.code === 10 || (err.code >= 200 && err.code < 300))) {
    e.message = `${e.message.replace(/\.$/, '')}. ${reconnect}`
    throw e
  }
  if (sub === 2207050 || sub === 4279013) {
    const app = sub === 2207050 ? 'Instagram' : 'Threads'
    throw new ApiError(
      `${what} failed: ${app} has restricted this account. Open the ${app} app and do what it asks, then try again.`,
      400,
    )
  }
  // "Invalid Link Attachment": Threads makes a card of the link itself. People see it for some
  // hours of links with nothing wrong with them, and then the same post goes out.
  if (sub === 4279047) {
    const link = new ApiError(
      'Threads did not take the link in this post. If it goes on, check that its page opens for everyone.',
      400,
    )
    throw Object.assign(link, { retryable: true, retryAfterMs: 30 * 60_000 })
  }
  // "Fatal": a video it had taken, refused again however often it is sent.
  if (sub === 2207085) throw new ApiError(`${what} failed: ${META_WHY[sub]}`, 400)
  if (REFUSED.includes(sub)) throw e
  const tryAgain = TRY_AGAIN.includes(sub)
  const wait = limited
    ? Math.max(15, regainIn(res))
    : [368, 1390008].includes(err.code) || [368, 1390008].includes(sub)
      ? 10
      : sub === 2207042
        ? 180
        : !creates && tryAgain
          ? 10
          : 0
  if (NOT_READY.includes(sub))
    throw Object.assign(new NotReady(e.message, res.status), { retryAfterMs: e.retryAfterMs })
  // A post or comment Meta says to try again may be out all the same: told as no clear answer.
  // So may an upload it no longer finds (2207006), as it says that once the post is out.
  if (creates && (tryAgain || [2207051, 2207006].includes(sub) || [1, 2].includes(err.code))) {
    // A 503 is a clear no, whatever it says.
    if (e.status !== 503) e.status = 500
    throw e
  }
  if (wait) {
    if (limited) e.status = 429
    e.retryable = true
    e.retryAfterMs = Math.max(e.retryAfterMs ?? 0, wait * 60_000)
    throw e
  }
  // Words that say nothing come with Meta's number, to look it up.
  const { message = '', error_user_msg: words = message } = err
  if (sub && /^(fatal|invalid parameter|an (unknown|unexpected) error)\b/i.test(words))
    e.message += ` (Meta's number ${err.code}/${sub})`
  throw e
}

/**
 * The minutes until Meta lets calls through again, from its usage header (per Page or Instagram
 * account), at most a day; 0 when it does not say.
 */
function regainIn(res: Response): number {
  try {
    const usage = JSON.parse(res.headers.get('x-business-use-case-usage') ?? '{}')
    const mins = Object.values(usage)
      .flat()
      .map((u: any) => Number(u?.estimated_time_to_regain_access) || 0)
    return Math.min(Math.max(0, ...mins), 24 * 60)
  } catch {
    return 0
  }
}

/** Meta could not fetch a photo or video: it says so of a page it got instead, too (code 9004). */
const NO_DOWNLOAD =
  "it could not download the file from this server. Check that its address is open to the internet, with no sign-in page or bot check (Cloudflare's Bot Fight Mode) in the way. Or save storage in Settings, Backup: it is then downloaded from there."
export class NoDownload extends ApiError {}

/**
 * What Threads' media codes and Instagram's numbered ones mean, as their troubleshooting pages
 * list them.
 */
const META_WHY: Record<string, string> = {
  FAILED_DOWNLOADING_VIDEO: NO_DOWNLOAD,
  FAILED_DOWNLOADING_IMAGE: NO_DOWNLOAD,
  FAILED_PROCESSING_VIDEO:
    'it could not process the video. Save it again as MP4 (H.264) and replace it.',
  FAILED_PROCESSING_IMAGE: 'it could not process the photo. Save it again as JPEG and replace it.',
  INVALID_FRAME_RATE: 'its frame rate must be 23 to 60 frames per second.',
  INVALID_DURATION: 'it is too long or too short (Threads takes up to 5 minutes).',
  INVALID_BIT_RATE: 'its bit rate is too high. Save it again at a lower quality.',
  INVALID_ASPECT_RATIO: 'it is too wide or too tall.',
  // Meta's own spelling, as Threads sends it.
  INVALID_ASPEC_RATIO: 'it is too wide or too tall.',
  FAILED_PROCESSING_AUDIO: 'its sound could not be read. Save it again with AAC sound.',
  INVALID_AUDIO_CHANNELS: 'its sound must be mono or stereo.',
  INVALID_AUDIO_CHANNEL_LAYOUT: 'its sound must be mono or stereo.',
  INVALID_VIDEO_FORMAT: 'its format is not one Threads takes. Save it again as MP4 (H.264).',
  UNKNOWN: 'Meta gives no reason.',
  ERROR: 'Meta gives no reason.',
  0: 'Meta gives no reason. Save a video again as MP4 (H.264, no HDR, 25 Mbps at most), a photo as JPEG, and replace it.',
  2207003: 'it could not download the file from this server in time.',
  2207004: 'the photo is too large (Instagram takes up to 8 MB).',
  2207005: 'its format is not one Instagram takes. Save it again as JPEG.',
  2207009: 'it is too wide or too tall.',
  2207026: 'its format is not one Instagram takes. Save it again as MP4 (H.264).',
  2207052: NO_DOWNLOAD,
  2207085:
    'Instagram gives no reason. Save the video again as MP4 (H.264, 25 Mbps at most) and replace it, or post it in the Instagram app.',
}

/** Calls whose POST shows at once: not a photo upload, or a container (Instagram, Threads). */
export const SHOWS = /\/(\w+_publish|comments|replies|feed|videos|photo_stories|video_stories)$/

/** Meta says the object asked for is not there: deleted, or never this login's. */
export class NotThere extends ApiError {}
/** No account has this username, or one that apps cannot see. */
export class NoSuchUser extends ApiError {}
/**
 * No views are told: for a Facebook post, for any on a Page with under 100 followers, or for an
 * Instagram story with under 5 viewers.
 */
export class NoInsights extends ApiError {}
/** Meta says a post it was just given cannot be published yet: nothing went out. */
class NotReady extends ApiError {
  override retryable = true
}

/**
 * Deletes a post on Meta. Meta answers "not found" both for a post deleted already and for one
 * this login may not delete, so then it reads the post back: only one it cannot find is gone.
 * Any other error from the read leaves it unknown, and is thrown.
 */
export async function metaDelete(
  del: () => Promise<unknown>,
  read: () => Promise<unknown>,
  refused: string,
) {
  try {
    await del()
  } catch (e) {
    if (!(e instanceof NotThere)) throw e
    try {
      await read()
    } catch (gone) {
      if (gone instanceof NotThere) return
      throw gone
    }
    throw new ApiError(refused, 403)
  }
}

/**
 * A lost story: it has no words to know it by, so the only one made within 15 minutes from then.
 * Two (one made by hand) leave it unknown.
 */
export function lostStory(stories: { id: string; at: Date }[], { since, done }: LostItem) {
  const near = stories.filter(
    ({ id, at }) => at >= since && +at < +since + 15 * 60_000 && !done.includes(id),
  )
  if (near.length === 1) return near[0].id
  // One sent later may be it, and after a day a story is gone.
  const any = stories.some(({ id, at }) => at >= since && !done.includes(id))
  return any || +since < Date.now() - 23 * 3600_000 ? undefined : null
}

/** A name only this machine or network can reach. */
const LOCAL_NAME = /^(localhost|.+\.(local|localhost|internal|test|lan|home|home\.arpa))$/i

/** Whether the internet can reach this address: not a private IP, nor a name only this network knows. */
export function reachable(url: string | URL): boolean {
  const host = new URL(url).hostname.replace(/^\[|\]$/g, '')
  return isIP(host) ? !isPrivateAddress(host) : !LOCAL_NAME.test(host) && host.includes('.')
}

/** An app without App Review signs in only people with a role in it. */
export const asTester = (role: string, invites: string) => ({
  you: `First add them to your Meta app: open App roles, then Roles, then Add people, and choose ${role}. Meta lets nobody else sign in with it.`,
  they: `First accept the invite to the app: ${invites}.`,
})

/** What to fix when a platform that downloads media (Threads, Instagram) cannot reach this server. */
export const needsPublicUrl = (name: string, what = 'Photos and videos') =>
  `${what} for ${name} are downloaded from this server, so it needs a public address. Set the public URL in Settings, General. Without one, save storage in Settings, Backup: they go through that.`

/** The link Meta downloads a file from (Threads, Instagram). `jpeg`: a JPEG copy, at most so wide. */
export async function mediaLink(m: MediaFile, platform: string, jpeg?: number): Promise<string> {
  const url = await m.publicUrl(jpeg)
  if (!reachable(url)) throw new ApiError(needsPublicUrl(platform), 400)
  return url
}

/** The long-lived token (60 days, renewed weekly while in use) and who it posts as. */
export type MetaToken = {
  token: string
  userId: string
  username: string
  at: number
  /** What the sign-in asked for, so a feature turned on later asks to connect again. */
  scopes?: string[]
}

const DAY = 24 * 3600_000

/** Asks for a token of the app itself, which only the right App ID and secret get. */
export const asMetaApp = ({ fetch, keys }: PlatformCtx, graph: string) =>
  fetch(
    `${graph}/oauth/access_token?${new URLSearchParams({
      client_id: keys.appId.trim(),
      client_secret: keys.appSecret.trim(),
      grant_type: 'client_credentials',
    })}`,
  )

/**
 * Sign-in and calls for Threads and Instagram, which work the same way: an OAuth code traded at
 * `tokenUrl`, then for a 60-day token (`exchange`) renewed weekly (`refresh`), Bearer calls to
 * `api`, and media containers that Meta fetches by link and that must be ready before posting.
 */
export function metaApi(o: {
  name: string
  graph: string
  api: string
  /** Instagram and Threads login; not set where Facebook login signs in (Instagram through Facebook). */
  authorizeUrl?: string
  tokenUrl?: string
  /** Which keys to copy again when they are refused, and where. */
  keys?: string
  exchange?: string
  /** How a token is renewed; not set where it never runs out (a Facebook Page's). */
  refresh?: string
  /** The fields that say how a container is doing (Threads and Instagram name them differently). */
  statusFields: string
  /** How many times to ask: after 1, 2, 4, then every 5 seconds. */
  tries: number
}) {
  const expired = `The ${o.name} sign-in expired. Reconnect ${o.name}.`
  // One renewal a run (a publish, an inbox check), shared by its calls, even those at once: one
  // that failed is not asked again before the next run.
  const renewing = new WeakMap<PlatformCtx, Promise<MetaToken>>()

  function tokenOf(ctx: PlatformCtx): MetaToken {
    const t = ctx.token as MetaToken | undefined
    if (!t?.token) throw new SetupError(`Connect your ${o.name} account first`)
    return t
  }

  /** Renews the token when it is a week old, so it never reaches its 60 days while in use. */
  function fresh(ctx: PlatformCtx): Promise<MetaToken> {
    const t = tokenOf(ctx)
    if (!o.refresh || Date.now() - t.at < 7 * DAY) return Promise.resolve(t)
    let p = renewing.get(ctx)
    if (!p) renewing.set(ctx, (p = renew(ctx, t)))
    return p
  }
  async function renew(ctx: PlatformCtx, t: MetaToken): Promise<MetaToken> {
    const q = new URLSearchParams({ grant_type: o.refresh!, access_token: t.token })
    const res = await ctx.fetch(`${o.graph}/refresh_access_token?${q}`)
    if (!res.ok) {
      // Past 60 days it can only be signed in again; anything else waits for the next run.
      if ((await peekJson(res))?.error?.code === 190) throw new AuthExpiredError(expired)
      return t
    }
    const token = (await res.json().catch(() => ({})))?.access_token
    // An answer with no token keeps the one that works.
    if (!token) return t
    const next = { ...t, token, at: Date.now() }
    ctx.saveToken(next)
    return next
  }

  /** `params` go in the URL, or as a form with POST. */
  async function api(
    ctx: PlatformCtx,
    path: string,
    params: Record<string, string | undefined> = {},
    method: 'GET' | 'POST' | 'DELETE' = 'GET',
    what = o.name,
  ): Promise<any> {
    const t = await fresh(ctx)
    const url = new URL(`${o.api}/${path}`)
    const set = Object.entries(params).filter((e): e is [string, string] => e[1] !== undefined)
    if (method !== 'POST') for (const [k, v] of set) url.searchParams.set(k, v)
    // The token goes in a header, never in the URL, where proxies and logs would keep it.
    const res = await ctx.fetch(url, {
      method,
      body: method === 'POST' ? new URLSearchParams(set) : undefined,
      headers: { authorization: `Bearer ${t.token}` },
    })
    return graphJson(res, what, expired, method === 'POST' && SHOWS.test(path))
  }

  /** A list that comes newest first, in pages: until one reaches back past `since`. */
  const newest = (
    ctx: PlatformCtx,
    path: string,
    params: Record<string, string>,
    since: Date,
  ): Promise<any[]> => pagesTo(since, 'timestamp', (after) => api(ctx, path, { ...params, after }))

  /**
   * Waits until Meta has fetched and processed a media container (a video takes a while). `file`
   * names it in the error, so the one to replace in a carousel is known.
   */
  async function ready(ctx: PlatformCtx, id: string, file = 'the file') {
    must(id, `${o.name} upload`)
    for (let n = 0; n < o.tries; n++) {
      const c = await api(ctx, id, { fields: o.statusFields }, 'GET', `${o.name} upload`).catch(
        (e) => {
          // One just made can take some seconds to be found.
          if (e instanceof NotThere || e instanceof NotReady) return n < 4 ? {} : null
          throw e
        },
      )
      // Some Instagram accounts never say how one is doing: publishing it tells.
      if (!c) return
      const code = c.status_code ?? c.status
      if (code === 'FINISHED' || code === 'PUBLISHED') return
      if (code === 'ERROR' || code === 'EXPIRED') {
        // The reason comes as a code: said in words. A download Meta could not make (this server
        // busy for a moment) may well work on the next try.
        // Instagram puts a number in a sentence ("...failed with error code 2207026").
        const why = String(c.error_message ?? c.status ?? code)
        const key = /\b2207\d{3}\b|(?<=error code )0\b/.exec(why)?.[0] ?? why
        const says = META_WHY[key] ?? why
        const err = new (says === NO_DOWNLOAD ? NoDownload : ApiError)(
          `${o.name} could not use ${file}: ${says}`,
          400,
        )
        err.retryable =
          /^(FAILED_DOWNLOADING|UNKNOWN|ERROR$|0$)/.test(key) || TRY_AGAIN.includes(Number(key))
        throw err
      }
      await pollWait(ctx, n)
    }
    throw new Error(`${o.name} is still processing the file. Try again later.`)
  }

  /**
   * Publishes a container. Meta may answer with an error, or not at all, though the post went out:
   * then its container says PUBLISHED, and the post is the newest in `list`, made since the call.
   */
  async function publishOnce(
    ctx: PlatformCtx,
    path: string,
    id: string,
    list: string,
    what: string,
  ) {
    const from = Math.floor(Date.now() / 1000) * 1000 // Meta's times are in whole seconds
    try {
      return await api(ctx, path, { creation_id: id }, 'POST', what)
    } catch (e) {
      if (e instanceof AuthExpiredError) throw e
      let out = false
      // "Not ready" is near always true: one look, so it is soon published again.
      const looks = e instanceof NotReady ? 1 : 3
      for (let n = 0; n < looks; n++) {
        await pollWait(ctx, n)
        const c = await api(ctx, id, { fields: o.statusFields }).catch(() => ({}))
        out ||= (c.status_code ?? c.status) === 'PUBLISHED'
        if (!out) continue
        const r = await api(ctx, list, { fields: 'id,timestamp', limit: '1' }).catch(() => ({}))
        const post = r.data?.[0]
        if (new Date(post?.timestamp).getTime() >= from) return post
      }
      // Seen while a Page or account has to confirm who it is: what it is given is thrown away.
      if (e instanceof NotThere && !out)
        throw new NotThere(
          `${what} failed: ${o.name} did not keep what it was just given. See in the Facebook and ${o.name} apps whether Meta asks something of you, do that, then use Retry.`,
          400,
        )
      // Out, but not in the list yet: told as no clear answer (a 500), so it is not sent again.
      throw out ? new ApiError(e instanceof Error ? e.message : String(e), 500) : e
    }
  }

  /**
   * Publishes a container, asking again for about 3 minutes while Meta says it is not ready: it may
   * say so even of one it called finished, and nothing went out.
   */
  async function publish(...call: Parameters<typeof publishOnce>) {
    for (let n = 0; ; n++)
      try {
        return await publishOnce(...call)
      } catch (e) {
        if (!(e instanceof NotReady) || n === 30) throw e
        await pollWait(call[0], n)
      }
  }

  /** A lost post, by its words (`field`) among the newest in `list`. */
  async function lost(ctx: PlatformCtx, list: string, field: string, item: LostItem) {
    const words = item.text.trim()
    if (!words) return undefined
    const { data = [] } = await api(ctx, list, { fields: `id,${field},timestamp`, limit: '10' })
    const since = data.filter((x: any) => new Date(x.timestamp) >= item.since)
    return among(since, item.done, (x) => x[field]?.trim() === words)
  }

  /** Where the person signs in, asking for `ctx.scopes`. */
  async function authorize(ctx: PlatformCtx, redirectUri: string, state: string) {
    if (!ctx.keys.appId) throw new SetupError(`Add the ${o.name} App ID first`)
    const u = new URL(o.authorizeUrl!)
    u.searchParams.set('client_id', ctx.keys.appId.trim())
    u.searchParams.set('redirect_uri', redirectUri)
    u.searchParams.set('scope', ctx.scopes.join(','))
    u.searchParams.set('response_type', 'code')
    u.searchParams.set('state', state)
    return u.toString()
  }

  /** Trades the code from the sign-in for a 60-day token, and keeps it. */
  async function signIn(ctx: PlatformCtx, params: URLSearchParams, redirectUri: string) {
    signInRefused(params, o.name)
    // Instagram adds "#_" to the code.
    const code = params.get('code')?.replace(/#_$/, '')
    if (!code) throw new Error(`${o.name} did not return a code`)
    const secret = ctx.keys.appSecret.trim()
    const short = await tokenOrThrow(
      await ctx.fetch(o.tokenUrl!, {
        method: 'POST',
        body: new URLSearchParams({
          client_id: ctx.keys.appId.trim(),
          client_secret: secret,
          grant_type: 'authorization_code',
          redirect_uri: redirectUri,
          code,
        }),
      }),
      o.name,
      o.keys!,
    )
    // Instagram may wrap its answer in `data`, and says which permissions the person allowed.
    const first = short.data?.[0] ?? short
    const allowed: string[] | undefined = !first.permissions
      ? undefined
      : typeof first.permissions === 'string'
        ? first.permissions.split(',')
        : first.permissions
    const q = new URLSearchParams({
      grant_type: o.exchange!,
      client_secret: secret,
      access_token: first.access_token,
    })
    const long = await jsonOrThrow(
      await ctx.fetch(`${o.graph}/access_token?${q}`),
      `${o.name} long-lived token`,
    )
    if (!long.access_token) throw new Error(`${o.name} did not send a sign-in token. Try again.`)
    ctx.saveToken({
      token: long.access_token,
      userId: '',
      username: '',
      at: Date.now(),
      scopes: allowed ? ctx.scopes.filter((x) => allowed.includes(x)) : ctx.scopes,
    })
  }

  return { tokenOf, fresh, api, newest, ready, publish, lost, authorize, signIn }
}
export type MetaApi = ReturnType<typeof metaApi>

/** Who the followers are, from Meta's insights: each trait is a question of its own. */
export async function audienceOf(
  ask: (query: Record<string, string>) => Promise<any>,
): Promise<Audience> {
  const all = await Promise.all(
    TRAITS.map(async (breakdown) => {
      const r = await ask({
        metric: 'follower_demographics',
        period: 'lifetime',
        metric_type: 'total_value',
        breakdown,
      })
      const found: any[] = r.data?.[0]?.total_value?.breakdowns?.[0]?.results ?? []
      return [breakdown, found.map((x) => [x.dimension_values.at(-1), x.value])]
    }),
  )
  return Object.fromEntries(all)
}

/** One number by its name, from an answer of Meta's insights. */
export const insights = (r: any) => (name: string) => {
  const m = (r?.data ?? []).find((x: any) => x.name === name)
  return Number(m?.total_value?.value ?? m?.values?.[0]?.value ?? 0)
}

/**
 * How long people watch a video, from its insights. Left out where Meta does not tell: it would cost
 * the post its other numbers.
 */
export async function watching(ctx: PlatformCtx, answer: Promise<any>, time: string, skips = '') {
  const n = insights(await answer.catch((e) => ctx.log('watch time', e)))
  // Nobody watched it yet, or an old video that has none.
  if (!n(time)) return {}
  return { watchedSeconds: n(time) / 1000, ...(skips && { skippedPercent: n(skips) }) }
}

/**
 * The numbers of each post, a few at a time: one by one, a few hundred posts take minutes. A post
 * deleted on Meta only skips that post. Anything else (a retired metric, a permission taken away, a
 * lost login, a rate limit) stops the read and is shown: never zeros that look fresh.
 */
export async function metricsOf(
  ctx: PlatformCtx,
  name: string,
  ids: string[],
  read: (id: string) => Promise<Metrics>,
) {
  const out: Record<string, Metrics> = {}
  await fewAtATime(ids, async (id) => {
    try {
      out[id] = await read(id)
    } catch (e) {
      if (!(e instanceof NotThere)) throw e
      ctx.log(`${name} metrics`, e)
    }
  }).catch((e) => {
    throw new PartlyRead(out, e)
  })
  return out
}

/**
 * Meta takes a video with a song in it, then looks whose it is. Each owner says where nobody may
 * watch or hear it. Null: everyone may. Undefined: not known yet.
 */
export const CLAIMS = 'copyright_check_information'
export function claimed(video: any, more: string) {
  const { status, copyright_matches } = video[CLAIMS] ?? {}
  if (status?.status === 'in_progress') return undefined
  const found: any[] = copyright_matches ?? []
  const where = (what: 'BLOCK' | 'MUTE') => [
    ...new Set<string>(
      found
        .flatMap((x) => x.owner_copyright_policy?.actions ?? [])
        .flatMap((a) => (a.action === what ? (a.geos ?? []) : [])),
    ),
  ]
  const [blocked, muted] = [where('BLOCK'), where('MUTE')]
  if (!blocked.length && !muted.length) return null
  const does = [
    ...(blocked.length ? [`is blocked in ${countries(blocked)}`] : []),
    ...(muted.length ? [`has no sound in ${countries(muted)}`] : []),
  ]
  const works = found.map((x) => `“${x.content_title}”${x.author ? ` by ${x.author}` : ''}`)
  return `The video ${does.join(' and ')}, over ${andList(new Set(works))}. ${more}`
}

/** The files of a post on Threads or Instagram; `read` asks for fields of a post or of one of its files. */
export async function filesOnMeta(
  read: (id: string, fields: string) => Promise<any>,
  id: string,
): Promise<FileThere[]> {
  const fields = 'media_type,media_url,alt_text'
  const post = await read(id, `${fields},children`)
  const files: any[] = post.children
    ? await Promise.all(post.children.data.map((x: any) => read(x.id, fields)))
    : [post]
  return files
    .filter((x) => ['IMAGE', 'VIDEO'].includes(x.media_type))
    .map((x) => ({ url: x.media_url, alt: x.alt_text }))
}

/** Posts as Threads and Instagram list them; `words` is the field with their text. */
export const onAccount = (data: any[] = [], words: 'text' | 'caption'): OnAccount[] =>
  data.map((x) => ({
    id: x.id,
    url: x.permalink,
    at: new Date(x.timestamp),
    text: [x[words], x.text_attachment?.plaintext].filter(Boolean).join('\n\n'),
    link: x.link_attachment_url ?? x.text_attachment?.link_attachment_url,
    // On Threads, words or files covered until tapped.
    warning:
      x.is_spoiler_media || [x.text_entities?.data ?? x.text_entities].flat().some(Boolean)
        ? 'Spoiler'
        : undefined,
    untold: x.is_quote_post ? 'The post it quotes' : x.gif_url && 'Its GIF',
    after: x.replied_to?.id,
    poll: x.poll_attachment
      ? pollOf(
          ['a', 'b', 'c', 'd'].map((k) => x.poll_attachment[`option_${k}`]).filter(Boolean),
          x.timestamp,
          x.poll_attachment.expiration_timestamp,
        )
      : undefined,
    files: ({ IMAGE: 'photo', VIDEO: 'video', CAROUSEL_ALBUM: 'photos' } as const)[
      x.media_type as string
    ],
  }))

/** What Meta lists newest first, in pages: until one reaches back past `since`, by its field `at`. */
export async function pagesTo(
  since: Date,
  at: string,
  read: (after?: string) => Promise<any>,
): Promise<any[]> {
  const out: any[] = []
  let after: string | undefined
  for (let page = 0; page < REPLY_PAGES; page++) {
    const r = await read(after)
    const list: any[] = r.data ?? []
    out.push(...list)
    const next = r.paging?.next && r.paging.cursors?.after
    // The same cursor again would read the same page over and over.
    if (!next || next === after || !list.length || new Date(list.at(-1)[at]) < since) break
    after = next
  }
  return out
}

/** From when to look for posts that tag the account: people also tag it a while after posting. */
export const tagsFrom = (since: Date) => new Date(Math.min(+since, Date.now() - 2 * DAY))

/**
 * The comments, and posts of others that tag the account. Not every app may read those: one that
 * was refused asks again a day later, and its comments arrive all the same.
 */
export async function andTags(
  ctx: PlatformCtx,
  comments: () => Promise<RemoteReply[]>,
  tags: () => Promise<RemoteReply[]>,
) {
  let refused = ctx.memo.get<{ refused?: number }>()?.refused ?? 0
  const out = await comments()
  if (Date.now() - refused > DAY)
    try {
      out.push(...(await tags()))
      refused = 0
    } catch (e) {
      if (isRetryable(e)) throw new PartlyRead(out, e)
      ctx.log('posts that tag you', errMsg(e))
      refused = Date.now()
    }
  ctx.memo.set({ ...ctx.memo.get<object>(), refused })
  return out
}

/** What someone's post that tags the account says in the Inbox. */
export const taggedYou = (words?: string) =>
  `Tagged you in a post${words?.trim() ? `: ${words.trim()}` : ''}`
