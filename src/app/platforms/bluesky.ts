import { sha256 } from '../../core/auth/tokens'
import { errMsg, httpUrl, UserError } from '../../core/errors'
import { placed } from '../photo-places'
import { asVtt } from '../subtitles'
import { articleOf } from './article'
import { type PictureFile, sendPictures } from './article-pictures'
import {
  articleWords,
  BARE_LINK,
  BSKY_POST,
  BSKY_TAG,
  CASHTAG,
  cut,
  firstLink,
  graphemes,
  LINK_RE,
  shortLink,
  TURNS,
} from './count'
import { languageOf } from './language'
import {
  blocksOf,
  filesIn,
  firstPicture,
  photosOf,
  type Picture,
  pictureBlock,
  textIn,
} from './leaflet'
import { loadCard } from './link-card'
import {
  ApiError,
  AuthExpiredError,
  isRetryable,
  jsonOrThrow,
  type MediaFile,
  type Metrics,
  must,
  NO_SUBTITLES,
  type OnAccount,
  OtherServerError,
  PartGoneError,
  peekJson,
  pickMedia,
  type Platform,
  type PlatformCtx,
  POLLS_10_MIN,
  pollWait,
  type Progress,
  type PublishPart,
  type RemoteReply,
  REPLY_FROM,
  REPLY_PAGES,
  type ReplyFile,
  type ReplyFrom,
  SENSITIVE,
  sentNothing,
  SetupError,
  type TheirReply,
  uploadEach,
} from './types'

type Session = {
  did: string
  handle: string
  accessJwt: string
  refreshJwt: string
  pds: string
  /** Its email was not confirmed when it signed in. */
  unconfirmed?: boolean
}
const DEFAULT_PDS = 'https://bsky.social'
const enc = new TextEncoder()

/** A server address such as https://bsky.social, without a trailing slash; null for anything else. */
const origin = (u: unknown) => {
  const url = typeof u === 'string' ? URL.parse(u) : null
  return url && /^https?:$/.test(url.protocol) && url.href === `${url.origin}/` ? url.origin : null
}

/** How long a rate limit lasts: Bluesky says when it resets, in epoch seconds (no Retry-After). */
function limitWait(res: Response) {
  const reset = Number(res.headers.get('ratelimit-reset'))
  return res.status === 429 && reset ? reset * 1000 - Date.now() : 0
}

/** The server an account is on now: it can be on any, and move. */
async function serverOf(ctx: PlatformCtx, handle: string) {
  if (handle.includes('@')) return null
  const read = async (url: string) => jsonOrThrow(await ctx.fetch(url), 'Bluesky server lookup')
  const { did } = await read(
    `https://public.api.bsky.app/xrpc/com.atproto.identity.resolveHandle?handle=${encodeURIComponent(handle)}`,
  )
  const pds = homeOf(await read(`https://plc.directory/${encodeURIComponent(did)}`))
  return pds && new URL(pds).hostname.endsWith('.bsky.network') ? DEFAULT_PDS : pds
}
const homeOf = (didDoc: any) =>
  origin(didDoc?.service?.find((s: any) => s.type === 'AtprotoPersonalDataServer')?.serviceEndpoint)

async function login(ctx: PlatformCtx): Promise<Session> {
  const typed = (ctx.keys.handle ?? '').trim().replace(/^@|^(https:\/\/)?bsky\.app\/profile\//, '')
  const password = (ctx.keys.appPassword ?? '').trim()
  if (!typed || !password) throw new SetupError('Add your Bluesky handle and app password')
  // Typed as people say it, "eurosky.social", it is fine too.
  const server = ctx.keys.pds?.trim() || DEFAULT_PDS
  const pdsHint = origin(/^[\w-]+(\.[\w-]+)+$/.test(server) ? `https://${server}` : server)
  if (!pdsHint) throw new SetupError('The Bluesky server should look like https://bsky.social')
  // As Bluesky's own app: "ann" is ann.bsky.social. An email address will do too.
  const identifier = /[.@]/.test(typed) ? typed : `${typed}.${new URL(pdsHint).hostname}`
  const res = await ctx.fetch(`${pdsHint}/xrpc/com.atproto.server.createSession`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ identifier, password }),
  })
  if (res.status === 401) {
    const b = await peekJson(res)
    // Signing in with the main password on an account with email codes asks for a code.
    if (b?.error === 'AuthFactorTokenRequired')
      throw new AuthExpiredError('Use an app password, not your main Bluesky password.')
    // Signing in again cannot fix this one.
    if (b?.error === 'AccountTakedown')
      throw new SetupError(
        'Bluesky has suspended this account. Contact Bluesky support to get it back.',
      )
    const home = await serverOf(ctx, identifier).catch(() => null)
    if (home && home !== pdsHint) throw new OtherServerError(identifier, home)
    throw new AuthExpiredError('Bluesky rejected the handle or app password')
  }
  const b = await jsonOrThrow(res, 'Bluesky sign-in', limitWait(res))
  const pds = homeOf(b.didDoc) ?? pdsHint
  const s: Session = {
    did: b.did,
    handle: b.handle,
    accessJwt: b.accessJwt,
    refreshJwt: b.refreshJwt,
    pds,
    unconfirmed: b.emailConfirmed === false || undefined,
  }
  ctx.saveToken(s)
  return s
}

// One refresh per session: a second caller (a reply from the inbox while a post goes out) gets
// the first one's result instead of spending the same refresh token and falling back to a sign-in.
// A good result is kept for a minute, since a caller that loaded the old session just before the
// refresh finished still holds the spent token.
const refreshing = new Map<string, Promise<Session>>()

function refresh(ctx: PlatformCtx, old: Session): Promise<Session> {
  const k = old.refreshJwt || old.did
  let p = refreshing.get(k)
  if (!p) {
    p = doRefresh(ctx, old).then(
      (s) => {
        setTimeout(() => refreshing.delete(k), 60_000).unref()
        return s
      },
      (e) => {
        refreshing.delete(k)
        throw e
      },
    )
    refreshing.set(k, p)
  }
  return p.then((s) => {
    ctx.token = s
    return s
  })
}

/** Swaps the refresh token for a new session; falls back to signing in again. Sign-ins are rate limited, refreshes are not. */
async function doRefresh(ctx: PlatformCtx, old: Session): Promise<Session> {
  if (old.refreshJwt) {
    const res = await ctx.fetch(`${old.pds}/xrpc/com.atproto.server.refreshSession`, {
      method: 'POST',
      headers: { authorization: `Bearer ${old.refreshJwt}` },
    })
    if (res.ok) {
      const b = await res.json()
      const s: Session = {
        ...old,
        accessJwt: b.accessJwt,
        refreshJwt: b.refreshJwt ?? old.refreshJwt,
        handle: b.handle ?? old.handle,
      }
      ctx.saveToken(s)
      return s
    }
  }
  ctx.token = undefined
  return login(ctx)
}

async function session(ctx: PlatformCtx): Promise<Session> {
  return (ctx.token as Session | undefined)?.accessJwt ? ctx.token : login(ctx)
}

