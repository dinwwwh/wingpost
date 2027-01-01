import { BACKGROUNDS } from '../backgrounds'
import { fromZoned } from '../time'
import { byCompany, type Company, isNumber } from './companies'
import { firstLink, linkApart, pinWords, tiktokWords, withMention } from './count'
import { facebook, FEW_LIKES } from './facebook'
import { google } from './google'
import { instagram, replyTo } from './instagram'
import { accepted, instagramFb } from './instagram-fb'
import { carouselOf, carouselTitle, linkedin } from './linkedin'
import { pinterest } from './pinterest'
import { threads } from './threads'
import { tiktok } from './tiktok'
import {
  type Account,
  ApiError,
  type Audience,
  AuthExpiredError,
  type Button,
  fileName,
  type Found,
  inTurns,
  jsonOrThrow,
  type MediaFile,
  type Metrics,
  must,
  PartlyRead,
  peekJson,
  pickMedia,
  type Platform,
  type PlatformCtx,
  POLLS_10_MIN,
  pollWait,
  type PostEvent,
  type PublishPart,
  type PublishResult,
  type RemoteReply,
  type Rules,
  sentNothing,
  SetupError,
  tagSpots,
  TRAITS,
  TWICE,
  unclear,
  uploadEach,
} from './types'
import { x } from './x'

// Zernio (zernio.com) posts through its own approved apps, so a person needs no developer app of
// their own: one API key reaches every account they connected there. Each network is a platform
// of its own here, as its posts follow that network's rules (length, files, threads, preview).

const ZERNIO = 'https://api.zernio.com/v2'

/** The account this channel posts as, and the others of its network to choose from. */
type Token = {
  accountId: string
  accounts: { id: string; name: string }[]
  /** The workspace's accounts on other networks. Not there in a token saved by an older version. */
  others?: { platform: string; id: string; name: string }[]
}

/**
 * The networks Wingpost reaches through Zernio, where an app of one's own needs review, by Zernio's
 * name for them. `handles`: an account there is known by its @name.
 */
const NETS = {
  twitter: { native: x, handles: true },
  facebook: { native: facebook, handles: false },
  instagram: { native: instagram, handles: true },
  threads: { native: threads, handles: true },
  linkedin: { native: linkedin, handles: false },
  tiktok: { native: tiktok, handles: true },
  pinterest: { native: pinterest, handles: true },
  googlebusiness: { native: google, handles: false },
} satisfies Record<string, { native: Rules; handles: boolean }>
type Net = keyof typeof NETS
const idOf = (net: Net) => `zernio-${NETS[net].native.id}`

/** A Zernio account, as GET /accounts lists it. */
type ZAccount = {
  id: string
  platform: Net
  username?: string
  displayName?: string | null
  profilePicture?: string | null
  status: 'connected' | 'disconnected' | 'parked'
  needsReconnection?: boolean
  /** False for one that only runs ads: nothing can be posted there. */
  isEnabled?: boolean
}

const handleOf = (a: ZAccount) =>
  NETS[a.platform].handles && a.username ? `@${a.username}` : undefined
const labelOf = (a: ZAccount) => handleOf(a) ?? (a.displayName || a.username || a.id)

/** One network of a Zernio post. */
type Leg = {
  accountId: string
  status: 'pending' | 'processing' | 'uploading' | 'published' | 'failed' | 'cancelled'
  platformPostId?: string | null
  platformPostUrl?: string | null
  removedFromPlatformAt?: string | null
  error?: { message: string; category?: string | null } | null
  /** Nothing is sent while the account is signed out or parked there. */
  hold?: { reason: string }
  /** Later than asked for: Zernio sends an account 25 posts an hour. */
  scheduledFor?: string | null
  /** Why it goes later. */
  deferral?: { reason?: string }
  /** TikTok took it, and Zernio cannot tell whether people see it. */
  publicPostUnconfirmed?: boolean
  /** How often Zernio sent it to Instagram again, after trouble there. */
  publishRetries?: number
  platformOptions?: {
    droppedCollaborators?: { username: string; reason: string }[]
    firstComment?: string
  } | null
}
type ZPost = {
  id: string
  platforms: Leg[]
  scheduledFor?: string | null
  createdAt?: string
  /** Said once, as the post is made: what does not go with it ("platforms[0]: …"). */
  warnings?: string[]
}

/**
 * "The post may already be live": Zernio's retry would send it once more. Instagram says "suspected
 * spam" of posts that then go live too.
 */
const maybeOut = (l: Leg) =>
  /\b(may|might)\b(?! not\b).*\b(live|posted|published)\b|suspected spam/i.test(
    l.error?.message ?? '',
  )

const HOUR = 3600_000
const ONCE_A_DAY = 'Zernio sends the same post to an account only once in 24 hours.'

/** The account has this very post from the last 24 hours, which Zernio refuses to send again. */
class SamePost extends ApiError {
  constructor(public of?: string) {
    super(`${ONCE_A_DAY} Change its words, or retry later.`, TWICE)
  }
}

/** What Zernio bills for each X read, so both are off until the person turns them on there. */
const OFF_ON_X: Record<string, string> = {
  X_INBOX_NOT_ENABLED:
    'The X inbox is off in Zernio, as X bills each read. Turn it on in the X settings of this account there.',
  X_ANALYTICS_NOT_ENABLED:
    'X analytics is off in Zernio, as X bills each read. Turn it on in the X settings of this account there.',
}

/** Why Zernio cannot post as a connected account. */
const CANNOT_POST: Record<string, string> = {
  notification_only:
    'is in Zernio for notifications only. Reconnect it there for posting, then test again',
  missing_scope:
    'did not allow Zernio to post. Reconnect it there and allow posting, then test again',
  restricted_by_platform:
    'is restricted by its network, so nothing can be posted. Look at it there, then test again',
}

/** What Zernio answers when an account lost its sign-in to the network. */
const OFF = ['reconnect_required', 'account_reconnect_required', 'account_disconnected']

/**
 * Keys of what may be out: Zernio repeats that answer for a day, and sends nothing. Sent again (not
 * found there, or the person looked), it goes under another key.
 */
const unsure = new Set<string>()
const fresh = (key: string): string => (unsure.has(key) ? fresh(`+${key}`) : key)

const invitesOf = (ctx: PlatformCtx) => `/accounts/${tokenOf(ctx).accountId}/collaboration-invites`

async function call(
  ctx: PlatformCtx,
  what: string,
  method: string,
  path: string,
  opts: { query?: Record<string, string>; body?: unknown; key?: string } = {},
): Promise<any> {
  const u = new URL(`${ZERNIO}${path}`)
  for (const [k, v] of Object.entries(opts.query ?? {})) u.searchParams.set(k, v)
  const key = (ctx.keys.apiKey ?? '').trim()
  if (!key) throw new SetupError('Paste your Zernio API key.')
  const headers: Record<string, string> = { authorization: `Bearer ${key}` }
  // Zernio answers a create sent again with the same key (within 24 hours) with the first one.
  const once = opts.key && fresh(opts.key)
  if (once) headers['idempotency-key'] = once.slice(0, 255)
  let body: string | undefined
  if (opts.body !== undefined) {
    headers['content-type'] = 'application/json'
    body = JSON.stringify(opts.body)
  }
  const res = await ctx.fetch(u, { method, headers, body })
  const { code, details, retryable } = (res.ok ? undefined : (await peekJson(res)).error) ?? {}
  // The key works, but the network turned the account down: a new key would not help.
  if (OFF.includes(code) || (res.status === 401 && code === 'platform_api_error'))
    throw new SetupError(
      'Zernio needs this account reconnected. Reconnect it in Zernio, then try again.',
    )
  if (code === 'account_parked')
    throw new SetupError('This account is parked in Zernio. Unpark it there, then try again.')
  if (res.status === 401)
    throw new AuthExpiredError('Zernio rejected the API key. Paste a new one from Zernio.')
  if (/^instagram_.*_facebook_login$/.test(code))
    throw new SetupError(
      'Polls, songs, paid partnership labels and likes on comments need the Instagram account connected in Zernio through Facebook. Connect it that way there, then try again.',
    )
  // X, which is paid from the balance there. Everything else goes on.
  if (code === 'insufficient_balance' || code === 'usage_limit_reached')
    throw new ApiError(
      `${what} failed: your Zernio balance is ${code === 'insufficient_balance' ? 'empty' : 'at its monthly limit'}. Add funds in Zernio under Billing.`,
      402,
    )
  if (OFF_ON_X[details?.reason]) throw new SetupError(OFF_ON_X[details.reason])
  if (code === 'duplicate_content') throw new SamePost(details?.existingPostId)
  const busy = code === 'idempotency_conflict'
  return jsonOrThrow(res, what).catch((e) => {
    // The same request, sent before with its answer lost, is still going there: look again later.
    if (busy && e instanceof ApiError) e.retryable = true
    if (once && res.status >= 500 && retryable === false) {
      unsure.add(once)
      // The network did not say whether it has it.
      if (code === 'platform_api_error') unclear(e)
    }
    throw e
  })
}