/** Calls an XRPC method, refreshing the session once on an expired token. */
async function xrpc(
  ctx: PlatformCtx,
  method: string,
  opts: {
    query?: Record<string, string | string[]>
    body?: unknown
    raw?: Blob
    mime?: string
    /** What it is for, where the method alone does not say. */
    what?: string
  } = {},
): Promise<any> {
  let s = await session(ctx)
  for (let attempt = 0; attempt < 2; attempt++) {
    const url = new URL(`${s.pds}/xrpc/${method}`)
    for (const [k, v] of Object.entries(opts.query ?? {}))
      for (const x of [v].flat()) url.searchParams.append(k, x)
    const headers: Record<string, string> = { authorization: `Bearer ${s.accessJwt}` }
    // The account's server passes these on to Bluesky's. Not every one does it by itself.
    if (method.startsWith('app.bsky.'))
      headers['atproto-proxy'] = 'did:web:api.bsky.app#bsky_appview'
    let body: BodyInit | undefined
    if (opts.raw) {
      body = opts.raw
      headers['content-type'] = opts.mime ?? 'application/octet-stream'
    } else if (opts.body !== undefined) {
      body = JSON.stringify(opts.body)
      headers['content-type'] = 'application/json'
    }
    const res = await ctx.fetch(url, { method: body ? 'POST' : 'GET', headers, body })
    if ((res.status === 400 || res.status === 401) && attempt === 0) {
      const peek = await peekJson(res)
      if (peek?.error === 'ExpiredToken' || peek?.error === 'InvalidToken' || res.status === 401) {
        s = await refresh(ctx, s)
        continue
      }
    }
    return jsonOrThrow(
      res,
      `Bluesky ${opts.what ?? DOING[method.split('.').pop()!] ?? 'request'}`,
      limitWait(res),
    )
  }
}

const VIDEO = 'https://video.bsky.app'

/** Without its shape bsky.app shows a file in a square frame, cropped. */
const shape = (m: Pick<MediaFile, 'width' | 'height'>) =>
  m.width && m.height ? { aspectRatio: { width: m.width, height: m.height } } : {}

const uploadBlob = async (ctx: PlatformCtx, m: Pick<MediaFile, 'name' | 'mime' | 'file'>) =>
  must(
    (await xrpc(ctx, 'com.atproto.repo.uploadBlob', { raw: m.file, mime: m.mime })).blob,
    `Bluesky upload of ${m.name}`,
  )

/** The most bytes of subtitles for a video, by Bluesky's own description. */
const MAX_SUBTITLES = 20_000

/** Uploads a photo, for a post's or a reply's `images`. */
const uploadImage = async (ctx: PlatformCtx, m: PictureFile) => ({
  alt: m.alt || '',
  image: await uploadBlob(ctx, m),
  ...shape(m),
})

/**
 * Sends a video through Bluesky's video service, as its own app does: it makes the copies that play,
 * and says what is wrong before the post goes out. (Uploaded straight to the account's server, one
 * that Bluesky turns down is posted anyway, and never plays.)
 */
async function uploadVideo(ctx: PlatformCtx, m: MediaFile) {
  const s = await session(ctx)
  const call = (method: string, query: Record<string, string>, token?: string) => {
    const url = `${VIDEO}/xrpc/app.bsky.video.${method}?${new URLSearchParams(query)}`
    const headers: Record<string, string> = token ? { authorization: `Bearer ${token}` } : {}
    if (method !== 'uploadVideo') return ctx.fetch(url, { headers })
    return ctx.fetch(url, {
      method: 'POST',
      headers: { ...headers, 'content-type': m.mime },
      body: m.file,
    })
  }
  const tokenFor = async (query: Record<string, string>) =>
    (await xrpc(ctx, 'com.atproto.server.getServiceAuth', { query })).token

  const limits = await call(
    'getUploadLimits',
    {},
    await tokenFor({ aud: 'did:web:video.bsky.app', lxm: 'app.bsky.video.getUploadLimits' }),
  )
  // An email not confirmed, or the day's videos used up. Bluesky's own words say which.
  const no = await peekJson(limits)
  if (no?.canUpload === false && no.message)
    throw new ApiError(`Bluesky takes no video from this account now: ${no.message}`, 400)
  await jsonOrThrow(limits, 'Bluesky video check', limitWait(limits))

  // The service puts the finished video on the account's own server, which this token is for.
  const sent = await call(
    'uploadVideo',
    { did: s.did, name: `${m.id}.mp4` },
    await tokenFor({
      aud: `did:web:${new URL(s.pds).hostname}`,
      lxm: 'com.atproto.repo.uploadBlob',
      exp: String(Math.floor(Date.now() / 1000) + 1800),
    }),
  )
  // The answer is the job, on its own or as jobStatus. One sent before is a 409 that names its job.
  const jobOf = (b: any) => b?.jobStatus ?? b
  const jobId = jobOf(await peekJson(sent))?.jobId
  if (!jobId) {
    await jsonOrThrow(sent, 'Bluesky video upload', limitWait(sent))
    throw new Error('Bluesky video upload: the answer has no job')
  }
  for (let i = 0; i < POLLS_10_MIN; i++) {
    await pollWait(ctx, i)
    const res = await call('getJobStatus', { jobId })
    const job = jobOf(await jsonOrThrow(res, 'Bluesky video status', limitWait(res)))
    if (job.blob) return job.blob
    if (job.state === 'JOB_STATE_FAILED')
      throw new ApiError(
        `Bluesky could not process ${m.name}: ${(job.message || job.error || 'unknown error').replace(/\.$/, '')}.`,
        400,
      )
  }
  throw new Error(`Bluesky is still processing ${m.name}. Try again later.`)
}

// What each call does, in words, for its errors ("Bluesky post failed (400): ...").
const DOING: Record<string, string> = {
  createRecord: 'post',
  applyWrites: 'post',
  uploadBlob: 'upload',
  getServiceAuth: 'video upload',
  getRecord: 'post lookup',
  deleteRecord: 'delete',
  putRecord: 'change',
  getPosts: 'numbers',
  listNotifications: 'replies check',
  getProfile: 'profile check',
  resolveHandle: 'mention lookup',
  getEmbedExternalView: 'article lookup',
}

/** Deleting a record that is gone already works too. */
async function deleteRecord(ctx: PlatformCtx, uri: string) {
  const [, , repo, collection, rkey] = uri.split('/')
  await xrpc(ctx, 'com.atproto.repo.deleteRecord', { body: { repo, collection, rkey } })
}

type Facet = { index: { byteStart: number; byteEnd: number }; features: any[] }

const BEFORE = new RegExp(`[\\s(${TURNS}]`)
const NAME = new RegExp(`(^|${BEFORE.source})@([a-zA-Z0-9.-]+\\.[a-zA-Z]{2,})`, 'g')
const TAG = new RegExp(`(^|[\\s${TURNS}])[#＃](?!\\uFE0F)(${BSKY_TAG}+)`, 'gu')

/**
 * Post text and its rich-text facets (byte offsets in UTF-8): long links shown short, as bsky.app
 * does, with the full address kept in the link facet; then links typed without https://, #tags
 * and @mentions.
 */