/** Comments deleted since: Zernio still answers with them for a day. */
const deleted = new Set<string>()

/** Sends a comment. The same words go afresh when the last ones were deleted. */
async function say(
  ctx: PlatformCtx,
  what: string,
  path: string,
  key: string,
  body: unknown,
): Promise<string> {
  const { id } = await call(ctx, what, 'POST', path, { key, body })
  return deleted.has(id) ? say(ctx, what, path, `+${key}`, body) : id
}

/**
 * Whether the balance that X is paid from is empty, and nothing tops it up: X connects without one,
 * and the first post would fail. False where Zernio does not say, or bills by the month.
 */
async function broke(ctx: PlatformCtx) {
  const read = (path: string) => call(ctx, 'Zernio balance', 'GET', path).catch(() => null)
  const balance = await read('/balance')
  if (!balance?.balanceBilling || !(balance.spendableCents <= 0)) return false
  const topUp = await read('/balance/auto-recharge')
  return !!topUp && (!topUp.enabled || topUp.awaitsFirstPayment)
}

const tokenOf = (ctx: PlatformCtx): Token => {
  const t = ctx.token as Token | undefined
  if (!t?.accountId) throw new SetupError('Test the channel first, to pick the Zernio account.')
  return t
}

type ToUpload = Pick<MediaFile, 'name' | 'mime' | 'size' | 'file'>
/** Uploads a file of a post under a name of its own there, and gives its address. */
type Put = (file: ToUpload, as: string) => Promise<string>

/**
 * Puts a file in Zernio's storage and returns its link. Zernio takes a file sent with the request
 * only up to 4.48 MB, so every file goes the same way: a reserved upload, the file, then done.
 */
async function upload(ctx: PlatformCtx, m: ToUpload, key: string): Promise<string> {
  const send = async (key: string) => {
    const up = await call(ctx, 'Zernio upload', 'POST', '/media/uploads', {
      key,
      body: { filename: fileName(m), contentType: m.mime, size: m.size },
    })
    const headers = { 'content-type': m.mime }
    return { up, res: await ctx.fetch(up.uploadUrl, { method: 'PUT', headers, body: m.file }) }
  }
  let { up, res } = await send(key)
  // A try long after the first gets the same upload back, its link run out: reserve another.
  if (res.status === 403) ({ up, res } = await send(`${key}|${crypto.randomUUID()}`))
  if (!res.ok) await jsonOrThrow(res, 'Zernio upload')
  await call(
    ctx,
    'Zernio upload',
    'POST',
    `/media/uploads/${must(up.id, 'Zernio upload')}/complete`,
  )
  return up.url
}

const kindOf = (m: MediaFile) =>
  m.kind === 'video' ? 'video' : m.mime === 'image/gif' ? 'gif' : 'image'

/** The newest posts on the account, read from the network now. */
async function live(ctx: PlatformCtx, limit: number): Promise<any[]> {
  const path = `/accounts/${tokenOf(ctx).accountId}/posts`
  const { data } = await call(ctx, 'Zernio posts', 'GET', path, { query: { limit: `${limit}` } })
  // Another Page's, that this one only takes part in.
  return data.filter((x: any) => x.isOwner !== false && x.permalink)
}
/** Zernio passes on each network's own word for it. */
const filesOf = ({ mediaType: t }: { mediaType?: string | null }) =>
  !t
    ? undefined
    : /video|reel/i.test(t)
      ? 'video'
      : /carousel|album/i.test(t)
        ? 'photos'
        : /image|photo/i.test(t)
          ? 'photo'
          : undefined

/** What the buttons of a post are called in Google's API. */
const GO: Record<Button, string> = {
  book: 'BOOK',
  order: 'ORDER',
  shop: 'SHOP',
  signup: 'SIGN_UP',
  call: 'CALL',
}

/** The event or offer a post is about, in Google's words. */
function eventOf({ offer, title, code, terms, ...e }: PostEvent, link?: string) {
  const day = (s: string) => {
    const [year, month, date] = s.split('-').map(Number)
    return { year, month, day: date }
  }
  const time = (s: string) => {
    const [hours, minutes] = s.split(':').map(Number)
    return { hours, minutes }
  }
  // One within a day needs its times: without them it is the whole day.
  const [start, end] = e.start || e.from !== e.to ? [e.start, e.end] : ['00:00', '23:59']
  return {
    topicType: offer ? 'OFFER' : 'EVENT',
    event: {
      title,
      schedule: {
        startDate: day(e.from),
        endDate: day(e.to),
        ...(start && { startTime: time(start), endTime: time(end) }),
      },
    },
    ...(offer && {
      offer: {
        ...(code && { couponCode: code }),
        ...(link && { redeemOnlineUrl: link }),
        ...(terms && { termsConditions: terms }),
      },
    }),
  }
}

const reviewPath = (id: string) => `/reviews/${encodeURIComponent(id)}`
/** What people say of a business on Google: each review is a conversation, with one answer. */
const reviews: Pick<Platform, 'fetchReplies' | 'reply' | 'removeReply'> = {
  async fetchReplies(ctx, since) {
    const out: RemoteReply[] = []
    // Zernio reads them every few hours, so one new to it can be older.
    const from = +since - 2 * 24 * HOUR
    // Zernio tells what changed in the last 90 days.
    const changed = new Date(Math.max(+since, Date.now() - 89 * 24 * HOUR))
    let cursor: string | undefined
    try {
      do {
        const { data, pagination } = await call(ctx, 'Zernio reviews', 'GET', '/reviews', {
          query: {
            accountId: tokenOf(ctx).accountId,
            // Those that are new, changed or answered since.
            updatedSince: changed.toISOString(),
            limit: '100',
            ...(cursor && { cursor }),
          },
        })
        for (const r of data) {
          if (r.deletedAt) continue
          const stars = '★'.repeat(r.rating ?? 0).padEnd(5, '☆')
          if (Date.parse(r.updatedAt ?? r.createdAt) >= from)
            out.push({
              remoteId: r.id,
              threadKey: `zernio:review:${r.id}`,
              authorName: r.reviewer.name || 'Someone',
              text: `${stars} ${r.text ?? ''}`.trim(),
              createdAt: new Date(r.createdAt),
              replyRef: r.id,
            })
          if (r.reply)
            out.push({
              mine: true,
              remoteId: `${r.id}#${r.reply.updatedAt}`,
              postRemoteId: r.id,
              text: r.reply.text ?? '',
              createdAt: new Date(r.reply.updatedAt),
            })
        }
        cursor = pagination.nextCursor ?? undefined
      } while (cursor)
    } catch (e) {
      throw new PartlyRead(out, e)
    }
    return out
  },
  async reply(ctx, id, text) {
    const { reply: was } = await call(ctx, 'Zernio review', 'GET', reviewPath(id))
    // Sent already, its answer lost: the same words are not refused.
    if (was && was.text !== text)
      throw new ApiError(
        'Google keeps one answer to a review, and this one has it. Delete that first, then send yours.',
        400,
      )
    const { reply } = was
      ? { reply: was }
      : await call(ctx, 'Zernio reply', 'POST', `${reviewPath(id)}/replies`, { body: { text } })
    return { id: `${id}#${reply.updatedAt}` }
  },
  async removeReply(ctx, id) {
    const path = `${reviewPath(id.slice(0, id.lastIndexOf('#')))}/replies`
    await call(ctx, 'Zernio reply', 'DELETE', path).catch((e) => {
      // The review is gone, and the answer with it.
      if (!(e instanceof ApiError && e.status === 404)) throw e
    })
  },
}