async function richText(
  ctx: PlatformCtx,
  raw: string,
): Promise<{ text: string; facets?: Facet[] }> {
  const facets: Facet[] = []
  let text = '',
    last = 0
  const bytes = (s: string) => enc.encode(s).length
  for (const m of raw.matchAll(LINK_RE)) {
    text += raw.slice(last, m.index)
    const shown = shortLink(m[0]),
      start = bytes(text)
    text += shown
    facets.push({
      index: { byteStart: start, byteEnd: start + bytes(shown) },
      features: [
        {
          $type: 'app.bsky.richtext.facet#link',
          uri: m[0].replace(/^https?/i, (x) => x.toLowerCase()),
        },
      ],
    })
    last = m.index + m[0].length
  }
  text += raw.slice(last)
  const byteAt = (i: number) => bytes(text.slice(0, i))
  const add = (start: number, end: number, feature: any) =>
    facets.push({ index: { byteStart: byteAt(start), byteEnd: byteAt(end) }, features: [feature] })
  // A link typed without https://, linked as bsky.app does: after a space or "(", outside the links above.
  const linked = facets.map((f) => f.index)
  for (const m of text.matchAll(BARE_LINK)) {
    const [start, end] = [byteAt(m.index), byteAt(m.index + m[0].length)]
    if (m.index && !BEFORE.test(text[m.index - 1])) continue
    if (linked.some((l) => start < l.byteEnd && end > l.byteStart)) continue
    add(m.index, m.index + m[0].length, {
      $type: 'app.bsky.richtext.facet#link',
      uri: `https://${m[0]}`,
    })
  }
  // As bsky.app: trailing punctuation is not part of a tag, a tag has something besides digits and
  // punctuation ("#1" is not one), and it is at most 64 long.
  for (const m of text.matchAll(TAG)) {
    const tag = m[2].replace(/\p{P}+$/u, '')
    if (!/[^\d\p{P}]/u.test(tag) || graphemes(tag) > 64) continue
    const start = m.index + m[1].length
    add(start, start + 1 + tag.length, { $type: 'app.bsky.richtext.facet#tag', tag })
  }
  // A stock's $AAPL is a tag there too.
  for (const m of text.matchAll(CASHTAG))
    add(m.index, m.index + m[0].length, {
      $type: 'app.bsky.richtext.facet#tag',
      tag: m[0].toUpperCase(),
    })
  // A mention may follow a space or an opening bracket, as on bsky.app.
  for (const m of text.matchAll(NAME)) {
    try {
      const r = await xrpc(ctx, 'com.atproto.identity.resolveHandle', { query: { handle: m[2] } })
      const start = m.index + m[1].length
      add(start, start + 1 + m[2].length, {
        $type: 'app.bsky.richtext.facet#mention',
        did: r.did,
      })
    } catch (e) {
      // A handle that is no one's stays text; a blip (5xx, a rate limit) tries the post again later.
      if (!(e instanceof ApiError && e.status === 400)) throw e
    }
  }
  return {
    text,
    ...(facets.length
      ? { facets: facets.toSorted((a, b) => a.index.byteStart - b.index.byteStart) }
      : {}),
  }
}

const POST = 'app.bsky.feed.post'
const GATE = 'app.bsky.feed.threadgate'
const QUOTE_GATE = 'app.bsky.feed.postgate'
const RULES: Record<ReplyFrom, object[]> = {
  following: [{ $type: `${GATE}#followingRule` }],
  followers: [{ $type: `${GATE}#followerRule` }],
  mentioned: [{ $type: `${GATE}#mentionRule` }],
  nobody: [],
}

/**
 * Who can reply to the account's posts and quote them, as chosen in Bluesky's settings. Its own app
 * puts that on each post it makes: the server does not.
 */
async function usual(ctx: PlatformCtx): Promise<{ allow?: object[]; quotes?: object[] }> {
  const [own] = await chosen(ctx, 'postInteractionSettingsPref')
  return { allow: own?.threadgateAllowRules, quotes: own?.postgateEmbeddingRules }
}

/** What the account chose in Bluesky's settings, of these kinds. */
async function chosen(ctx: PlatformCtx, ...kinds: string[]): Promise<any[]> {
  const { preferences = [] } = await xrpc(ctx, 'app.bsky.actor.getPreferences').catch((e) => {
    // A server without it: nothing was chosen.
    if (e instanceof ApiError && [400, 404, 501].includes(e.status)) return {}
    throw e
  })
  return preferences.filter((x: any) => kinds.includes(x.$type?.split('#')[1]))
}

/** Bluesky's own moderation, and what of it Bluesky hides unless the person says otherwise. */
const MODERATION = 'did:plc:ar7c4by46qjdydhdevvrndac'
const HIDES = [
  'spam',
  'scam',
  'impersonation',
  'security',
  'threat',
  'unsafe-link',
  'illicit',
  'rude',
  'extremist',
  'engagement-farming',
  'inauthentic',
]

/**
 * Says which replies the person asked Bluesky to keep from them: with a word they muted, or marked
 * as spam and the like. Bluesky sends them all: only its own app leaves them out.
 */
async function unwanted(ctx: PlatformCtx): Promise<(n: any) => boolean> {
  const prefs = await chosen(ctx, 'mutedWordsPref', 'contentLabelPref')
  const words = prefs
    .flatMap((x) => x.items ?? [])
    .filter((w) => w.value && !(Date.parse(w.expiresAt) < Date.now()))
    .map((w) => {
      const word = RegExp.escape(w.value)
      // Whole words, but in scripts written without spaces.
      const loose =
        /[\s\p{P}\p{Script=Han}\p{Script=Kana}\p{Script=Hira}\p{Script=Hang}\p{Script=Thai}]/u
      const whole = loose.test(w.value) ? word : `(?<![\\p{L}\\p{N}])${word}(?![\\p{L}\\p{N}])`
      return {
        in: new RegExp(w.targets?.includes('content') ? whole : `#${whole}`, 'iu'),
        spares: w.actorTarget === 'exclude-following',
      }
    })
  const hides = new Set(HIDES)
  for (const x of prefs)
    if (x.label && (x.labelerDid ?? MODERATION) === MODERATION)
      hides[x.visibility === 'hide' ? 'add' : 'delete'](x.label)
  return ({ author, labels = [], record }) => {
    const known = !!author?.viewer?.following
    const marks = [...labels, ...(author?.labels ?? [])]
    return (
      words.some((w) => !(w.spares && known) && w.in.test(fullText(record))) ||
      (!known && marks.some((l) => l.src === MODERATION && !l.neg && hides.has(l.val)))
    )
  }
}
/** Someone's post as the Inbox keeps it: a notification and a post found by a word look the same. */
const theirs = (n: any, at: Date, unwanted: boolean): Omit<TheirReply, 'threadKey'> => ({
  remoteId: n.uri,
  authorName: n.author?.displayName || n.author?.handle,
  authorHandle: '@' + n.author?.handle,
  text: fullText(n.record),
  createdAt: at,
  replyRef: JSON.stringify({
    uri: n.uri,
    cid: n.cid,
    root: n.record?.reply?.root ?? { uri: n.uri, cid: n.cid },
  }),
  url: n.author && postUrl(n.author.did, n.uri),
  files: filesOf(n),
  unwanted,
})
/** Notifications that start or continue a conversation with you. */
const REASONS = ['reply', 'mention', 'quote']

const newPost = async (ctx: PlatformCtx, text: string): Promise<any> => {
  const lang = languageOf(text)
  return {
    $type: POST,
    ...(await richText(ctx, text)),
    ...(lang && { langs: [lang] }),
    createdAt: new Date().toISOString(),
  }
}

const S32 = '234567abcdefghijklmnopqrstuvwxyz'

/**
 * A reply's text with each link that bsky.app shows cut short ("example.com/docs/getti...") put back
 * whole from its facet. Link text that is not the address itself stays, with the address after it
 * where `all` is asked for.
 */