/** A network Zernio posts to, built on Wingpost's own platform for it. */
function through(
  net: Net,
  opts: { noRemove?: string; media?: Partial<Platform['media']> },
): Platform {
  const native: Rules = NETS[net].native
  const { name } = native
  // A thread goes as Zernio's thread (X, Threads); elsewhere Zernio posts one comment.
  const thread = native.threads === 'replies'
  const asAccount = (a: ZAccount): Account => ({
    id: a.id,
    name: a.displayName || a.username || a.id,
    handle: handleOf(a),
    picture: a.profilePicture ?? undefined,
  })

  // Pinterest gives its comments to no app.
  const noInbox = net === 'pinterest'
  // Google has reviews instead, and numbers only of the business as a whole.
  const onGoogle = net === 'googlebusiness'

  /** The workspace's accounts, connected or not: those of this network, and those of the others. */
  async function accounts(ctx: PlatformCtx) {
    const out: ZAccount[] = []
    let cursor: string | undefined
    for (let n = 0; n < 100; n++) {
      const r = await call(ctx, 'Zernio accounts', 'GET', '/accounts', {
        query: { platform: Object.keys(NETS).join(','), limit: '100', ...(cursor && { cursor }) },
      })
      out.push(...(r.data ?? []).filter((a: ZAccount) => a.isEnabled !== false))
      cursor = r.pagination?.nextCursor ?? undefined
      if (!cursor) break
    }
    const [mine, others] = [true, false].map((yes) =>
      out.filter((a) => (a.platform === net) === yes),
    )
    return { mine, others }
  }

  /** What the channel keeps: the account it posts as, and the names of the rest. */
  const tokenFor = (
    accountId: string,
    { mine, others }: Awaited<ReturnType<typeof accounts>>,
  ): Token => ({
    accountId,
    accounts: mine.map((a) => ({ id: a.id, name: labelOf(a) })),
    others: others.map((a) => ({
      platform: idOf(a.platform),
      id: a.id,
      name: `${labelOf(a)} on ${NETS[a.platform].native.name}`,
    })),
  })

  /** Saves `a` as the account to post as, when Zernio can post as it. */
  async function use(
    ctx: PlatformCtx,
    a: ZAccount,
    list: Awaited<ReturnType<typeof accounts>>,
  ): Promise<Account> {
    if (a.status === 'disconnected' || a.needsReconnection)
      throw new SetupError(
        `Zernio needs ${labelOf(a)} reconnected. Reconnect it in Zernio, then test again.`,
      )
    if (a.status === 'parked')
      throw new SetupError(`${labelOf(a)} is parked in Zernio. Unpark it there, then test again.`)
    // What this account may post: a paid X account has longer posts.
    const can = await call(ctx, 'Zernio limits', 'GET', `/accounts/${a.id}/capabilities`).catch(
      () => null,
    )
    const { unusableReason, posting } = can ?? {}
    const why = unusableReason ?? (posting?.available === false && posting.unavailableReason)
    if (why)
      throw new SetupError(
        `${labelOf(a)} ${CANNOT_POST[why] ?? `cannot be posted to through Zernio (${why})`}.`,
      )
    if (net === 'twitter' && (await broke(ctx)))
      throw new SetupError(
        'X charges for each post, and Zernio takes that from your balance there, which is empty. Add funds in Zernio under Billing, then test again.',
      )
    ctx.saveToken(tokenFor(a.id, list))
    return {
      ...asAccount(a),
      keepLimits: !can,
      limit: can?.posting?.text?.maxLength,
      // LinkedIn takes 30 minutes of video from a company page, but 10 from a person.
      media:
        net === 'linkedin' && can?.accountType === 'personal'
          ? { maxVideoSeconds: 600 }
          : undefined,
    }
  }

  // Each Zernio post Wingpost makes goes to one account.
  const leg = (p: ZPost): Leg | undefined => p.platforms[0]

  /** Has Zernio do something to a post that is out, and waits until it is done. */
  const job = async (
    ctx: PlatformCtx,
    what: 'delete' | 'edit',
    path: string,
    body: { accountId: string; content?: string },
  ) => {
    let at = await call(ctx, `Zernio ${name} ${what}`, 'POST', path, {
      // A key of its own each time: Zernio answers one used before with that first job, even one
      // that failed.
      key: `${what}|${crypto.randomUUID()}`,
      body: { platform: net, ...body },
    })
    for (let n = 0; at.status === 'queued' || at.status === 'running'; n++) {
      // Someone is waiting for an edit to finish, and a proxy in front gives up after a minute:
      // about 45 seconds at most.
      if (n >= (what === 'edit' ? 10 : POLLS_10_MIN))
        throw new ApiError(
          what === 'edit'
            ? `Zernio is still changing the ${name} post. Look at it there, then try again.`
            : `Zernio is still deleting the ${name} post.`,
          503,
        )
      await pollWait(ctx, n)
      const id = must(at.id, `Zernio ${name} ${what}`)
      at = await call(ctx, `Zernio ${name} ${what}`, 'GET', `/jobs/${id}`)
    }
    if (must(at.status, `Zernio ${name} ${what}`) === 'failed') {
      const e = at.errors?.[0]
      const why = `Zernio could not ${what} the ${name} post: ${e?.message ?? 'no reason given'}`
      const maybe = '. It may have changed all the same: look at it there before you try again.'
      throw new ApiError(
        e?.details?.writeMayHaveCompleted ? why.replace(/\.$/, '') + maybe : why,
        503,
      )
    }
  }

  const sounds = (ctx: PlatformCtx, path: string, query?: Record<string, string>) =>
    call(ctx, `Zernio ${name} music`, 'GET', `/accounts/${tokenOf(ctx).accountId}/sounds${path}`, {
      query,
    })

  /**
   * Changes with the account and with any part, file, alt text or option this network has: an
   * edited post, or one tried again as another account, is a new Zernio post; the same one finds
   * the one made before.
   */
  const keyOf = (accountId: string, parts: PublishPart[], key: string) => {
    const { story, paid, topic, background, poll, trial, reelsOnly, music, replyFrom } = parts[0]
    const {
      collaborators = [],
      tags = [],
      brands = [],
      carousel,
      noCard,
      board,
      button,
      event,
      finish,
    } = parts[0]
    const ai = parts.some((p) => p.ai)
    const whole = [
      accountId,
      parts.map((p) => [
        p.text,
        p.media.map((m) => [m.id, m.alt, m.coverPhoto ?? m.cover, ...(takes(m) ? [takes(m)] : [])]),
      ]),
      ...(story ? ['story'] : []),
      ...(ai ? ['ai'] : []),
      ...(parts.some((p) => p.sensitive) ? parts.map((p) => p.sensitive ?? null) : []),
      ...(paid ? ['paid'] : []),
      ...(brands.length ? [{ brands }] : []),
      ...(topic ? [{ topic }] : []),
      ...(background ? [{ background }] : []),
      ...(collaborators.length ? [collaborators] : []),
      ...(tags.length ? [{ tags }] : []),
      ...(poll ? [poll] : []),
      ...(trial ? ['trial'] : []),
      ...(reelsOnly ? ['reelsOnly'] : []),
      ...(music ? [music] : []),
      ...(parts[0].sound ? [parts[0].sound] : []),
      ...(replyFrom ? [{ replyFrom }] : []),
      ...(carousel ? ['carousel'] : []),
      ...(noCard ? ['noCard'] : []),
      ...(finish ? ['finish'] : []),
      ...(board ? [{ board }] : []),
      ...(button ? [{ button }] : []),
      ...(event ? [{ event }] : []),
    ]
    return `${key}|${Bun.hash(JSON.stringify(whole)).toString(36)}`
  }

  /** The songs in TikTok's charts that it lets other apps use. The part of one to play has its own id. */
  const trending = async (ctx: PlatformCtx): Promise<any[]> => (await sounds(ctx, '')).data

  /** A song for photos someone pays for, which TikTok gives none itself: the first in its charts. */
  async function paidSong(ctx: PlatformCtx): Promise<string | undefined> {
    try {
      const [song] = await trending(ctx)
      return song?.clip?.id ?? song?.id
    } catch (e) {
      // An account Zernio connected in the other way cannot pick one.
      if (e instanceof ApiError && e.status === 400) return
      throw e
    }
  }

  /** The boards of a Pinterest account. */
  async function boards(ctx: PlatformCtx) {
    const out: { id: string; name: string }[] = []
    let cursor: string | undefined
    do {
      const path = `/accounts/${tokenOf(ctx).accountId}/destinations`
      const query = { limit: '100', ...(cursor && { cursor }) }
      const { data, pagination } = await call(ctx, 'Zernio boards', 'GET', path, { query })
      for (const x of data) out.push({ id: x.id, name: x.name.normalize('NFC').trim() })
      cursor = pagination?.nextCursor ?? undefined
    } while (cursor)
    return out
  }

  const takes = ({ subtitles: x }: MediaFile) =>
    native.subtitles && (native.subtitles === 'any' || x?.lang === 'en') ? x : undefined
  /** The subtitles of a video, sent to Zernio like a file. */
  async function subtitlesOf(m: MediaFile, put: Put) {
    const x = takes(m)
    if (!x) return {}
    const file = new Blob([x.srt])
    const srt = { name: 'subtitles.srt', mime: 'application/x-subrip', size: file.size, file }
    return { subtitles: [{ url: await put(srt, `${m.id}|subtitles`), language: x.lang }] }
  }

  /** The Zernio post made with `key`, if any. A search stops after 5,000 posts: the newest first. */
  const byKey = async (ctx: PlatformCtx, key: string): Promise<ZPost | undefined> =>
    (
      await call(ctx, `Zernio ${name} post`, 'GET', '/posts', {
        query: { externalId: key, sort: 'created-desc', limit: '1' },
      })
    ).data?.[0]

  /** Waits until Zernio is done with the post on this network. */
  async function settled(ctx: PlatformCtx, post: ZPost): Promise<Leg> {
    for (let n = 0; ; n++) {
      const l = leg(post)
      if (!l) throw new Error(`Zernio's post has no ${name} account in it`)
      if (!['pending', 'processing', 'uploading'].includes(l.status)) return l
      if (l.hold) {
        const what = l.hold.reason === 'account_parked' ? 'unpark' : 'reconnect'
        throw new SetupError(`Zernio holds the post back: ${what} this account there to send it.`)
      }
      const left = Date.parse(l.scheduledFor ?? '') - Date.now()
      if (l.status === 'pending' && left > 5000)
        throw Object.assign(
          new ApiError(
            l.publishRetries
              ? `${name} had trouble, so Zernio sends this post again later.`
              : l.deferral?.reason === 'tiktok_daily_cap'
                ? 'Zernio sends a TikTok account 15 videos and 15 posts with photos a day, so this one waits there.'
                : 'Zernio sends an account 25 posts an hour, so this one waits there.',
            503,
          ),
          { retryAfterMs: left },
        )
      if (n >= POLLS_10_MIN)
        throw new ApiError(`Zernio is still posting to ${name}. Wingpost will look again.`, 503)
      await pollWait(ctx, n)
      post = await call(ctx, `Zernio ${name} post`, 'GET', `/posts/${post.id}`)
    }
  }

  // Files go to Zernio, so this server need not be reachable from the internet.
  const takesFiles: Platform['media'] = {
    ...native.media,
    byUrl: undefined,
    jpeg: undefined,
    stillGifs: undefined,
    ...opts.media,
  }

  /** Puts files in Zernio's storage under names that start with `key`: nothing is out yet. */
  const putter =
    (ctx: PlatformCtx, key: string): Put =>
    (file, as) =>
      upload(ctx, file, `${key}|${as}`).catch((e) => {
        throw sentNothing(e)
      })
  async function coverOf(m: MediaFile, put: Put) {
    const photo = await m.still(1920)
    const as = { name: 'cover.jpg', mime: 'image/jpeg' }
    return photo && (await put({ ...as, size: photo.size, file: photo }, 'cover'))
  }
  /** The files of a part, put there, as a post takes them. */
  const itemsFor = ({ media, story }: PublishPart, put: Put) =>
    uploadEach(pickMedia(media, takesFiles), async (m) => {
      const url = await put(m, m.id)
      const alone = media.length === 1
      const film = alone && !story && m.kind === 'video'
      const cover = film && (net === 'facebook' || net === 'linkedin') && (await coverOf(m, put))
      return {
        // Facebook plays a GIF only as a video.
        type: alone && net === 'facebook' && kindOf(m) === 'gif' ? 'video' : kindOf(m),
        url,
        ...(cover && { thumbnail: cover }),
        ...(m.alt && { altText: m.alt }),
        ...(await subtitlesOf(m, put)),
      }
    })

  /** The post as Zernio takes it. `early`: the files of its first part, put there before it was due. */
  async function bodyOf(ctx: PlatformCtx, parts: PublishPart[], key: string, early?: string) {
    const t = tokenOf(ctx)
    const { story, paid, topic, background, poll, trial, reelsOnly, music, replyFrom } = parts[0]
    const { collaborators = [], tags = [], brands = [], carousel, noCard, quotes } = parts[0]
    const { board, button, event, finish } = parts[0]
    const onBoard = board && (await boards(ctx)).find((x) => x.name === board)?.id
    const ai = parts.some((p) => p.ai)
    const sensitive = parts.find((p) => p.sensitive)?.sensitive
    const put = putter(ctx, key)
    const pages = async () => {
      const file = await carouselOf(pickMedia(parts[0].media, takesFiles))
      const pdf = { name: 'photos.pdf', mime: file.type, size: file.size, file }
      return [{ type: 'document', url: await put(pdf, 'carousel') }]
    }
    const [mediaItems, ...rest]: { type: string; url: string }[][] = carousel
      ? [await pages()]
      : await Promise.all(
          parts.map((part, i) => (!i && early ? JSON.parse(early) : itemsFor(part, put))),
        )
    // A post of yours is quoted by its id. On X its link comes off the end of the text, as a
    // post with a link costs 13 times as much there.
    const said = parts[0].text.trimEnd()
    const bare = said.slice(0, -(firstLink(said)?.length ?? 0)).trimEnd()
    const quotable = quotes && !mediaItems.length && !poll && !story
    const onX = net === 'twitter' && quotable && bare && said.endsWith(firstLink(said)!)
    const text = onX ? bare : parts[0].text
    // The cover of a reel, by its moment or as a photo.
    const film =
      ['instagram', 'tiktok', 'pinterest'].includes(net) && mediaItems.length === 1
        ? parts[0].media[0]
        : undefined
    // Pinterest takes only a whole second: it gets the picture.
    const thumbnailUrl =
      (film?.coverPhoto || (net === 'pinterest' && film?.kind === 'video')) &&
      (await coverOf(film, put))
    const pin = net === 'pinterest' && pinWords(text)
    // A link in the words cannot be pressed there: it gets a button.
    const shop = onGoogle && linkApart(text, button)
    // On TikTok photos have a title and a text; a video has one text.
    const slides = net === 'tiktok' && parts[0].media[0]?.kind !== 'video' && tiktokWords(text)
    // TikTok refuses photos without a song. Other photos get theirs from it.
    const { sound } = parts[0]
    const song = sound?.id ?? (slides && paid && !finish && (await paidSong(ctx)))
    // Zernio does not say when a comment it sends itself fails, so what goes under the post (a
    // thread, the first comment) is sent once it is out. An old plan without the Inbox cannot:
    // there all of it goes along as one comment.
    const alongside =
      parts[1] &&
      !thread &&
      (await call(ctx, 'Zernio comments', 'GET', '/comments/posts', {
        query: { accountId: t.accountId, limit: '1' },
      }).then(
        () => false,
        (e) => e instanceof ApiError && e.status === 403,
      ))
    const label =
      net === 'twitter' ? 'madeWithAi' : net === 'tiktok' ? 'videoMadeWithAi' : 'isAiGenerated'
    const kind = story
      ? { contentType: 'story' }
      : thread
        ? parts.length > 1 && {
            threadItems: [mediaItems, ...rest].map((mediaItems, i) => ({
              content: i ? parts[i].text : text,
              ...(mediaItems.length && { mediaItems }),
            })),
          }
        : {
            ...(alongside && {
              firstComment: parts
                .slice(1)
                .map((x) => x.text)
                .join('\n\n'),
            }),
            ...(film?.cover != null &&
              !pin && {
                [net === 'tiktok' ? 'videoCoverTimestampMs' : 'thumbOffset']: Math.round(
                  film.cover * 1000,
                ),
              }),
            ...(thumbnailUrl && { thumbnailUrl }),
          }
    const all = {
      ...kind,
      ...(onX && { quoteTweetId: quotes }),
      ...(quotable && net === 'linkedin' && { reshareUrl: quotes }),
      ...(carousel && { documentTitle: carouselTitle(text) }),
      ...(noCard && { disableLinkPreview: true }),
      ...(pin && pin.title && { title: pin.title }),
      ...(pin && pin.link && { link: pin.link }),
      ...(onBoard && { boardId: onBoard }),
      ...(shop && event && eventOf(event, shop.link)),
      ...(shop &&
        !event?.offer &&
        (shop.link || button) && {
          callToAction: { type: button ? GO[button] : 'LEARN_MORE', url: shop.link },
        }),
      ...(ai && { [label]: true }),
      ...(paid &&
        (net === 'tiktok'
          ? { commercialContentType: 'brand_content' }
          : { [net === 'twitter' ? 'paidPartnership' : 'isPaidPartnership']: true })),
      ...(slides && slides.description && { description: slides.description }),
      ...(song && { musicSoundInfo: { musicSoundId: song } }),
      // Without this TikTok leaves out what is heard in the video.
      ...(sound && !slides && !sound.only && { videoOriginalSoundVolume: 100 }),
      ...(brands.length && { brandedContentSponsors: brands }),
      ...(sensitive && {
        sensitiveMedia: {
          [sensitive === 'graphic' ? 'graphicViolence' : 'adultContent']: true,
        },
      }),
      ...(topic && { topicTag: topic }),
      ...(background && { textFormatPresetId: BACKGROUNDS[background].id }),
      ...(collaborators.length && { collaborators }),
      // It leaves the places out itself where a video takes none.
      ...(tags.length && { userTags: tagSpots(tags) }),
      ...(reelsOnly && { shareToFeed: false }),
      ...(trial && { trialParams: { graduationStrategy: 'SS_PERFORMANCE' } }),
      ...(replyFrom &&
        (net === 'instagram'
          ? { commentsEnabled: false }
          : net === 'tiktok'
            ? { allowComment: false }
            : { replySettings: replyFrom === 'following' ? 'following' : 'mentionedUsers' })),
      ...(music && {
        audioConfiguration: {
          audioId: music.id,
          // With a video without sound only 0 works.
          videoVolume: music.only || (await film?.silent()) ? 0 : 100,
        },
      }),
      ...(poll && {
        poll:
          net === 'linkedin'
            ? {
                question: poll.question,
                options: poll.options,
                duration: { 1: 'ONE_DAY', 3: 'THREE_DAYS', 7: 'SEVEN_DAYS' }[poll.days],
              }
            : {
                options: poll.options,
                // Instagram decides itself when it ends.
                ...(net === 'twitter' && { durationMinutes: poll.days * 1440 }),
              },
      }),
    }
    // The person gives it the rest in the app.
    const options: Partial<typeof all> & { draft?: true } = finish
      ? { draft: true, description: all.description }
      : all
    return {
      content: slides
        ? slides.title || undefined
        : pin
          ? pin.description || undefined
          : shop
            ? // A link alone is said, as a post needs words or a photo.
              shop.words || (mediaItems.length ? undefined : text)
            : tagged(poll && net === 'linkedin' ? poll.rest : text, parts[0].companies),
      ...(mediaItems.length && { mediaItems }),
      platforms: [
        {
          platform: net,
          accountId: t.accountId,
          ...(Object.keys(options).length > 0 && { platformOptions: options }),
        },
      ],
      publishNow: true,
      externalId: key,
    }
  }

  /** A thread that failed: Zernio does not always say how much of it is out. */
  const halfOut = (l: Leg, parts: PublishPart[]) =>
    l.status === 'failed' && thread && parts.length > 1

  /** Why Zernio could not post: worth another try only when the network or Zernio had trouble. */
  function failed(l: Leg, parts: PublishPart[]): Error {
    if (l.status === 'cancelled')
      return new ApiError(`The post was cancelled in Zernio, so it did not go to ${name}.`, 400)
    const msg = `Zernio could not post to ${name}: ${l.error?.message ?? 'no reason given'}`
    if (maybeOut(l)) return unclear(new ApiError(msg, 400)) as Error
    // Its first posts may be out, and Zernio's retry sends all of them again.
    const look = halfOut(l, parts)
      ? ' Part of the thread may be out: look at it there first, as Retry sends the whole thread again.'
      : ''
    // Asked for again within hours, it says the same.
    if (/at capacity|active user quota/i.test(l.error?.message ?? ''))
      return new ApiError(
        `${name} takes no more posts from the app Zernio connected this account with. Reconnect the account in Zernio, which now has another app for it, then retry.`,
        400,
      )
    const cat = l.error?.category ?? ''
    if (cat === 'auth_expired' || cat === 'account_issue')
      return new SetupError(`${msg}. Fix the account in Zernio, then retry.${look}`)
    if (look) return new ApiError(`${msg.replace(/\.$/, '')}.${look}`, 400)
    if (['user_content', 'user_abuse', 'platform_rejected'].includes(cat))
      return new ApiError(msg, 400)
    return new ApiError(msg, 503)
  }

  /** One that repeats every day comes a few seconds early: it waits until a day has passed. */
  const waitADay = async (ctx: PlatformCtx, e: unknown): Promise<never> => {
    if (e instanceof SamePost && e.of) {
      const was: ZPost | null = await call(
        ctx,
        `Zernio ${name} post`,
        'GET',
        `/posts/${e.of}`,
      ).catch(() => null)
      const left = Date.parse(was?.scheduledFor ?? was?.createdAt ?? '') + 24 * HOUR - Date.now()
      if (left < 6 * HOUR) {
        e.message = ONCE_A_DAY
        e.retryable = true
        e.retryAfterMs = Math.max(left, 0) + 5000
      }
    }
    throw e
  }

  const removeComment = async (ctx: PlatformCtx, id: string) => {
    const path = `/comments/${encodeURIComponent(id)}`
    await call(ctx, `Zernio ${name} delete`, 'DELETE', path).catch((e) => {
      // Deleted there already.
      if (!(e instanceof ApiError && e.status === 404)) throw e
    })
    deleted.add(id)
  }

  return {
    ...native,
    id: idOf(net),
    name: `${name} via Zernio`,
    addAs: undefined,
    look: native.look ?? native.id,
    longText: undefined,
    asArticle: undefined,
    // Zernio's ids say nothing to the network.
    takenBack: undefined,
    // The app is Zernio's own, and published.
    noViews: net === 'facebook' ? FEW_LIKES : undefined,
    about: `Post to ${name} through Zernio's approved app: no ${name} developer app needed. Zernio is a paid service (2 accounts free).${net === 'linkedin' ? ' It takes company pages too.' : ''}`,
    hint: `Connect your ${name} account in Zernio, make an API key there, and paste it here. One key serves every account in your Zernio workspace.`,
    fields: [
      { key: 'apiKey', label: 'Zernio API key', placeholder: 'sk_...', secret: true, app: true },
    ],
    appOf: 'Zernio',
    commentsWithPost: true,
    addAnother: `connect another ${name} account in Zernio first`,
    permissions: [
      {
        id: 'write',
        label: 'Read & write',
        why: `Post, delete posts${noInbox ? '' : ` and answer ${onGoogle ? 'reviews' : 'comments'}`}. A Read only key cannot post.`,
        need: 'required',
      },
      ...(noInbox
        ? []
        : [
            {
              id: 'inbox',
              label: 'Inbox',
              why: `Read ${onGoogle ? 'reviews' : 'comments'} for the inbox. Included on usage-based plans; older plans need the Inbox add-on.`,
              need: 'optional' as const,
              feature: 'inbox' as const,
            },
          ]),
      ...(onGoogle
        ? []
        : [
            {
              id: 'analytics',
              label: 'Analytics',
              why: 'Views and likes for analytics. Included on usage-based plans; older plans need the Analytics add-on.',
              need: 'optional' as const,
              feature: 'analytics' as const,
            },
          ]),
    ],
    guide: () => [
      {
        title: `Connect ${name} in Zernio`,
        text: `Sign up at zernio.com and connect your ${name} account there.${net === 'twitter' ? ' X charges for each post ($0.015, or $0.20 with a link), and Zernio takes that from your balance: add a few dollars there under Billing first. For replies and numbers here, turn Inbox and Analytics on in the X settings of the account there: X bills each read.' : ''}${net === 'instagram' ? ' For polls, songs, paid partnership labels and likes on comments, connect it through Facebook.' : ''}`,
        link: { href: 'https://zernio.com/dashboard', label: 'Open Zernio' },
      },
      {
        title: 'Make an API key',
        text: 'On its API keys page, create a key with Read & write access. Paste it under Paste your keys, then Test: Wingpost finds your account.',
        link: { href: 'https://zernio.com/dashboard/api-keys', label: 'Open API keys' },
        perms: true,
      },
      {
        title: 'More accounts',
        text: `Connect them in Zernio, on ${new Intl.ListFormat('en', { type: 'disjunction' }).format(Object.values(NETS).map((n) => n.native.name))}, then Test here: each one gets a button to add it.`,
      },
    ],
    oauth: false,
    httpsCallback: undefined,
    noLocalhost: undefined,
    authorize: undefined,
    callback: undefined,
    granted: undefined,
    renew: undefined,
    signInEnds: undefined,
    repost:
      net === 'twitter'
        ? (ctx, id) =>
            call(ctx, 'Zernio repost', 'POST', `/channels/x/${tokenOf(ctx).accountId}/retweets`, {
              body: { tweetId: id },
            })
        : undefined,
    longer: undefined,
    replyWarning: undefined,
    warning: undefined,
    sensitive: net === 'twitter',
    // Zernio bills each X read, as X does.
    inboxNote: native.inboxBackoff
      ? `Zernio bills each ${name} read, so checks slow down (to every 4 hours at most) while no replies come in, and go back to this setting when one does or you post on ${name}.`
      : undefined,
    inboxEvery: native.inboxBackoff ? native.inboxEvery : 15,
    impressions: true,
    // A limit of X's ordinary apps; Zernio's has its own terms.
    maxCashtags: undefined,
    // The list names no files.
    filesOn: undefined,
    storyMetrics: undefined,
    storyText: undefined,
    visibility: undefined,
    // Its pictures come with the list.
    profilePicture: undefined,
    profile:
      net === 'instagram'
        ? async (ctx) =>
            (await live(ctx, 30)).map((x) => ({
              id: x.id,
              at: new Date(x.createdTime),
              url: x.permalink,
              video: filesOf(x) === 'video',
              several: filesOf(x) === 'photos',
              picture: x.picture ?? undefined,
            }))
        : undefined,
    // LinkedIn tells no app what a person posted. Posts on Google come without numbers.
    posts:
      net === 'linkedin' || onGoogle
        ? undefined
        : // X counts each one read: after the first time, fewer.
          async (ctx, since) =>
            (await live(ctx, since && native.postsCost ? 25 : 100)).map((x) => ({
              id: x.id,
              url: x.permalink,
              at: new Date(x.createdTime),
              // Pinterest has a title besides.
              text: [x.title, x.message].filter(Boolean).join('\n'),
              files: filesOf(x),
            })),
    noCard: net === 'linkedin',
    companies: net === 'linkedin' ? 'any' : undefined,
    board: net === 'pinterest' ? async (ctx) => (await boards(ctx)).map((x) => x.name) : undefined,
    // Zernio keeps a file no post uses for a day at least.
    early: {
      send: async (ctx, part) =>
        JSON.stringify(await itemsFor(part, putter(ctx, `early|${crypto.randomUUID()}`))),
      holds: ({ media }) => media.map((m) => [m.id, m.alt, m.cover, m.coverPhoto, m.subtitles]),
    },
    // On X it goes out without a thread, and long posts have none.
    poll:
      net === 'twitter'
        ? { ...native.poll!, alone: 280 }
        : net === 'linkedin'
          ? native.poll
          : net === 'instagram'
            ? instagramFb.poll
            : undefined,
    // Of the networks, only Instagram's votes come through Zernio.
    votes:
      net === 'instagram'
        ? async (ctx, _, made) => {
            const { poll } = await call(
              ctx,
              'Zernio Instagram poll',
              'GET',
              `/posts/${made}/poll`,
              {
                query: { accountId: tokenOf(ctx).accountId },
              },
            )
            return (
              poll && {
                total: poll.totalVotes,
                shares: poll.options.map((o: any) => o.votesPercentage),
              }
            )
          }
        : undefined,
    music:
      net === 'instagram'
        ? {
            async find(ctx, words) {
              const { data } = await sounds(ctx, '', words ? { q: words } : {})
              return data.map((a: any) => ({
                id: a.audioId,
                title: a.title ?? '',
                artist: a.displayArtist ?? '',
                seconds: Math.round((a.durationInMs ?? 0) / 1000),
              }))
            },
            link: async (ctx, id) => (await sounds(ctx, `/${encodeURIComponent(id)}`)).downloadUrl,
          }
        : undefined,
    sound:
      net === 'tiktok'
        ? {
            // It lists what is trending, and searches nothing.
            async find(ctx, words) {
              const said = words.toLowerCase()
              return (await trending(ctx))
                .map((x) => ({
                  id: x.clip?.id ?? x.id,
                  title: x.name ?? '',
                  artist: x.artist ?? '',
                  seconds: Math.round(x.clip?.durationSec ?? x.durationSec ?? 0),
                }))
                .filter((x) => `${x.title} ${x.artist}`.toLowerCase().includes(said))
            },
            async link(ctx, id) {
              const x = (await trending(ctx)).find((x) => (x.clip?.id ?? x.id) === id)
              return (x?.clip ?? x)?.previewUrl ?? null
            },
          }
        : undefined,
    replyFrom:
      net === 'twitter' || net === 'instagram' || net === 'tiktok' ? native.replyFrom : undefined,
    paid: net === 'twitter' || net === 'instagram' || net === 'tiktok',
    brands: net === 'instagram',
    covers: net !== 'twitter' && net !== 'threads' && !onGoogle,
    linkCost:
      native.linkCost &&
      'X charges $0.20 for a post with a link, and $0.015 without one. Zernio passes that on.',
    media: takesFiles,
    story: native.story && {
      ...native.story,
      byUrl: undefined,
      jpeg: undefined,
      ...opts.media,
    },

    async test(ctx) {
      const list = await accounts(ctx)
      const { mine } = list
      if (!mine.length)
        throw new SetupError(
          `Your Zernio workspace has no ${name} account. Connect one in Zernio, then test again.`,
        )
      // Keep the account chosen before: never post as another one unasked.
      const was = (ctx.token as Token | undefined)?.accountId
      if (!was) {
        // The first one that can be posted to, else why the first cannot.
        let why: unknown
        for (const a of mine)
          try {
            return await use(ctx, a, list)
          } catch (e) {
            if (!(e instanceof SetupError)) throw e
            why ??= e
          }
        throw why
      }
      const a = mine.find((x) => x.id === was)
      if (!a) {
        // Still listed under Post as, so another account can be picked there.
        ctx.saveToken(tokenFor(was, list))
        throw new SetupError(
          `The ${name} account this channel posted as is no longer in Zernio. Connect it there again and test, or pick another account under Post as.`,
        )
      }
      return use(ctx, a, list)
    },

    choices(ctx) {
      const t = ctx.token as Token | undefined
      const gone = !!t && !t.accounts.some((x) => x.id === t.accountId)
      return t?.accounts && (t.accounts.length > 1 || gone) ? t.accounts : []
    },

    also: (ctx) => (ctx.token as Token | undefined)?.others ?? [],

    async choose(ctx, id) {
      const list = await accounts(ctx)
      const a = list.mine.find((x) => x.id === id)
      if (!a) throw new SetupError(`This ${name} account is no longer in Zernio.`)
      return use(ctx, a, list)
    },

    async publish(ctx, parts, progress) {
      if (parts[0].story && parts.length > 1) {
        // Zernio takes one file a story: each is a post of its own there.
        const out: PublishResult[] = []
        for (const [i, part] of parts.entries()) {
          const done = progress.done.slice(i, i + 1)
          const one = await this.publish(ctx, [part], {
            done,
            key: () => progress.key(i),
            sending: () => progress.sending(i),
            created: (_, id, note) => progress.created(i, (done[0] = id), note),
          })
          out.push(one)
        }
        return out[0]
      }
      const t = tokenOf(ctx)
      const key = keyOf(t.accountId, parts, progress.key(0))
      // A post made on an earlier try (its answer lost, or Zernio still busy) is the same post.
      const { board } = parts[0]
      let lost = false
      let song = false
      let post: ZPost | undefined = progress.done[0]
        ? await call(ctx, `Zernio ${name} post`, 'GET', `/posts/${progress.done[0]}`)
        : await byKey(ctx, key)
      if (!post) {
        const body = await bodyOf(ctx, parts, key, progress.early)
        const options = body.platforms[0].platformOptions
        lost = !!board && !options?.boardId
        song = !!options?.musicSoundInfo
        progress.sending(0)
        post = (await call(ctx, `Zernio ${name} post`, 'POST', '/posts', { key, body }).catch((e) =>
          waitADay(ctx, e),
        )) as ZPost
      } else if (leg(post)?.status === 'failed') {
        // Tried before and failed: Zernio tries the same post again.
        const l = leg(post)!
        progress.sending(0)
        await call(ctx, `Zernio ${name} retry`, 'POST', `/posts/${post.id}/retries`, {
          body: { platforms: [{ platform: net, accountId: l.accountId }] },
        }).catch((e) => waitADay(ctx, e))
        l.status = 'pending'
      }
      const l = await settled(ctx, post).catch((e) => {
        // Zernio has the post: it is looked for from now on.
        throw unclear(e)
      })
      if (l.status !== 'published') throw failed(l, parts)
      // Zernio's post id, to take it down; the network's own id, to match replies and numbers.
      const left = l.platformOptions?.droppedCollaborators?.map(
        (x) => `@${x.username} (${x.reason.replace(/\.$/, '')})`,
      )
      const notes = [
        ...(left?.length ? [`Instagram did not invite ${left.join(', ')}.`] : []),
        ...(lost
          ? [`It went to the default board: the account has none named “${board}”. Move it there.`]
          : []),
        ...(song
          ? ['TikTok takes no photos without a song, so one from its charts plays with these.']
          : []),
        ...(post.warnings ?? []).map((w) => `Zernio says: ${w.replace(/^platforms\[\S*:? */, '')}`),
      ]
      // Until TikTok gives it a link, its id there is not the post's own.
      const id = (net !== 'tiktok' || l.platformPostUrl ? l.platformPostId : null) || post.id
      if (!progress.done[0]) progress.created(0, post.id, notes.join(' ') || undefined)
      for (const i of parts.keys()) {
        if (progress.done[i]) continue
        // What went with it is a part of it: analytics does not count that as a reply.
        if (thread || l.platformOptions?.firstComment) {
          progress.created(i, `${post.id}#${i}`)
          continue
        }
        const body = { accountId: t.accountId, postId: id, text: parts[i].text }
        progress.sending(i)
        progress.created(
          i,
          await say(ctx, `Zernio ${name} comment`, '/comments', progress.key(i), body),
        )
      }
      // In the app's inbox, for the person to post: nothing is out yet.
      if (parts[0].finish && !l.platformPostUrl) return { id: '' }
      return { id, url: l.platformPostUrl ?? undefined }
    },

    lateLink:
      net === 'tiktok'
        ? async (ctx, made) => {
            const l = leg(await call(ctx, 'Zernio TikTok post', 'GET', `/posts/${made}`))
            if (l?.platformPostId && l.platformPostUrl)
              return { id: l.platformPostId, url: l.platformPostUrl }
            return l?.publicPostUnconfirmed
              ? 'TikTok took the post, but may not show it. Look at it in the TikTok app before you post it again.'
              : undefined
          }
        : undefined,

    // One that Zernio still works on may yet go out: its end is waited for. One it could not post is
    // tried again by publish itself, which looks it up by the same key.
    findLags: undefined,
    async find(ctx, { i, key, parts }) {
      // A comment sent again with the same key is the same one, unless Zernio could not tell.
      const { story } = parts[0]
      if (i && !thread && !story) return unsure.has(key) ? undefined : null
      const whole = story ? [parts[i]] : parts
      const post = await byKey(ctx, keyOf(tokenOf(ctx).accountId, whole, key))
      const l = post && (await settled(ctx, post))
      if (l && (maybeOut(l) || halfOut(l, parts))) return
      return l?.status === 'published' ? post!.id : null
    },

    // X changes a post only for Premium accounts, and only in its first hour: left out.
    edit:
      native.edit || onGoogle
        ? async (ctx, { ids: [id], text, button, companies }) => {
            const l = leg(await call(ctx, `Zernio ${name} post`, 'GET', `/posts/${id}`))
            if (!l || l.removedFromPlatformAt) throw new ApiError('The post is gone.', 404)
            // Its button stays as it is.
            const content = onGoogle
              ? linkApart(text, button).words || text
              : tagged(text, companies)
            await job(ctx, 'edit', `/posts/${id}/edits`, { accountId: l.accountId, content })
          }
        : undefined,

    ...(opts.noRemove
      ? { remove: undefined, noRemove: opts.noRemove }
      : {
          noRemove: undefined,
          async remove(ctx, { id, i, first, alone }) {
            // A thread and its comment go with the post; a comment made later has its own id.
            if (i && !alone) return id === `${first}#${i}` ? undefined : removeComment(ctx, id)
            const post: ZPost = await call(ctx, `Zernio ${name} post`, 'GET', `/posts/${id}`)
            const l = leg(post)
            if (!l || l.removedFromPlatformAt || l.status === 'cancelled') return
            await job(ctx, 'delete', `/posts/${id}/platform-deletions`, { accountId: l.accountId })
          },
        }),

    async fetchReplies(ctx, since) {
      const t = tokenOf(ctx)
      // Comments come per post. Each post read on X costs money.
      const limit = native.inboxBackoff ? '10' : '100'
      const posts = await call(ctx, 'Zernio comments', 'GET', '/comments/posts', {
        query: { accountId: t.accountId, limit },
      })
      // Answered with no posts, but because the network could not be read: not "no new replies".
      if (posts.meta?.accountsFailed) {
        const why = posts.meta.failedAccounts?.[0]?.error
        throw new ApiError(
          `Zernio could not read the ${name} comments${why ? `: ${why.replace(/\.$/, '')}` : ''}. Wingpost will look again.`,
          503,
        )
      }
      const out: RemoteReply[] = []
      try {
        const { due, next } = inTurns(
          (posts.data ?? []).map((x: any) => ({ id: x.id, count: x.commentCount })),
          ctx.memo.get(),
          since,
        )
        for (const post of due) {
          /** Reads the post's comments, or all the replies under one. */
          const read = async (under?: string) => {
            let cursor: string | undefined
            // Facebook's come oldest first, so the new ones are on the last page: 2,000 at most.
            for (let n = 0; n < 20; n++) {
              const r = await call(ctx, 'Zernio comments', 'GET', '/comments', {
                query: {
                  accountId: t.accountId,
                  postId: post.id,
                  limit: '100',
                  ...(under && { parentCommentId: under }),
                  ...(cursor && { cursor }),
                },
              })
              await walk(r.data, under)
              cursor = r.pagination?.nextCursor ?? undefined
              if (!cursor) break
            }
          }
          const walk = async (list: any[], parent?: string) => {
            for (const c of list ?? []) {
              const at = new Date(c.createdTime)
              const about = c.parentId ?? parent
              const reply = {
                remoteId: c.id,
                text: c.message ?? '',
                createdAt: at,
                url: c.url ?? undefined,
              }
              const theirs = !c.from?.isOwner
              // These two put an answer to a reply under the comment above it: it names who it is for.
              const user =
                about && ['instagram', 'linkedin'].includes(net)
                  ? c.from?.username || (net === 'linkedin' && c.from?.name)
                  : ''
              if (!c.isHidden && at >= post.from && (theirs || about))
                out.push(
                  theirs
                    ? {
                        ...reply,
                        threadKey: `zernio:${c.from?.id ?? c.from?.username ?? c.id}:${post.id}`,
                        postRemoteId: about ?? post.id,
                        authorName: c.from?.name || c.from?.username || 'Someone',
                        authorHandle: c.from?.username ? `@${c.from.username}` : undefined,
                        replyRef: user ? JSON.stringify({ id: c.id, user }) : c.id,
                      }
                    : { ...reply, mine: true, postRemoteId: about },
                )
              // Facebook sends only a few of a comment's replies with it.
              if (c.repliesHasMore && !parent) await read(c.id)
              else await walk(c.replies, c.id)
            }
          }
          await read()
        }
        ctx.memo.set(next)
      } catch (e) {
        throw new PartlyRead(out, e)
      }
      return out
    },

    replyPhoto:
      net === 'instagram' || net === 'tiktok'
        ? undefined
        : async (ctx, m) => {
            const gif = m.mime === 'image/gif'
            if (gif && net !== 'facebook' && net !== 'twitter')
              throw new ApiError(`${name} takes no GIF in a reply through Zernio.`, 400)
            const url = await upload(ctx, m, `reply|${m.id}|${crypto.randomUUID()}`)
            const attachmentType = net === 'linkedin' ? undefined : gif ? 'gif' : 'image'
            return { id: m.id, body: { attachmentUrl: url, attachmentType } }
          },
    async reply(ctx, replyRef, text, photo) {
      if (!text)
        throw new ApiError('Zernio sends no photo without words. Write a few with it.', 400)
      const to = replyTo(replyRef)
      const id = await say(
        ctx,
        `Zernio ${name} reply`,
        `/comments/${encodeURIComponent(to.id)}/replies`,
        `reply|${to.id}|${Bun.hash(text + (photo?.id ?? ''))}`,
        {
          text: net === 'instagram' ? withMention(to.user && `@${to.user}`, text) : text,
          ...(net === 'linkedin' && to.user && { mentionAuthor: true }),
          ...photo?.body,
        },
      )
      return { id }
    },

    async comment(ctx, { id, text, key }) {
      const { accountId } = tokenOf(ctx)
      const body = { accountId, postId: id, text }
      return say(ctx, `Zernio ${name} comment`, '/comments', key, body)
    },

    removeReply: removeComment,

    // Threads lets no app like a reply.
    like:
      net === 'threads'
        ? undefined
        : async (ctx, { id }, on) => {
            await call(ctx, `Zernio ${name} like`, 'PATCH', `/comments/${encodeURIComponent(id)}`, {
              body: { liked: on },
            })
          },

    hide:
      net === 'linkedin'
        ? undefined
        : (ctx, { id }, on) =>
            call(ctx, `Zernio ${name} hide`, 'PATCH', `/comments/${encodeURIComponent(id)}`, {
              body: { hidden: on },
            }),

    // The newest count of the last week: Zernio keeps one a day.
    async followers(ctx) {
      const { data } = await call(ctx, 'Zernio followers', 'GET', '/metrics/accounts', {
        query: {
          accountId: tokenOf(ctx).accountId,
          metrics: 'followers',
          granularity: 'day',
          fromDate: new Date(Date.now() - 7 * 86400_000).toISOString().slice(0, 10),
          toDate: new Date().toISOString().slice(0, 10),
        },
      })
      return data
        ?.filter((r: any) => r.metrics?.followers != null)
        .toSorted((a: any, b: any) => a.date.localeCompare(b.date))
        .at(-1)?.metrics.followers
    },

    online:
      net === 'instagram'
        ? async (ctx) => {
            const { data } = await call(ctx, 'Zernio insights', 'GET', '/metrics/insights', {
              query: {
                accountId: tokenOf(ctx).accountId,
                metrics: 'online_followers',
                granularity: 'day',
                groupBy: 'hour',
              },
            })
            // As Instagram tells them: hours of a day in California.
            return (data ?? []).flatMap(({ date, dimension, metrics }: any) =>
              metrics?.online_followers == null
                ? []
                : {
                    at: fromZoned(date, `${dimension.padStart(2, '0')}:00`, 'America/Los_Angeles'),
                    count: metrics.online_followers,
                  },
            )
          }
        : undefined,

    invites:
      net === 'instagram'
        ? {
            async open(ctx) {
              const r = await call(ctx, 'Zernio invites', 'GET', invitesOf(ctx), {
                query: { limit: '50' },
              })
              const list = r.data.map((x: any) => ({
                id: x.mediaId,
                by: x.mediaOwnerUsername,
                text: x.caption,
                file: x.mediaUrl,
              }))
              return { list, all: !r.pagination.hasMore }
            },
            answer: (ctx, id, yes) =>
              call(ctx, 'Zernio invite', 'POST', `${invitesOf(ctx)}/${id}/responses`, {
                body: { action: yes ? 'accept' : 'decline' },
              }),
          }
        : undefined,

    joined:
      net === 'instagram'
        ? async (ctx, id) => {
            const path = `/accounts/${tokenOf(ctx).accountId}/posts/${id}/collaborators`
            const { data } = await call(ctx, 'Zernio collaborators', 'GET', path)
            return data.map((x: any) => ({ name: x.username ?? '', yes: accepted(x.inviteStatus) }))
          }
        : undefined,

    audience:
      net === 'instagram' || net === 'tiktok'
        ? async (ctx) => {
            const { data = [] } = await call(ctx, 'Zernio insights', 'GET', '/metrics/insights', {
              query: {
                accountId: tokenOf(ctx).accountId,
                groupBy: 'demographic',
                breakdown: TRAITS.join(),
              },
            })
            // Counts, or on TikTok shares of one.
            const of = (m: any) => m?.follower_demographics ?? Object.values(m ?? {})[0] ?? 0
            return Object.fromEntries(
              TRAITS.map((k) => [
                k,
                data
                  .filter((x: any) => x.breakdown === k)
                  .map((x: any) => [x.dimension, of(x.metrics)]),
              ]),
            ) as Audience
          }
        : undefined,

    found: onGoogle ? found : undefined,

    async metrics(ctx, ids) {
      const out: Record<string, Metrics> = {}
      try {
        for (let i = 0; i < ids.length; i += 100) {
          const r = await call(ctx, 'Zernio analytics', 'GET', '/metrics/posts', {
            query: { platformPostId: ids.slice(i, i + 100).join(','), limit: '100' },
          })
          for (const row of r.data ?? []) {
            // Not read yet: no numbers rather than zeros that look fresh.
            if (!row.platformPostId || row.syncStatus !== 'synced') continue
            const m = row.metrics ?? {}
            out[row.platformPostId] = {
              impressions: m.impressions ?? m.views ?? 0,
              likes: m.likes ?? 0,
              reposts: m.reposts ?? m.shares ?? 0,
              replies: m.comments ?? 0,
              saves: m.saves ?? 0,
              clicks: m.clicks ?? 0,
              ...(m.averageWatchTime && {
                watchedSeconds: m.averageWatchTime / 1000,
                skippedPercent: m.skipRate ?? undefined,
              }),
            }
          }
          // The numbers it has are old ones.
          const off = r.meta?.analyticsOff?.[0]
          if (off) throw new SetupError(OFF_ON_X[off.code] ?? off.message)
        }
      } catch (e) {
        throw new PartlyRead(out, e)
      }
      return out
    },
    ...(noInbox && {
      fetchReplies: undefined,
      reply: undefined,
      replyPhoto: undefined,
      removeReply: undefined,
      comment: undefined,
      like: undefined,
      hide: undefined,
    }),
    ...(onGoogle && {
      ...reviews,
      replyPhoto: undefined,
      comment: undefined,
      like: undefined,
      hide: undefined,
      followers: undefined,
      metrics: undefined,
    }),
  }
}

/** Zernio looks up the companies a LinkedIn post names by the address of their page. */
const tagged = (text: string, companies: Company[] = []) =>
  byCompany(text, companies)
    .map(({ text: t, company: c }) =>
      !c
        ? t
        : isNumber(c.page)
          ? `@[${t}](urn:li:organization:${c.page})`
          : `@[https://www.linkedin.com/company/${c.page}]`,
    )
    .join('')

const COUNTED: Record<keyof Found['counts'], string[]> = {
  seen: ['DESKTOP_MAPS', 'DESKTOP_SEARCH', 'MOBILE_MAPS', 'MOBILE_SEARCH'].map(
    (x) => `BUSINESS_IMPRESSIONS_${x}`,
  ),
  directions: ['BUSINESS_DIRECTION_REQUESTS'],
  calls: ['CALL_CLICKS'],
  website: ['WEBSITE_CLICKS'],
  bookings: ['BUSINESS_BOOKINGS'],
  orders: ['BUSINESS_FOOD_ORDERS'],
  menu: ['BUSINESS_FOOD_MENU_CLICKS'],
}
/** How people find a business on Google, which tells it up to three days late. */
async function found(ctx: PlatformCtx): Promise<Found> {
  const day = (ago: number) => new Date(Date.now() - ago * 86400_000).toISOString().slice(0, 10)
  const ask = (query: Record<string, string | undefined>) =>
    call(ctx, 'Zernio insights', 'GET', '/metrics/insights', {
      query: { accountId: tokenOf(ctx).accountId, ...query },
    })
  const { data = [] } = await ask({
    metrics: Object.values(COUNTED).flat().join(),
    granularity: 'day',
    fromDate: day(62),
    toDate: day(3),
  })
  const sum = (names: string[], now: boolean) =>
    data
      .filter((r: any) => r.date >= day(32) === now)
      .reduce((n: number, r: any) => n + names.reduce((m, k) => m + (r.metrics[k] ?? 0), 0), 0)
  const searches: Found['searches'] = []
  // Each page of 100 has an order of its own.
  let cursor: string | undefined
  for (let page = 0; page < 10; page++) {
    const r = await ask({ groupBy: 'keyword', cursor })
    for (const { dimension, metrics: m } of r.data ?? [])
      searches.push({
        words: dimension,
        count: m.impressions ?? m.impressions_threshold ?? 0,
        under: m.impressions == null,
      })
    cursor = r.pagination?.nextCursor
    if (!cursor) break
  }
  return {
    until: day(3),
    counts: Object.fromEntries(
      Object.entries(COUNTED).map(([k, names]) => [k, [sum(names, true), sum(names, false)]]),
    ) as Found['counts'],
    searches: searches
      .toSorted((a, b) => Number(a.under) - Number(b.under) || b.count - a.count)
      .slice(0, 10),
  }
}

export const ZERNIO_PLATFORMS: Platform[] = [
  // The media limits are Zernio's own, where they are lower than the network's.
  through('twitter', {
    media: { maxVideoBytes: 512_000_000, mixed: false, gifAlone: true },
  }),
  through('facebook', {}),
  through('instagram', {
    noRemove: 'Instagram does not let Zernio delete posts. Delete it in the Instagram app.',
    // Instagram takes only JPEG photos: others go as JPEG copies.
    media: { imageTypes: ['image/jpeg'], maxImageBytes: 8_000_000 },
  }),
  // A WebP photo may fail there.
  through('threads', {
    media: { imageTypes: ['image/jpeg', 'image/png'] },
  }),
  through('linkedin', { media: { maxImageBytes: 8_000_000 } }),
  through('tiktok', {
    noRemove: 'TikTok lets no app delete posts. Delete it in the TikTok app.',
  }),
  through('pinterest', {}),
  through('googlebusiness', {}),
]