function fullText(r: { text?: string; facets?: any[] } | undefined, all = false): string {
  const enc = new TextEncoder()
  let b = enc.encode(r?.text ?? '')
  const links = (r?.facets ?? [])
    .flatMap((f) => {
      const uri = f?.features?.find((x: any) => x?.$type === 'app.bsky.richtext.facet#link')?.uri
      const { byteStart: s, byteEnd: e } = f?.index ?? {}
      return typeof uri === 'string' && Number.isInteger(s) && Number.isInteger(e)
        ? [{ s, e, uri }]
        : []
    })
    .toSorted((x, y) => y.s - x.s)
  for (const { s, e, uri } of links) {
    if (s < 0 || e > b.length || s >= e) continue
    const shown = new TextDecoder().decode(b.subarray(s, e)).replace(/(\.\.\.|…)$/, '')
    const own = uri.replace(/^https?:\/\//, '').startsWith(shown) || uri.startsWith(shown)
    if (own) b = new Uint8Array([...b.subarray(0, s), ...enc.encode(uri), ...b.subarray(e)])
    else if (all)
      b = new Uint8Array([...b.subarray(0, e), ...enc.encode(` (${uri})`), ...b.subarray(e)])
  }
  return new TextDecoder().decode(b)
}

/** The address of the post a post quotes. */
function quotedIn(embed: any): string | undefined {
  const uri: unknown = embed?.record?.record?.uri ?? embed?.record?.uri
  const [, did] = /^at:\/\/([^/]+)\/app\.bsky\.feed\.post\//.exec(String(uri)) ?? []
  return did && postUrl(did, String(uri))
}

/**
 * A record key (TID) that is the same on every try. Keys look like `<ms>|<seed>|<i>|<words>`: the
 * time and the part give a normal-looking TID, never the same for two parts of a thread. The rest
 * picks the clock bits (1024) and moves the time back by up to an hour, in steps no two parts
 * share: with the clock bits alone, 1 edited part in 1024 got the key of the one sent before, and
 * seemed to be out already.
 */
function rkeyFor(key: string): string {
  const [ms, seed, i, words] = key.split('|')
  const h = BigInt('0x' + sha256(`${seed}-${i}-${words}`).slice(0, 12))
  const back = ((h >> 10n) % 36_000_000n) * 100n
  let v = ((BigInt(ms) * 1000n - back + BigInt(i)) << 10n) | (h % 1024n)
  let out = ''
  for (let k = 0; k < 13; k++) {
    out = S32[Number(v & 31n)] + out
    v >>= 5n
  }
  return out
}

/** A link preview (title, description, picture) for the first link in the text, typed with https:// or not, as bsky.app makes one. Never stops a post. */
async function linkCard(ctx: PlatformCtx, text: string): Promise<any> {
  const url = firstLink(text, true)
  if (!url) return null
  try {
    const got = await loadCard(ctx.fetchPublic, url)
    if (!got) return null
    const { card, pic } = got
    const thumb = pic
      ? await xrpc(ctx, 'com.atproto.repo.uploadBlob', {
          raw: pic,
          mime: pic.type,
        }).then(
          (r: any) => r.blob,
          (e) => ctx.log('link card picture', errMsg(e)),
        )
      : undefined
    // An article on a blog that Bluesky knows gets a fuller card: the blog's name, how long it takes
    // to read, a way to subscribe. Bluesky checks that the page and the records name each other.
    const associatedRefs = card.records?.length
      ? await xrpc(ctx, 'app.bsky.embed.getEmbedExternalView', {
          query: { url, uris: [...new Set(card.records)].slice(0, 4) },
        }).then(
          (r) => r.associatedRefs,
          (e) => ctx.log('link card article', errMsg(e)),
        )
      : undefined
    return {
      $type: 'app.bsky.embed.external',
      external: {
        uri: url,
        title: card.title,
        description: card.description,
        thumb,
        associatedRefs,
      },
    }
  } catch (e) {
    ctx.log('link card', errMsg(e))
    return null
  }
}

/** The post on Bluesky that the first link in the text leads to: it shows as a quote, as in bsky.app. Never stops a post. */
async function quoteOf(ctx: PlatformCtx, text: string, me: string): Promise<any> {
  const [, who, rkey] = firstLink(text, true)?.match(BSKY_POST) ?? []
  if (!who) return null
  try {
    const did = who.startsWith('did:')
      ? who
      : (await xrpc(ctx, 'com.atproto.identity.resolveHandle', { query: { handle: who } })).did
    const at = `at://${did}/${POST}/${rkey}`
    // The account's own is read where it is kept: Bluesky may not list a new one yet.
    const post =
      did === me
        ? await getRecord(ctx, at)
        : (await xrpc(ctx, 'app.bsky.feed.getPosts', { query: { uris: [at] } })).posts[0]
    // Its author may let nobody quote it.
    if (!post || post.viewer?.embeddingDisabled) return null
    return { $type: 'app.bsky.embed.record', record: { uri: post.uri, cid: post.cid } }
  } catch (e) {
    ctx.log('quoted post', errMsg(e))
    return null
  }
}

async function getRecord(
  ctx: PlatformCtx,
  uri: string,
): Promise<{ uri: string; cid: string; value: any }> {
  const [, , repo, collection, rkey] = uri.split('/')
  return xrpc(ctx, 'com.atproto.repo.getRecord', { query: { repo, collection, rkey } })
}

const isGone = (e: unknown) =>
  e instanceof ApiError && /RecordNotFound|Could not locate record/i.test(e.message)

/** How long after a post goes out Bluesky takes a change of its words. */
const EDIT_MINUTES = 5

/** What a post links to: Bluesky refuses a change of any of it. */
const linksIn = (r: { facets?: Facet[] }) => r.facets?.map((f) => f.features) ?? []

const postUrl = (handle: string, uri: string) =>
  `https://bsky.app/profile/${handle}/post/${uri.split('/').pop()}`

/** The labels Bluesky's own app gives photos and videos. */
const LABEL_FOR = {
  suggestive: 'sexual',
  nudity: 'nudity',
  adult: 'porn',
  graphic: 'graphic-media',
}
/** What its author or Bluesky marked as not for everyone. */
const HIDDEN = ['porn', 'sexual', 'nudity', 'graphic-media', '!warn', '!hide']

const labelsOf = (n: any): string[] =>
  [...(n.labels ?? []), ...(n.record?.labels?.values ?? [])].map((l) => l.val)
const marked = (n: any) => labelsOf(n).some((l) => HIDDEN.includes(l))

/** The photos and videos in a reply, from its notification. */
function filesOf(n: any): ReplyFile[] {
  const e = n.record?.embed?.media ?? n.record?.embed
  const hide = marked(n)
  const file = (kind: ReplyFile['kind'], blob: any, alt?: string): ReplyFile => {
    const at = `${n.author?.did}/${blob?.ref?.$link}`
    const picture =
      kind === 'video'
        ? `https://video.bsky.app/watch/${at}/thumbnail.jpg`
        : `https://cdn.bsky.app/img/feed_thumbnail/plain/${at}@jpeg`
    return { kind, picture: hide || !blob?.ref?.$link ? undefined : picture, alt: alt || undefined }
  }
  if (e?.video) return [file('video', e.video, e.alt)]
  // Bluesky's own GIFs are links to where they are kept.
  const link = e?.external
  if (link && /^https:\/\/(media\.tenor|static\.klipy)\.com\//.test(link.uri))
    return [file('gif', link.thumb, link.description?.replace(/^alt: /i, ''))]
  return (e?.images ?? e?.items ?? []).map((m: any) => file('photo', m.image, m.alt))
}

const PASSWORDS = {
  href: 'https://bsky.app/settings/app-passwords',
  label: 'Open Bluesky app passwords',
}

/** Posts a thread. `article`: what its first post shows, in place of its files and links. */
async function send(
  ctx: PlatformCtx,
  parts: PublishPart[],
  progress: Progress,
  article?: { text: string; embed: object },
) {
  const s = await session(ctx)
  const refs: { uri: string; cid: string }[] = []
  // Parts that went out on an earlier try. A reply needs the cid of the first part (the root)
  // and of the last one out (its parent): only those two must still be there.
  const last = progress.done.length - 1
  for (const [i, uri] of progress.done.entries()) {
    if (i !== 0 && i !== last) {
      refs.push({ uri, cid: '' })
      continue
    }
    const r = await getRecord(ctx, uri).catch((e) => {
      if (isGone(e))
        throw new PartGoneError(
          `${i ? `Part ${i + 1}` : 'The post'} was deleted on Bluesky, so the rest has nothing to reply to. Take Bluesky off this post, or delete the post.`,
        )
      throw e
    })
    refs.push({ uri, cid: r.cid })
  }
  // Not when all of it is out already: its last answer was lost.
  const own = refs.length < parts.length ? await usual(ctx) : {}
  for (const [i, part] of parts.entries()) {
    if (refs[i]) continue
    const shown = i ? undefined : article
    const record = await newPost(ctx, shown?.text ?? part.text)
    let note: string | undefined
    const media = pickMedia(part.media, bluesky.media)
    if (shown) record.embed = shown.embed
    else if (media[0]?.kind === 'video') {
      const v = media[0]
      record.embed = {
        $type: 'app.bsky.embed.video',
        video: await uploadVideo(ctx, v),
        alt: v.alt,
        ...shape(v),
      }
      if (v.subtitles) {
        const { lang, srt } = v.subtitles
        const file = new Blob([asVtt(srt)])
        if (file.size > MAX_SUBTITLES)
          note = `${NO_SUBTITLES} They have ${Math.ceil(file.size / 1000)} KB, and Bluesky takes ${MAX_SUBTITLES / 1000} KB.`
        else {
          const name = 'subtitles.vtt'
          record.embed.captions = [
            { lang, file: await uploadBlob(ctx, { name, mime: 'text/vtt', file }) },
          ]
        }
      }
    } else if (media.length) {
      const images = await uploadEach(media, (m) => uploadImage(ctx, m))
      // Up to 4 as before galleries came (June 2026), so older apps show them too. A gallery wants
      // each photo's shape.
      record.embed =
        images.length <= 4
          ? { $type: 'app.bsky.embed.images', images }
          : {
              $type: 'app.bsky.embed.gallery',
              items: images.map((m) => ({
                $type: 'app.bsky.embed.gallery#image',
                aspectRatio: { width: 1, height: 1 },
                ...m,
              })),
            }
    }
    const quote = shown ? null : await quoteOf(ctx, part.text, s.did)
    if (quote)
      record.embed = record.embed
        ? { $type: 'app.bsky.embed.recordWithMedia', record: quote, media: record.embed }
        : quote
    else if (!shown && !media.length && !part.noCard) {
      const card = await linkCard(ctx, part.text)
      if (card) record.embed = card
    }
    if (part.sensitive && media.length)
      record.labels = {
        $type: 'com.atproto.label.defs#selfLabels',
        values: [{ val: LABEL_FOR[part.sensitive] }],
      }
    if (i > 0) record.reply = { root: refs[0], parent: refs[i - 1] }
    progress.sending(i)
    // A fixed record key makes the create safe to repeat: Bluesky refuses a second one (a 500
    // from the server, or a gateway error when the first went through), and the post that is
    // already there counts.
    const rkey = rkeyFor(progress.key(i))
    const create = async () => {
      const post = `at://${s.did}/${POST}/${rkey}`
      // The start of a thread decides for all of it.
      const allow = part.replyFrom ? RULES[part.replyFrom] : i ? undefined : own.allow
      // Each is a record of its own, made in the same step: the post is never out without.
      const { createdAt } = record
      const gates: Record<string, object> = {
        ...(allow && { [GATE]: { $type: GATE, post, allow, createdAt } }),
        ...(own.quotes?.length && {
          [QUOTE_GATE]: { $type: QUOTE_GATE, post, embeddingRules: own.quotes, createdAt },
        }),
      }
      if (!Object.keys(gates).length)
        return xrpc(ctx, 'com.atproto.repo.createRecord', {
          body: { repo: s.did, collection: POST, rkey, record },
        })
      const { results } = await xrpc(ctx, 'com.atproto.repo.applyWrites', {
        body: {
          repo: s.did,
          writes: Object.entries({ [POST]: record, ...gates }).map(([collection, value]) => ({
            $type: 'com.atproto.repo.applyWrites#create',
            collection,
            rkey,
            value,
          })),
        },
      })
      // The server may leave out what it made.
      return results?.[0] ?? getRecord(ctx, post)
    }
    const r = await create().catch(async (e) => {
      if (!(e instanceof ApiError && (e.status === 400 || e.status >= 500))) throw e
      return getRecord(ctx, `at://${s.did}/${POST}/${rkey}`).catch(() => Promise.reject(e))
    })
    refs[i] = { uri: r.uri, cid: r.cid }
    progress.created(i, r.uri, note)
  }
  const uris = refs.map((r) => r.uri)
  return { id: uris[0], url: postUrl(s.handle, uris[0]) }
}

export const bluesky: Platform = {
  id: 'bluesky',
  name: 'Bluesky',
  short: 'bs',
  replyFrom: REPLY_FROM,
  sensitive: true,
  limit: 300,
  maxBytes: 3000,
  subtitles: 'any',
  about: 'Post to Bluesky with an app password.',
  hint: 'No developer app needed. Create an app password in your Bluesky settings.',
  fields: [
    { key: 'handle', label: 'Handle', placeholder: 'you.bsky.social', secret: false },
    { key: 'appPassword', label: 'App password', placeholder: 'xxxx-xxxx-xxxx-xxxx', secret: true },
    {
      key: 'pds',
      label: 'Server (only if not on bsky.social)',
      placeholder: 'https://bsky.social',
      secret: false,
      optional: true,
    },
  ],
  guest: {
    they: 'In Bluesky, open Settings, then Privacy and security, then App passwords, and add one named Wingpost. It can post as you, but cannot change your password or delete your account.',
    link: PASSWORDS,
    // Bluesky takes the main one too.
    wrong: ({ appPassword }) =>
      /^[a-z0-9]{4}(-[a-z0-9]{4}){3}$/i.test(appPassword)
        ? undefined
        : 'This is not an app password: Bluesky makes them like xxxx-xxxx-xxxx-xxxx. Never paste your own password here.',
  },
  guide: () => [
    {
      title: 'Create an app password',
      text: 'Bluesky needs no developer app. In Bluesky, open Settings, then Privacy and security, then App passwords, then Add app password. Name it:',
      copy: { label: 'Name', value: 'Wingpost' },
      link: PASSWORDS,
      perms: true,
    },
    {
      title: 'Copy it once',
      text: 'Bluesky shows it only once. Paste it with your handle under Paste your keys. It can post as you but cannot change your password or delete your account.',
    },
  ],
  permissions: [
    {
      id: 'app-password',
      label: 'An app password',
      why: 'Signs in without your main password. You can revoke it any time.',
      need: 'required',
    },
    {
      id: 'dm',
      label: 'Allow access to your direct messages',
      why: 'Wingpost never reads or sends DMs. Leave it unticked.',
      need: 'no',
    },
  ],
  oauth: false,
  threads: 'replies',
  firstComment: true,
  noCard: true,
  // bsky.app plays only MP4: up to 300 MB and 10 minutes; photos up to 2 MB (the lexicons). A GIF
  // would show as a still photo, so it is refused (save it as an MP4).
  media: {
    maxImages: 10,
    imageTypes: ['image/jpeg', 'image/png', 'image/webp'],
    videoTypes: ['video/mp4'],
    maxImageBytes: 2_000_000,
    keepsExif: true,
    maxVideoBytes: 300_000_000,
    maxVideoSeconds: 600,
  },
  impressions: false,

  async test(ctx) {
    ctx.token = undefined
    const s = await login(ctx)
    const p = await xrpc(ctx, 'app.bsky.actor.getProfile', { query: { actor: s.did } }).catch(
      () => null,
    )
    // One of the account itself: those on its picture and name leave its posts alone.
    const label = p?.labels?.find((l: any) => l.uri === s.did && l.src !== s.did && !l.neg)
    return {
      id: s.did,
      partial: !p,
      held: label
        ? `Bluesky’s moderators put the label “${label.val.replace('!', '')}” on this account. To read why, or to appeal, open your profile in the Bluesky app.`
        : p
          ? null
          : undefined,
      name: p?.displayName || s.handle,
      handle: '@' + s.handle,
      picture: p?.avatar,
      media: s.unconfirmed
        ? {
            noVideo:
              'takes no video until you confirm your email there (in Bluesky, Settings › Account). Then press Test connection in Settings › Channels.',
          }
        : undefined,
    }
  },

  publish: (ctx, parts, progress) => send(ctx, parts, progress),

  remove: (ctx, { id }) => deleteRecord(ctx, id),

  editLimit: {
    minutes: EDIT_MINUTES,
    rules: `Bluesky takes one change, in the first ${EDIT_MINUTES} minutes. Links, @mentions and #tags must stay as they are.`,
  },

  // Bluesky's server takes any new record, but its app goes on showing the old one, without a word,
  // when a change breaks these rules: they are checked here first.
  async edit(ctx, { ids: [uri], text }) {
    const [{ cid, value }, { posts }] = await Promise.all([
      getRecord(ctx, uri).catch((e) => {
        throw isGone(e) ? new ApiError('The post was deleted', 404) : e
      }),
      xrpc(ctx, 'app.bsky.feed.getPosts', { query: { uris: [uri] } }),
    ])
    const words = await newPost(ctx, text)
    const sameLinks = Bun.deepEquals(linksIn(value), linksIn(words))
    // An earlier try went through, though its answer was lost.
    if (sameLinks && value.text === words.text) return
    if (posts[0]?.editedAt)
      throw new ApiError('Bluesky takes only one change of a post, and it had one.', 400)
    if (Date.now() - Date.parse(posts[0]?.indexedAt ?? value.createdAt) > EDIT_MINUTES * 60_000)
      throw new ApiError(
        `Bluesky takes a change only in the first ${EDIT_MINUTES} minutes after a post goes out.`,
        400,
      )
    if (!sameLinks)
      throw new ApiError(
        'Bluesky does not let links, @mentions and #tags change once a post is out.',
        400,
      )
    const [, , repo, collection, rkey] = uri.split('/')
    const { createdAt } = value
    const record = { ...value, langs: undefined, facets: undefined, ...words, createdAt }
    await xrpc(ctx, 'com.atproto.repo.putRecord', {
      body: { repo, collection, rkey, record, swapRecord: cid },
    })
  },

  async find(ctx, { key }) {
    const s = await session(ctx)
    const uri = `at://${s.did}/${POST}/${rkeyFor(key)}`
    try {
      return (await getRecord(ctx, uri)).uri
    } catch (e) {
      if (e instanceof ApiError && (e.status === 400 || e.status === 404)) return null
      throw e
    }
  },

  async fetchReplies(ctx, since) {
    const s = await session(ctx)
    const out: RemoteReply[] = []
    let keptAway: ((n: any) => boolean) | undefined
    // Newest first, in pages: keep going until a page reaches back past `since`.
    let cursor: string | undefined
    for (let page = 0; page < REPLY_PAGES; page++) {
      const r = await xrpc(ctx, 'app.bsky.notification.listNotifications', {
        query: {
          limit: '100',
          reasons: REASONS,
          ...(cursor ? { cursor } : {}),
        },
      })
      let older = false
      for (const n of r.notifications ?? []) {
        const at = new Date(n.indexedAt ?? n.record?.createdAt)
        if (at < since) {
          older = true
          continue
        }
        if (!REASONS.includes(n.reason)) continue
        const rootUri = n.record?.reply?.root?.uri ?? n.uri
        const parentUri = n.record?.reply?.parent?.uri
        // A quote names the post it quotes in its embed (with media, one level down).
        const embed = n.record?.embed?.record
        const quoted = embed?.uri ?? embed?.record?.uri
        keptAway ??= await unwanted(ctx)
        out.push({
          ...theirs(n, at, keptAway(n)),
          threadKey: `bluesky:${n.author?.did}:${rootUri}`,
          postRemoteId: rootUri?.includes(s.did) ? rootUri : (parentUri ?? quoted),
        })
      }
      // The same cursor again would read the same page over and over.
      if (older || !r.cursor || r.cursor === cursor || !r.notifications?.length) break
      cursor = r.cursor
    }
    // Your own answers are in no notification.
    const own = await xrpc(ctx, 'app.bsky.feed.getAuthorFeed', {
      query: { actor: s.did, filter: 'posts_with_replies', limit: '50' },
    }).catch((e) => ctx.log('own replies', errMsg(e)))
    for (const { post, reason } of own?.feed ?? []) {
      const about = post.record.reply?.parent.uri
      const at = new Date(post.indexedAt)
      if (about && !reason && at >= since)
        out.push({
          mine: true,
          remoteId: post.uri,
          postRemoteId: about,
          text: fullText(post.record),
          createdAt: at,
          url: postUrl(s.did, post.uri),
          files: filesOf(post),
        })
    }
    return out
  },

  async watch(ctx, word, since) {
    const q = `"${word.replaceAll('"', ' ')}"`
    const { posts } = await xrpc(ctx, 'app.bsky.feed.searchPosts', {
      query: { q, sort: 'latest', since: since.toISOString(), limit: '40' },
    })
    const keptAway = await unwanted(ctx)
    return posts.map((p: any) => ({
      ...theirs(p, new Date(p.indexedAt), keptAway(p)),
      threadKey: `bluesky:${p.author.did}:${p.record.reply?.root.uri ?? p.uri}`,
    }))
  },

  replyPhoto: async (ctx, m) => ({
    $type: 'app.bsky.embed.images',
    images: [await uploadImage(ctx, m)],
  }),
  async reply(ctx, replyRef, text, photo) {
    const s = await session(ctx)
    const ref = JSON.parse(replyRef)
    const record = await newPost(ctx, text)
    if (photo) record.embed = photo
    record.reply = { root: ref.root, parent: { uri: ref.uri, cid: ref.cid } }
    const r = await xrpc(ctx, 'com.atproto.repo.createRecord', {
      body: { repo: s.did, collection: POST, record },
    })
    return { id: r.uri }
  },

  async repost(ctx, id) {
    const { uri, cid } = await getRecord(ctx, id)
    const [, , repo, , rkey] = uri.split('/')
    // Under the key of the post itself: asked twice, it is still one repost.
    await xrpc(ctx, 'com.atproto.repo.putRecord', {
      body: {
        repo,
        collection: 'app.bsky.feed.repost',
        rkey,
        record: {
          $type: 'app.bsky.feed.repost',
          subject: { uri, cid },
          createdAt: new Date().toISOString(),
        },
      },
    })
  },

  async pin(ctx, id) {
    const { uri, cid } = await getRecord(ctx, id)
    const { did } = await session(ctx)
    const profile = { repo: did, collection: 'app.bsky.actor.profile', rkey: 'self' }
    const now = await getRecord(ctx, `at://${did}/${profile.collection}/self`).catch((e) => {
      if (!isGone(e)) throw e // it never had a name or a picture
    })
    await xrpc(ctx, 'com.atproto.repo.putRecord', {
      body: {
        ...profile,
        record: { $type: profile.collection, ...now?.value, pinnedPost: { uri, cid } },
        swapRecord: now?.cid ?? null,
      },
    }).catch((e) => {
      // Changed on Bluesky meanwhile: read again on the next try.
      if (e instanceof ApiError && /InvalidSwap|Record was at/.test(e.message)) e.retryable = true
      throw e
    })
  },

  async like(ctx, { ref, liked }, on) {
    if (!on) return deleteRecord(ctx, liked!)
    const s = await session(ctx)
    const { uri, cid } = JSON.parse(ref)
    const r = await xrpc(ctx, 'com.atproto.repo.createRecord', {
      body: {
        repo: s.did,
        collection: 'app.bsky.feed.like',
        record: {
          $type: 'app.bsky.feed.like',
          subject: { uri, cid },
          createdAt: new Date().toISOString(),
        },
      },
    })
    return r.uri
  },

  // The post's own list of who may reply also names the replies nobody else sees.
  async hide(ctx, { id, ref }, on) {
    const s = await session(ctx)
    const root: string = JSON.parse(ref).root.uri
    if (!root.startsWith(`at://${s.did}/`) || root === id)
      throw new UserError('Bluesky hides only replies to your own posts.')
    const rkey = root.split('/').at(-1)!
    const was = await getRecord(ctx, `at://${s.did}/${GATE}/${rkey}`).catch((e) => {
      if (isGone(e)) return null
      throw e
    })
    const others = (was?.value.hiddenReplies ?? []).filter((uri: string) => uri !== id)
    if (on && others.length >= 300)
      throw new UserError('Bluesky hides at most 300 replies to a post.')
    await xrpc(ctx, 'com.atproto.repo.putRecord', {
      body: {
        repo: s.did,
        collection: GATE,
        rkey,
        record: {
          $type: GATE,
          post: root,
          createdAt: new Date().toISOString(),
          ...was?.value,
          hiddenReplies: on ? [...others, id] : others,
        },
        // Changed meanwhile in the Bluesky app: that change is not undone.
        swapRecord: was?.cid ?? null,
      },
    })
  },

  async people(ctx, words) {
    const query = { q: words, limit: '5' }
    const { actors } = await xrpc(ctx, 'app.bsky.actor.searchActorsTypeahead', { query })
    return actors.map((a: { handle: string; displayName?: string }) => ({
      handle: a.handle,
      name: a.displayName ?? '',
    }))
  },

  async posts(ctx) {
    const { did } = await session(ctx)
    const out: OnAccount[] = []
    let cursor: string | undefined
    // What the account reposted takes up places in a page too.
    for (let page = 0; page < 5 && out.length < 100; page++) {
      const query = {
        actor: did,
        // Answers to others are left out.
        filter: 'posts_and_author_threads',
        limit: '100',
        ...(cursor && { cursor }),
      }
      const r = await xrpc(ctx, 'app.bsky.feed.getAuthorFeed', { query })
      for (const { post, reason } of r.feed) {
        if (reason) continue
        const { record } = post
        const files = record.embed?.media ?? record.embed
        const n = (files?.images ?? files?.items)?.length
        const kind = SENSITIVE.find((k) => labelsOf(post).includes(LABEL_FOR[k]))
        const sensitive = n || files?.video ? kind : undefined
        out.push({
          id: post.uri,
          url: postUrl(post.author.handle, post.uri),
          // One brought over from elsewhere says when it was written.
          at: new Date(Math.min(Date.parse(record.createdAt), Date.parse(post.indexedAt))),
          text: fullText(record, true),
          after: record.reply?.parent.uri,
          link: files?.external?.uri ?? quotedIn(record.embed),
          sensitive,
          warning: marked(post) && !sensitive ? 'Sensitive' : undefined,
          files: n ? (n > 1 ? 'photos' : 'photo') : files?.video ? 'video' : undefined,
        })
      }
      cursor = r.cursor
      if (!cursor) break
    }
    return out
  },

  async filesOn(ctx, id) {
    const { did, pds } = await session(ctx)
    const r = await xrpc(ctx, 'app.bsky.feed.getPosts', { query: { uris: [id] } })
    const embed = r.posts[0]?.record.embed
    const e = embed?.media ?? embed
    const files: any[] = e?.video ? [{ image: e.video, alt: e.alt }] : (e?.images ?? e?.items ?? [])
    // As they were uploaded: Bluesky shows smaller copies.
    const at = `${pds}/xrpc/com.atproto.sync.getBlob?did=${encodeURIComponent(did)}&cid=`
    return files.map((m) => ({ url: at + m.image.ref.$link, alt: m.alt }))
  },

  async followers(ctx) {
    const { did } = await session(ctx)
    return (await xrpc(ctx, 'app.bsky.actor.getProfile', { query: { actor: did } })).followersCount
  },

  async compare(ctx, handle) {
    const query = { actor: handle }
    const a = await xrpc(ctx, 'app.bsky.actor.getProfile', { query }).catch((e) => {
      // "Profile not found", "Error: actor must be a valid did or a handle"
      if (e instanceof ApiError && e.status === 400) throw new ApiError('No such account', 404)
      throw e
    })
    const { feed, cursor } = await xrpc(ctx, 'app.bsky.feed.getAuthorFeed', {
      query: { actor: must(a?.did, 'Bluesky profile'), filter: 'posts_no_replies', limit: '40' },
    })
    const last = feed.at(-1)
    return {
      id: a.did,
      name: a.displayName || a.handle,
      handle: a.handle,
      url: `https://bsky.app/profile/${a.handle}`,
      followers: a.followersCount,
      back: cursor && last ? new Date((last.reason ?? last.post).indexedAt) : undefined,
      posts: feed
        .filter((x: any) => !x.reason)
        .map(({ post: p }: any) => ({
          at: new Date(p.indexedAt),
          url: postUrl(a.handle, p.uri),
          text: fullText(p.record),
          engagements: [p.likeCount, p.repostCount, p.quoteCount, p.replyCount].reduce(
            (n, x) => n + (x ?? 0),
            0,
          ),
        })),
    }
  },

  // Its moderators look at every photo, and hide what they take for nudity or spam from many people.
  async takenBack(ctx, id) {
    const r = await xrpc(ctx, 'app.bsky.feed.getPosts', { query: { uris: [id] } })
    const labels: any[] = (r.posts[0]?.labels ?? []).filter((l: any) => l.uri === id && !l.neg)
    const own = (l: any) => id.startsWith(`at://${l.src}/`)
    // One you marked yourself is as you want it.
    if (!labels.length || labels.some(own)) return null
    return `Its moderators put the label “${labels[0].val.replace('!', '')}” on the post, so many people do not see it. If that is wrong, open the post in the Bluesky app and appeal.`
  },

  async metrics(ctx, ids) {
    const out: Record<string, Metrics> = {}
    for (let i = 0; i < ids.length; i += 25) {
      const r = await xrpc(ctx, 'app.bsky.feed.getPosts', { query: { uris: ids.slice(i, i + 25) } })
      for (const p of r.posts ?? [])
        out[p.uri] = {
          impressions: 0,
          likes: p.likeCount ?? 0,
          reposts: (p.repostCount ?? 0) + (p.quoteCount ?? 0),
          replies: p.replyCount ?? 0,
          saves: p.bookmarkCount ?? 0,
          clicks: 0,
        }
    }
    return out
  },
}

const DOCUMENT = 'site.standard.document'
/** The article that a post of ours shows: both have the same key. */
const documentOf = (uri: string) => uri.replace(POST, DOCUMENT)
const ARTICLE_MEDIA = {
  maxImages: 20,
  imageTypes: ['image/jpeg', 'image/png', 'image/webp'],
  maxImageBytes: 1_000_000,
  keepsExif: true,
  noVideo: 'takes no videos in an article. Put a link to it on a line of its own.',
}
/** An account's server takes 150 KB in one go. Longer pages go as a file. */
const MAX_RECORD = 145_000
const MAX_PAGES = 100_000

/**
 * The account's blog on Leaflet, where its articles go. Nothing where it has none, or several: which
 * one it is for is not known then.
 */
async function blogOf(ctx: PlatformCtx, repo: string) {
  try {
    const [blogs, older] = await Promise.all(
      ['site.standard.publication', 'pub.leaflet.publication'].map(async (collection) => {
        const query = { repo, collection, limit: '100' }
        const { records } = await xrpc(ctx, 'com.atproto.repo.listRecords', { query })
        return records as { uri: string; cid: string; value: any }[]
      }),
    )
    const keyOf = (x: { uri: string }) => x.uri.split('/').pop()
    const keys = older.map(keyOf)
    // Other websites keep their blogs there too.
    const own = blogs.filter(
      (x) =>
        URL.parse(x.value.url)?.hostname.endsWith('.leaflet.pub') ||
        String(x.value.theme?.$type).startsWith('pub.leaflet.') ||
        keys.includes(keyOf(x)),
    )
    if (own.length !== 1) return
    const [{ uri, cid, value }] = own
    return httpUrl(value.url) ? { uri, cid, url: String(value.url) } : undefined
  } catch (e) {
    ctx.log('blog on Leaflet', errMsg(e))
  }
}

/** Writes an article, or the next version of it (`old`). */
async function putArticle(
  ctx: PlatformCtx,
  uri: string,
  words: ReturnType<typeof articleWords>,
  photos: Map<number, Picture>,
  more: object,
  old?: { cid: string; value: any },
) {
  const { did } = await session(ctx)
  const { title, body, whole, tags } = words
  const { sent } = await sendPictures(
    ctx,
    whole,
    ARTICLE_MEDIA,
    ARTICLE_MEDIA.maxImages - photos.size,
    (m) => uploadImage(ctx, m),
  )
  const all = [...photos]
    .toSorted(([a], [b]) => a - b)
    .map(([n, picture]) => ({ n, kind: 'image', picture }))
  const { between, others } = placed(body, all)
  const [top, ...rest] = others.map((x) => pictureBlock(x.picture, x.n))
  const said = blocksOf(body, new Map(between.map((x) => [x.n, x.picture])), sent)
  const blocks = [
    ...(top ? [top] : []),
    ...(await uploadEach(said, async (b) =>
      typeof b.src === 'string' ? embedOf(ctx, b.src, did) : b,
    )),
    ...rest,
  ]
  const [, , repo, collection, rkey] = uri.split('/')
  const pages = [
    {
      $type: 'pub.leaflet.pages.linearDocument',
      id: rkey,
      blocks: blocks.map((b) => ({ $type: 'pub.leaflet.pages.linearDocument#block', block: b })),
    },
  ]
  const file = new Blob([JSON.stringify(pages)])
  const record = {
    publishedAt: new Date().toISOString(),
    // Leaflet shows an article of any account under this address.
    site: `https://leaflet.pub/p/${did}`,
    path: `/${rkey}`,
    ...old?.value,
    ...more,
    $type: DOCUMENT,
    title,
    tags: tags.length ? tags : undefined,
    coverImage: firstPicture(blocks)?.image,
    textContent: undefined,
    content: {
      $type: 'pub.leaflet.content',
      ...(file.size > MAX_PAGES
        ? {
            pages: [],
            blobPages: await uploadBlob(ctx, { name: title, mime: 'application/json', file }),
            blobs: filesIn(blocks),
          }
        : { pages }),
    },
  }
  // Bluesky says by it how long an article takes to read. As much of it as there is room for.
  const room = MAX_RECORD - Buffer.byteLength(JSON.stringify(record))
  let textContent = textIn(blocks)
  while (textContent && Buffer.byteLength(JSON.stringify(textContent)) > room)
    textContent = textContent.slice(0, textContent.length * 0.9).toWellFormed()
  const made = { ...record, textContent }
  const put = { repo, collection, rkey, record: made, swapRecord: old?.cid }
  const what = old ? undefined : 'article'
  const { cid } = await xrpc(ctx, 'com.atproto.repo.putRecord', { body: put, what })
  return { uri, cid: must<string>(cid, 'Bluesky article'), record: made }
}

/** An address on a line of its own: a post on Bluesky, or a card of what it leads to. */
async function embedOf(ctx: PlatformCtx, src: string, me: string) {
  const quote = await quoteOf(ctx, src, me)
  if (quote) return { $type: 'pub.leaflet.blocks.bskyPost', postRef: quote.record }
  const { title, description, thumb } = (await linkCard(ctx, src))?.external ?? {}
  return { $type: 'pub.leaflet.blocks.website', src, title, description, previewImage: thumb }
}

/** Leaflet shows the comments of the post under its article. Never stops a post. */
async function nameThePost(ctx: PlatformCtx, post: string) {
  try {
    const { uri, cid, value } = await getRecord(ctx, documentOf(post))
    if (value.bskyPostRef) return
    const bskyPostRef = { uri: post, cid: (await getRecord(ctx, post)).cid }
    const [, , repo, collection, rkey] = uri.split('/')
    const record = { ...value, bskyPostRef }
    const body = { repo, collection, rkey, record, swapRecord: cid }
    await xrpc(ctx, 'com.atproto.repo.putRecord', { body })
  } catch (e) {
    ctx.log('comments under the article', errMsg(e))
  }
}

/** Publishes the article at `at`, and the post that leads to it. */
async function sendArticle(ctx: PlatformCtx, part: PublishPart, progress: Progress, at: string) {
  const words = articleOf(part)
  const images = await uploadEach(part.media, (m) => uploadImage(ctx, m))
  const photos = new Map(part.media.map((m, i) => [m.n ?? i + 1, images[i]]))
  const blog = await blogOf(ctx, at.split('/')[2])
  const about = { description: part.summary || undefined, ...(blog && { site: blog.uri }) }
  const { uri, cid, record } = await putArticle(ctx, at, words, photos, about)
  const title = cut(words.title, 300)
  // As many of its tags as fit.
  const text = words.tags.reduce((t, tag, i) => {
    const next = `${t}${i ? ' ' : '\n\n'}#${tag}`
    return graphemes(next) > 300 ? t : next
  }, title)
  const external = {
    uri: (blog?.url.replace(/\/+$/, '') ?? record.site) + record.path,
    title,
    description: part.summary || cut(record.textContent, 200),
    thumb: record.coverImage,
    associatedRefs: [{ uri, cid }, ...(blog ? [{ uri: blog.uri, cid: blog.cid }] : [])].map(
      (x) => ({ $type: 'com.atproto.repo.strongRef', ...x }),
    ),
  }
  const embed = { $type: 'app.bsky.embed.external', external }
  await send(ctx, [part], progress, { text, embed })
}

/**
 * An article: Leaflet (leaflet.pub) shows it, as it is kept in the account itself, and Bluesky shows
 * a post with a card of it, which says how long it takes to read.
 */
bluesky.asArticle = {
  ...bluesky,
  look: 'bluesky-article',
  summary: true,
  limit: 70_000,
  maxBytes: undefined,
  threads: false,
  noCard: undefined,
  subtitles: undefined,
  editLimit: undefined,
  media: ARTICLE_MEDIA,

  async publish(ctx, parts, progress) {
    if (!progress.done.length) {
      const at = `at://${(await session(ctx)).did}/${DOCUMENT}/${rkeyFor(progress.key(0))}`
      await sendArticle(ctx, parts[0], progress, at).catch(async (e) => {
        // Nothing leads to it, where the post was refused. An earlier try may have left it too.
        if (e instanceof ApiError && e.status < 500 && !isRetryable(e))
          await deleteRecord(ctx, at).catch((x) => {
            // The next try posts nothing either, and takes it away.
            if (isRetryable(x)) throw sentNothing(x)
          })
        throw e
      })
    }
    await nameThePost(ctx, progress.done[0])
    return send(ctx, parts, progress)
  },

  async edit(ctx, { ids: [id], text }) {
    const uri = documentOf(id)
    const old = await getRecord(ctx, uri).catch((e) => {
      throw isGone(e) ? new ApiError('The article was deleted', 404) : e
    })
    const { content } = old.value
    const cid = content.blobPages?.ref.$link
    const query = { did: uri.split('/')[2], cid }
    const pages = cid ? await xrpc(ctx, 'com.atproto.sync.getBlob', { query }) : content.pages
    const photos = photosOf(pages)
    const updatedAt = new Date().toISOString()
    await putArticle(ctx, uri, articleWords(text), photos, { updatedAt }, old)
  },

  async remove(ctx, { i, id }) {
    if (!i) await deleteRecord(ctx, documentOf(id))
    await deleteRecord(ctx, id)
  },
}
