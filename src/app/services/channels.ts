import { and, count, eq, gte, inArray, isNotNull, like, ne, notInArray, sql } from 'drizzle-orm'

import type { Actor } from '../../core/auth/provider'
import { newToken } from '../../core/auth/tokens'
import { errMsg, Unreached, UserError } from '../../core/errors'
import type { Instance } from '../../core/instance'
import { fetchPublic, followPublic, PrivateAddress } from '../../core/public-fetch'
import { settings as settingsTable } from '../../core/schema'
import { LONGEST_WAIT_MS, shift } from '../../core/time'
import { andList, clean, shown } from '../../core/words'
import {
  type Account,
  ApiError,
  AuthExpiredError,
  type Feature,
  FEATURES,
  type KeyField,
  type Media,
  OtherServerError,
  type Place,
  type Platform,
  platform,
  type PlatformCtx,
  platformFor,
  PLATFORMS,
  said,
  SetupError,
} from '../platforms'
import { reachable } from '../platforms/meta'
import { streamForm } from '../platforms/stream-form'
import { profileOf } from '../profile-link'
import { channels, type ChannelStatus, inbox, metrics, posts, postTargets } from '../schema'
import { changeSlots, isSlot, zoneName } from '../time'
import { leadsTo } from './counted-links'
import { asker, linksPage, tz } from './settings'
import * as takedown from './takedown'

export type { ChannelStatus }
type Row = typeof channels.$inferSelect

const keysName = (id: string) => `channel:${id}:keys`
const tokenName = (id: string) => `channel:${id}:token`
const appKeysName = (app: string) => `app:${app}:keys`

/** The channel, or undefined when there is none (removed, or never there). */
export const find = (inst: Instance, id: string) =>
  inst.db.select().from(channels).where(eq(channels.id, id)).get()

export const exists = (inst: Instance, id: string) => !!find(inst, id)

export function row(inst: Instance, id: string): Row {
  const r = find(inst, id)
  if (!r) throw new UserError(`Unknown channel: ${id}`, 'NOT_FOUND')
  return r
}

/** The platform a channel posts to. */
export const platformOf = (inst: Instance, id: string) => platform(row(inst, id).platform)

/** Every channel, in platform order, then in the order they were added. */
export function all(inst: Instance): Row[] {
  const order = (r: Row) => PLATFORMS.findIndex((p) => p.id === r.platform)
  return inst.db
    .select()
    .from(channels)
    .orderBy(sql`rowid`)
    .all()
    .toSorted((a, b) => order(a) - order(b))
}

/** Accounts on the same platform to a person: Instagram is one, however it signs in. */
const alike = (rows: Row[], r: Row) =>
  rows.filter((x) => platform(x.platform).name === platform(r.platform).name)

/**
 * `pick` of each account, numbered when another account of the same platform has the same one:
 * two Discord webhooks both named "Wingpost" are "Wingpost 1" and "Wingpost 2".
 */
function numbered(rows: Row[], pick: (r: Row) => string | null): Map<string, string | null> {
  const out = new Map<string, string | null>()
  for (const r of rows) {
    const same = alike(rows, r)
    const v = pick(r)
    const twin = v !== null && same.some((x) => x !== r && pick(x) === v)
    out.set(r.id, twin ? `${v} ${same.indexOf(r) + 1}` : v)
  }
  return out
}

/** "X" while it is the only X account, else "X (@handle)". */
function labels(rows: Row[]): Map<string, string> {
  const who = numbered(rows, (r) => r.accountHandle ?? r.accountName)
  const out = new Map<string, string>()
  for (const r of rows) {
    const { name, named } = platform(r.platform)
    const same = alike(rows, r)
    if (named && r.accountName) {
      out.set(r.id, r.accountName)
      continue
    }
    out.set(
      r.id,
      same.length === 1 ? name : `${name} (${who.get(r.id) ?? `account ${same.indexOf(r) + 1}`})`,
    )
  }
  return out
}

/** The account names shown beside a platform tile, numbered where two are the same. */
const accountNames = (rows: Row[]) => numbered(rows, (r) => r.accountName)

/** A removed channel, by its platform: "X (removed)". */
function removedName(id: string) {
  try {
    return `${platform(id.replace(/-\d+$/, '')).name} (removed)`
  } catch {
    return id
  }
}

/** How people see a channel in lists and the activity log. */
export const nameOf = (inst: Instance, id: string) => namesOf(inst, [id])[0]

/** nameOf for several channels, reading them once. */
export function namesOf(inst: Instance, ids: string[]): string[] {
  const names = labels(all(inst))
  return ids.map((id) => names.get(id) ?? removedName(id))
}

/** `msg` with its channel's name in front, unless it says it already (“X post failed”). */
export const line = (name: string, msg: string) =>
  msg.startsWith(`${name} `) || msg.startsWith(`${name}: `) ? msg : `${name}: ${msg}`

const isApp = (r: Row, f: KeyField) => !!f.app && !!r.appId
/** The app's keys (shared by its accounts) with this account's own on top. */
const keysOf = (inst: Instance, r: Row): Record<string, string> => ({
  ...(r.appId ? inst.secrets.get<Record<string, string>>(appKeysName(r.appId)) : {}),
  ...inst.secrets.get<Record<string, string>>(keysName(r.id)),
  ...typedOf(inst).get(r.id),
})
/** Passwords (`once`) by channel, from when they are typed until they were tried. */
const typed = new WeakMap<Instance, Map<string, Record<string, string>>>()
const typedOf = (inst: Instance) => typed.getOrInsertComputed(inst, () => new Map())
const tokenOf = (inst: Instance, id: string) => inst.secrets.get<any>(tokenName(id))

function hasKeys(p: Platform, keys: Record<string, string>, token?: unknown) {
  return p.fields.every(
    (f) => f.optional || (f.once && token) || (keys[f.key] ?? '').trim().length > 0,
  )
}
/** Signed in on the platform's page (OAuth), rather than with pasted keys. */
const signedIn = (p: Platform, token: unknown) => p.oauth && !!token

function computeStatus(
  inst: Instance,
  p: Platform,
  r: Row,
  keys = keysOf(inst, r),
  token = tokenOf(inst, r.id),
): ChannelStatus {
  if (!r.enabled) return 'off'
  if (r.status === 'expired') return 'expired'
  if (!hasKeys(p, keys, token)) return 'need'
  if (p.oauth && !token) return 'need'
  return r.status === 'ok' ? 'ok' : 'ready'
}

/** What Settings › Channels shows for the account: off, need (keys or sign-in missing), ready, ok, expired. */
export const statusOf = (inst: Instance, r: Row) => computeStatus(inst, platform(r.platform), r)

type StatusExtra = Partial<
  Pick<Row, 'accountName' | 'accountHandle' | 'accountId' | 'lastError' | 'lastTestAt'>
>
function setStatus(inst: Instance, id: string, status: ChannelStatus, extra: StatusExtra = {}) {
  if (status === 'ok' && row(inst, id).status !== 'ok') takedown.signedIn(inst, id)
  inst.db
    .update(channels)
    .set({ ...extra, status, updatedAt: inst.now() })
    .where(eq(channels.id, id))
    .run()
}

/** Another channel of this platform connected as `accountId` (a disconnected one keeps its id but is free). */
const twinOf = (
  inst: Instance,
  id: string,
  accountId: string | undefined,
  on = row(inst, id).platform,
) =>
  accountId
    ? inst.db
        .select({ id: channels.id })
        .from(channels)
        .where(
          and(
            eq(channels.platform, on),
            eq(channels.accountId, accountId),
            isNotNull(channels.accountName),
            ne(channels.id, id),
          ),
        )
        .get()
    : undefined

/** The account is already another channel's. */
class TwinError extends UserError {}

/** `keep` saves the sign-in, once it is known not to be another channel's. */
async function connectedAs(inst: Instance, id: string, acc: Account, keep?: () => void) {
  // The same account twice would get every post twice. The platform's page often is still signed
  // in as the first one.
  const twin = twinOf(inst, id, acc.id)
  if (twin) {
    // Keys pasted name the account themselves; a sign-in takes whoever is signed in there.
    const p = platformOf(inst, id)
    if (p.named)
      throw new TwinError(`${nameOf(inst, twin.id)} is already there. Give this one another name.`)
    // A login that manages several Pages hands over only the ones ticked in its dialog.
    const how = p.addAnother
      ? p.addAnother
      : p.choose
        ? `connect again and tick another Page in ${p.name}'s dialog`
        : p.oauth
          ? `sign out of it on ${p.name} first`
          : `use that account's own keys`
    throw new TwinError(
      `${nameOf(inst, twin.id)} is already connected as ${acc.handle ?? acc.name}. To add another account, ${how}.`,
    )
  }
  // All or nothing: a new sign-in beside the old account's name would post as the wrong one.
  inst.db.transaction(() => {
    keep?.()
    // Now another account: what the old one was sent and said is not this one's to answer.
    const was = row(inst, id).accountId
    if (was && was !== acc.id) {
      inst.db.delete(inbox).where(eq(inbox.channelId, id)).run()
      // The picture too: the new one may not download, and the old face must not stay.
      for (const k of [
        'inbox:last',
        'inbox:since',
        'watched',
        'inbox:quiet',
        'memo',
        'picture',
        'held',
        'place',
        'online',
        'audience',
        'found',
      ])
        inst.settings.delete(`${k}:${id}`)
      inst.settings.set(`account:since:${id}`, +inst.now())
    }
    // Signed in again: an old failure, or a wait it asked for (X credits used up), no longer holds.
    for (const k of ['inbox:error', 'inbox:bad', 'inbox:invites', 'analytics:error', 'rest'])
      inst.settings.delete(`${k}:${id}`)
    // X credits belong to the app: the other accounts on it may read again too.
    const app = row(inst, id).appId
    if (app) for (const r of all(inst)) if (r.appId === app) inst.settings.delete(`rest:${r.id}`)
    setSpent(inst, row(inst, id), null)
    writeAccount(inst, id, acc)
    setStatus(inst, id, 'ok', { accountId: acc.id, lastError: null, lastTestAt: inst.now() })
  })
  // It may take more than before, or less: its scheduled posts say so at once.
  inst.jobs.runNow('posts.ahead')
  // Who its followers are and when they are online, or how people find the business.
  const p = platformOf(inst, id)
  if (p.online || p.audience || p.found) inst.jobs.runNow('followers')
  // Only now, after the account is written: until then another test of the same account, or a
  // reply check of the old one, would still find the old account here.
  await savePicture(inst, id, acc)
}

/** What the account is called and may post. */
function writeAccount(inst: Instance, id: string, acc: Account) {
  if (!acc.keepLimits) {
    if (acc.limit) inst.settings.set(`limit:${id}`, acc.limit)
    else inst.settings.delete(`limit:${id}`)
    const media = Object.fromEntries(Object.entries(acc.media ?? {}).filter(([, v]) => v))
    if (Object.keys(media).length) inst.settings.set(`media:${id}`, media)
    else inst.settings.delete(`media:${id}`)
  }
  inst.db
    .update(channels)
    .set({ accountName: acc.name, accountHandle: acc.handle ?? null, updatedAt: inst.now() })
    .where(eq(channels.id, id))
    .run()
  if (acc.held) inst.settings.set(`held:${id}`, acc.held)
  else if (acc.held === null) inst.settings.delete(`held:${id}`)
}

/** The place put on every post of this channel. */
const placeOn = (inst: Instance, id: string) => inst.settings.get<Place | null>(`place:${id}`, null)

/** Why fewer people see what this account posts, as its platform says. */
export const heldBack = (inst: Instance, id: string) =>
  inst.settings.get<string | null>(`held:${id}`, null)

/**
 * A small copy of the account's profile picture, so previews look like the real post. Kept in the
 * database (a few KB), so backups have it. Never stops a connection.
 */
async function savePicture(inst: Instance, id: string, acc: Account) {
  const from = acc.picture
  if (!from) return inst.settings.delete(`picture:${id}`)
  try {
    const got =
      typeof from !== 'string'
        ? from
        : await Promise.race([
            fetchPublic(inst, from, 5_000_000),
            Bun.sleep(10_000).then(() => Promise.reject(new Error('Timed out.'))),
          ])
    // A small picture: never one that would take a lot of memory to open.
    const webp = await new Bun.Image(await got.bytes(), { maxPixels: 16_000_000 })
      .resize(96, 96, { fit: 'inside', withoutEnlargement: true })
      .webp({ quality: 80 })
      .bytes()
    const data = Buffer.from(webp).toString('base64')
    // Moved to another account meanwhile: not this face.
    if (find(inst, id)?.accountId !== acc.id) return
    inst.settings.set(`picture:${id}`, { v: Bun.hash(data).toString(36), data })
  } catch (e) {
    inst.log.warn(`[${id}] profile picture`, errMsg(e))
  }
}

type Picture = { v: string; data: string }
/** The stored profile picture as WebP bytes, or null. */
export function picture(inst: Instance, id: string) {
  const p = inst.settings.get<Picture | null>(`picture:${id}`, null)
  return p && Buffer.from(p.data, 'base64')
}

/** Characters per post and per reply or comment, and the files it takes, on this account (its server may differ). */
export function limitsOf(
  inst: Instance,
  r: Row,
  as?: 'story' | 'carousel',
  post: { asArticle?: boolean } = {},
) {
  const plain = platform(r.platform)
  const p = platformFor(r.platform, post)
  const own = inst.settings.get(`limit:${r.id}`, plain.limit)
  const theirs = inst.settings.get<Partial<Media>>(`media:${r.id}`, {})
  // What an account may have more of is posts.
  const media: Media = p === plain ? { ...p.media, ...theirs } : p.media
  return {
    limit: p === plain ? own : p.limit,
    commentLimit: p.commentLimit ?? own,
    media: (as && p[as]) || media,
  }
}

/** Features of a channel that need optional permissions, and whether the user wants them. */
function features(inst: Instance, r: Row): Partial<Record<Feature, boolean>> {
  const saved = inst.settings.get<Partial<Record<Feature, boolean>>>(`features:${r.id}`, {})
  const out: Partial<Record<Feature, boolean>> = {}
  for (const x of platform(r.platform).permissions)
    if (x.need === 'optional' && x.feature) out[x.feature] = saved[x.feature] ?? !x.offAtFirst
  return out
}

/** The permissions to ask for; each once, as two features can need the same one. */
const scopesOf = (p: Platform, want?: Partial<Record<Feature, boolean>>) => [
  ...new Set(
    p.permissions
      .filter(
        (x) =>
          x.need === 'required' ||
          (x.need === 'optional' && (!x.feature || !want || want[x.feature])),
      )
      .map((x) => x.id),
  ),
]
const scopesFor = (inst: Instance, r: Row) => scopesOf(platform(r.platform), features(inst, r))

/**
 * Whether a feature can run on a channel: the user wants it and the platform granted what it needs.
 * Features that need no extra permission on a platform are always on.
 */
function featureOn(inst: Instance, r: Row, f: Feature): boolean {
  const p = platform(r.platform)
  const needs = p.permissions.filter((x) => x.need === 'optional' && x.feature === f)
  if (!needs.length) return true
  if (features(inst, r)[f] === false) return false
  const granted = p.granted?.(ctxOf(inst, r))
  return !granted || needs.every((x) => granted.includes(x.id))
}

/** Its platform counts what a post gets, and tells this app. */
export function hasNumbers(inst: Instance, r: Row): boolean {
  const p = platform(r.platform)
  return !!p.metrics && p.tellsNumbers?.(ctxOf(inst, r)) !== false
}

/** Permissions every post needs that the platform says were not granted (asked for, then unticked). */
export function notGranted(inst: Instance, r: Row): string[] {
  const p = platform(r.platform)
  const ctx = ctxOf(inst, r)
  const granted = ctx.token ? p.granted?.(ctx) : undefined
  if (!granted) return []
  return p.permissions
    .filter((x) => x.need === 'required' && ctx.scopes.includes(x.id) && !granted.includes(x.id))
    .map((x) => x.label)
}

/** The person turned the feature off for this channel (not: the platform did not grant it). */
export function turnedOff(inst: Instance, id: string, f: Feature): boolean {
  const r = find(inst, id)
  return !!r && features(inst, r)[f] === false
}

export function setFeature(inst: Instance, id: string, f: Feature, on: boolean) {
  if (!(f in features(inst, row(inst, id))))
    throw new UserError(`${nameOf(inst, id)} has no ${f} setting`)
  inst.settings.set(`features:${id}`, { ...inst.settings.get(`features:${id}`, {}), [f]: on })
  return describe(inst, id)
}

/** Fetch for platforms. A form streams its files from disk. */
const quiet =
  (f: typeof fetch): typeof fetch =>
  // @ts-expect-error Bun's fetch type also has preconnect(), which platforms never use.
  async (input, init) => {
    if (init?.body instanceof FormData) {
      const form = streamForm(init.body)
      const headers = new Headers(init.headers)
      for (const [k, v] of Object.entries(form.headers)) headers.set(k, v)
      init = { ...init, body: form.body, headers }
    }
    try {
      return await f(input, init)
    } catch (e) {
      // A network error keeps the address it tried, which can hold a key (Telegram's bot token,
      // Discord's webhook). Bun makes some of these fixed in place: clear them, so the real error
      // (and its code) stays.
      if (e && typeof e === 'object' && !Reflect.deleteProperty(e, 'path'))
        Reflect.set(e, 'path', undefined)
      throw e
    }
  }

/** The sign-in each context started with: when the channel's token and keys were saved. */
const started = new WeakMap<PlatformCtx, { id: string; signIn: string; gen: number; at: Date }>()
/**
 * Counts the times someone gave the channel other keys, disconnected it, or signed it in or
 * switched it to an account: a Test that started before then signs in an account no longer wanted.
 */
const genOf = (inst: Instance, id: string) => inst.settings.get(`gen:${id}`, 0)
const bump = (inst: Instance, id: string) => inst.settings.set(`gen:${id}`, genOf(inst, id) + 1)
const signInOf = (inst: Instance, id: string) => {
  const r = find(inst, id)
  const names = [tokenName(id), keysName(id), ...(r?.appId ? [appKeysName(r.appId)] : [])]
  return r ? names.map((n) => +(inst.secrets.updatedAt(n) ?? 0)).join() : ''
}
/** Since `ctx` was made, the channel was signed in again, got other keys, or was removed. */
const replaced = (inst: Instance, ctx: PlatformCtx) => {
  const s = started.get(ctx)!
  return signInOf(inst, s.id) !== s.signIn
}
/** Since the Test or sign-in `ctx` is for began, someone changed the account: what it finds is not wanted. */
const outdated = (inst: Instance, ctx: PlatformCtx) => {
  const s = started.get(ctx)!
  return genOf(inst, s.id) !== s.gen
}

/** Since `ctx` was made, the channel was removed, or a Test or sign-in answered: a failure from before is old news. */
export const testedSince = (inst: Instance, ctx: PlatformCtx) => {
  const s = started.get(ctx)!
  const r = find(inst, s.id)
  return !r || (!!r.lastTestAt && r.lastTestAt > s.at)
}

/**
 * What a platform call needs. `signIn`: the call signs the channel in (Test, Connect), so its token
 * is kept whatever happened meanwhile; any other call never writes over a sign-in made meanwhile.
 */
export function ctxOf(inst: Instance, r: Row, signIn = false): PlatformCtx {
  const ctx: PlatformCtx = {
    name: platform(r.platform).name,
    keys: keysOf(inst, r),
    token: tokenOf(inst, r.id),
    scopes: scopesFor(inst, r),
    place: placeOn(inst, r.id)?.id,
    saveToken: (t) => {
      ctx.token = t
      if (signIn ? outdated(inst, ctx) : replaced(inst, ctx)) return
      inst.secrets.set(tokenName(r.id), t)
      started.set(ctx, { ...started.get(ctx)!, signIn: signInOf(inst, r.id) })
    },
    fetch: quiet(inst.fetch),
    socket: inst.socket,
    // A counted link is read where it leads to, and so not counted.
    fetchPublic: (url, max, cut) => fetchPublic(inst, leadsTo(inst, url), max, cut),
    log: (m, e) => inst.log.warn(`[${r.id}] ${m}`, e),
    wait: Bun.sleep,
    address:
      inst.baseUrl.protocol === 'https:' && reachable(inst.baseUrl)
        ? inst.url('healthz')
        : undefined,
    memo: {
      get: <T>() => inst.settings.get<T | undefined>(`memo:${r.id}`, undefined),
      // Notes on the account it started with are not another account's.
      set: (v) => !replaced(inst, ctx) && inst.settings.set(`memo:${r.id}`, v),
    },
  }
  started.set(ctx, {
    id: r.id,
    signIn: signInOf(inst, r.id),
    gen: genOf(inst, r.id),
    at: inst.now(),
  })
  return ctx
}
export const ctxFor = (inst: Instance, id: string, signIn = false) =>
  ctxOf(inst, row(inst, id), signIn)
/** The channel a context is for. */
export const channelOf = (ctx: PlatformCtx) => started.get(ctx)!.id

/** The platform takes no callback URL on this server, which is not on https. */
function pastesBack(inst: Instance, p: Platform) {
  const u = inst.baseUrl
  if (!p.httpsCallback || u.protocol === 'https:') return false
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname)
  return p.httpsCallback === 'always' || !loopback
}

/**
 * Where the platform sends people once they signed in. One per platform: every app and account of
 * it signs in through it. Where it takes none on this server, an address that leads nowhere (no one
 * can own a .test name): the person copies it from the browser, with the code in it, and pastes it.
 */
function callbackUrl(inst: Instance, p: Platform) {
  const path = `oauth/${p.id}/callback`
  if (!pastesBack(inst, p)) {
    const u = new URL(inst.url(path))
    // The same server by another name. The callback there passes the person on to the public URL.
    if (p.noLocalhost && u.hostname === 'localhost') u.hostname = '127.0.0.1'
    return u.href
  }
  return `${p.httpsCallback === 'always' ? 'https://wingpost.test' : 'http://localhost'}/${path}`
}

const pictureLink = (inst: Instance, id: string) => {
  const v = inst.settings.get<Picture | null>(`picture:${id}`, null)?.v
  return v ? `picture/${id}?v=${v}` : null
}

/** What only some platforms have. Most are options of a post, by the same name there. */
const HAS = [
  'story',
  'carousel',
  'covers',
  'subtitles',
  'paid',
  'brands',
  'collaborators',
  'tags',
  'trial',
  'reelsOnly',
  'commentPrompt',
  'igStory',
  'storyText',
  'playlist',
  'board',
  'category',
  'newsletter',
  'button',
  'event',
  'music',
  'sound',
  'topic',
  'background',
  'repost',
  'pin',
  'warning',
  'sensitive',
  'silent',
  'noCard',
  'textAbove',
  'finish',
  'bioLink',
  'original',
  'summary',
  'ping',
  'people',
  'profile',
  'filesOn',
  'hide',
  'newPosts',
  'compare',
  'watch',
] as const

/** A comment can still go under a post that is out without one. */
export const lateComment = (p: Platform) =>
  p.firstComment && !p.byHand && (!p.commentsWithPost || !!p.comment)

/** A comment can go under a post there once it has enough likes. */
export const countsLikes = (inst: Instance, r: Row) =>
  lateComment(platform(r.platform)) && hasNumbers(inst, r) && featureOn(inst, r, 'analytics')

/**
 * Comments there can be answered by themselves. Not where an answer costs up to $0.20 (X), nor on
 * Google, where people write about the place and not about a post.
 */
export const answersWords = (inst: Instance, r: Row) => {
  const p = platform(r.platform)
  const can = !!p.fetchReplies && !!p.reply && !p.linkCost && p.look !== 'google'
  return can && featureOn(inst, r, 'inbox')
}

/** What a post there may be. */
function takes(inst: Instance, r: Row, post: { asArticle?: boolean } = {}) {
  const p = platformFor(r.platform, post)
  return {
    /** The platform whose posts it looks like, for the preview. */
    look: p.look ?? p.id,
    ...limitsOf(inst, r, undefined, post),
    /** How long a post of words only may be, where that is longer. */
    longText: p.longText ?? null,
    photoText: p.photoText ?? null,
    threads: p.threads,
    /** Who can reply can be limited to these, or null: it cannot. */
    replyFrom: p.replyFrom ?? null,
    linkCost: p.linkCost ?? null,
    /** What it labels as made with AI, or null: nothing. */
    ai: p.ai ?? null,
    /** The words of a post can be changed once it is out. */
    edits: !!p.edit,
    editLimit: p.editLimit ?? null,
    /** What a poll may hold there, or null: it has none. */
    poll: p.poll ? { ...p.poll, votes: !!p.votes } : null,
    ...(Object.fromEntries(HAS.map((k) => [k, !!p[k]])) as Record<(typeof HAS)[number], boolean>),
  }
}

/** What every screen needs about a channel. */
function summary(
  inst: Instance,
  r: Row,
  name: string,
  accountName: string | null,
  status: ChannelStatus,
) {
  const p = platform(r.platform)
  return {
    id: r.id,
    platform: p.id,
    name,
    // Several reminders are told apart by the first letter of the place.
    short: (p.named && r.accountName?.match(/^./u)?.[0].toUpperCase()) || p.short,
    enabled: r.enabled,
    status,
    /** Why the last connection test failed, until one works. */
    lastError: r.lastError,
    held: heldBack(inst, r.id),
    /** The place each post is given, by its name. */
    place: placeOn(inst, r.id)?.name ?? null,
    /** When its sign-in runs out, if it cannot be renewed (LinkedIn): reconnect it before then. */
    signInEnds: p.signInEnds?.(ctxOf(inst, r)) ?? null,
    ...takes(inst, r),
    /** The same of an article, where a post can go out as one (X). */
    asArticle: p.asArticle ? takes(inst, r, { asArticle: true }) : null,
    /** How to write longer posts here, until it can. */
    longer: inst.settings.get(`limit:${r.id}`, 0) ? null : (p.longer ?? null),
    /** The person posts there, once reminded. */
    byHand: !!p.byHand,
    firstComment: p.firstComment,
    lateComment: lateComment(p),
    likedComment: countsLikes(inst, r),
    likesCost: p.likesCost ?? null,
    wordAnswer: answersWords(inst, r),
    /** How often its comments are looked for, in minutes; 0 is never. */
    looksEvery: p.fetchReplies ? inboxEvery(inst, r) : 0,
    /** A post can be deleted there by itself some time after it is out. */
    removeAfter: !!p.remove,
    companies: p.companies ?? null,
    /** Its posts are on the links page, while that is on. */
    bioLink: !!p.bioLink && linksPage(inst).on,
    /** Its account can be shown there. */
    hasProfile: !!profile(r),
    /** Analytics shows numbers: the platform has them (Telegram and Discord do not) and it is on. */
    metrics: hasNumbers(inst, r) && featureOn(inst, r, 'analytics'),
    visibility: p.visibility ?? null,
    storyMetrics: !!p.storyMetrics && featureOn(inst, r, 'analytics'),
    igStory: !!p.igStory && featureOn(inst, r, 'story'),
    /** Posts made elsewhere can be brought in, and what reading them costs. */
    brings: p.posts ? { cost: p.postsCost ?? null } : null,
    /** Replies can come into the Inbox: the platform has them and the Inbox is on and granted. */
    replies: !!p.fetchReplies && featureOn(inst, r, 'inbox'),
    /** People can comment there, whether that is read here or not. */
    comments: !!p.fetchReplies,
    /** Why the last check for replies failed, until one works. */
    inboxError: inst.settings.get<string | null>(`inbox:error:${r.id}`, null),
    account: accountName ? { name: accountName, handle: r.accountHandle } : null,
    /** The account's profile picture (a link that changes with it), or null. */
    picture: pictureLink(inst, r.id),
    postingTimes: r.postingTimes,
    timezone: r.timezone,
  }
}

/** The account's own page, where anyone can look at it. */
export function profile(r: Pick<Row, 'platform' | 'accountHandle' | 'accountId'>) {
  const p = platform(r.platform)
  return profileOf(p.look ?? p.id, r.accountHandle, r.accountId)
}

export type Described = ReturnType<typeof describe>
export function describe(inst: Instance, id: string, rows = all(inst)) {
  const r = rows.find((x) => x.id === id) ?? row(inst, id)
  const p = platform(r.platform)
  const names = labels(rows)
  const ctx = ctxOf(inst, r)
  const { keys, token } = ctx
  const updated = [keysName(id), ...(r.appId ? [appKeysName(r.appId)] : [])]
    .map((n) => inst.secrets.updatedAt(n))
    .filter((d) => d !== null)
  // What the platform says was granted (undefined when it does not say).
  const granted = token ? p.granted?.(ctx) : undefined
  return {
    ...summary(
      inst,
      r,
      names.get(r.id) ?? p.name,
      accountNames(rows).get(r.id) ?? r.accountName,
      computeStatus(inst, p, r, keys, token),
    ),
    platformName: p.name,
    /** Its app keys belong to another service (Zernio). */
    appOf: p.appOf ?? null,
    about: p.about,
    hint: p.hint,
    stuck: p.stuck ?? null,
    oauth: p.oauth,
    /** Someone else can connect it with a link (see sign-in-link.ts). */
    guest: p.oauth ? !pastesBack(inst, p) : !!p.guest,
    callbackUrl: p.oauth ? callbackUrl(inst, p) : null,
    /** The callback URL leads nowhere: the person pastes where the browser ended. */
    pastesBack: pastesBack(inst, p),
    lastTestAt: r.lastTestAt,
    /** Signed in on the platform's page; false when the keys were pasted. */
    connected: signedIn(p, token),
    /** The app this account uses, and the other accounts that share it (their app keys are the same). */
    app: r.appId
      ? {
          id: r.appId,
          shared: rows
            .filter((x) => x.appId === r.appId && x.id !== r.id)
            .map((x) => names.get(x.id)!),
        }
      : null,
    // Secret values are write-only: never returned, whatever the caller's scope.
    fields: p.fields.map((f) => ({
      key: f.key,
      label: f.label,
      placeholder: f.placeholder ?? '',
      secret: f.secret,
      optional: !!f.optional,
      once: !!f.once,
      loose: !!f.loose,
      page: f.page,
      app: isApp(r, f),
      set: !!keys[f.key] || (!!f.once && !f.optional && !!token),
      value: f.secret ? null : (keys[f.key] ?? ''),
    })),
    keysUpdatedAt: updated.length ? new Date(Math.max(...updated.map((d) => d.getTime()))) : null,
    // How often to check for replies: only while the Inbox is on and granted.
    inbox:
      p.fetchReplies && featureOn(inst, r, 'inbox')
        ? {
            every: inboxEvery(inst, r),
            note: p.inboxNote ?? null,
            choices: INBOX_CHOICES,
            nextAt: inboxNextAt(inst, r),
          }
        : null,
    permissions: p.permissions.map((x) => ({
      ...x,
      feature: x.feature ?? null,
      // Only what Wingpost asked for and uses: not what to leave off, a feature that is off, or
      // what works without it.
      granted:
        granted && ctx.scopes.includes(x.id) && (x.need === 'required' || x.feature)
          ? granted.includes(x.id)
          : null,
    })),
    features: features(inst, r),
    guide: p.guide({
      baseUrl: inst.url(''),
      callbackUrl: callbackUrl(inst, p),
      scopes: ctx.scopes,
    }),
    /** Accounts this login can post as, when there is more than one (Facebook Pages). */
    // Not one another channel posts as already.
    choices: (p.choices?.(ctx) ?? []).filter(
      (c) => c.id === r.accountId || !twinOf(inst, id, c.id),
    ),
    others: others(inst, r),
    /** Its posts can say where the account's shop is. */
    hasPlace: !!p.placeOf,
    accountId: r.accountId,
  }
}

/** One that is renewed with a key that works once cannot be shared: each channel has its own. */
const sharesSignIn = (ctx: PlatformCtx) => !ctx.token?.refresh

/** Accounts the sign-in of `r` reaches that no channel posts as yet, also on other platforms (Zernio). */
function others(inst: Instance, r: Row) {
  const p = platform(r.platform)
  const ctx = ctxOf(inst, r)
  if (!sharesSignIn(ctx)) return []
  return [
    ...(p.choices?.(ctx) ?? []).map((c) => ({ ...c, platform: p.id })),
    ...(p.also?.(ctx) ?? []),
  ].filter((a) => a.id !== r.accountId && !twinOf(inst, r.id, a.id, a.platform))
}

/** Minutes between reply checks for a channel; 0 means off. */
const inboxEvery = (inst: Instance, r: Row): number =>
  inst.settings.get(`inbox:every:${r.id}`, platform(r.platform).inboxEvery ?? 5)

/** Where checks cost money, quiet checks stretch the wait up to this many minutes. */
const QUIET_MAX = 4 * 60

/**
 * Minutes until a channel's next reply check; 0 means off. Where each check costs money (X),
 * every check that finds nothing doubles the wait, up to 4 hours (or the setting, if longer). A
 * new reply, or a post there in the last day, brings it back to the setting.
 */
export function inboxWait(inst: Instance, r: Row): number {
  const every = inboxEvery(inst, r)
  const quiet = inst.settings.get(`inbox:quiet:${r.id}`, 0)
  if (!every || !platform(r.platform).inboxBackoff || !quiet) return every
  const posted = inst.db
    .select({ n: count() })
    .from(postTargets)
    .where(
      and(
        eq(postTargets.channelId, r.id),
        gte(postTargets.publishedAt, shift(inst.now(), -86400_000)),
      ),
    )
    .get()!.n
  return posted ? every : Math.min(every * 2 ** quiet, Math.max(every, QUIET_MAX))
}

/**
 * When the background check last asked this channel for replies, or 0 (never). One dated later than
 * now (the clock was ahead, then put right) counts as long ago, so the checks carry on.
 */
export function lastInboxCheck(inst: Instance, id: string): number {
  const at = inst.settings.get<number>(`inbox:last:${id}`, 0)
  return at > +inst.now() ? 1 : at
}

/**
 * When the background check next asks this channel for replies, or null (off, Inbox switched off,
 * or never asked). A channel resting after "out of credits" waits until the rest ends.
 */
function inboxNextAt(inst: Instance, r: Row): Date | null {
  const last = lastInboxCheck(inst, r.id)
  const wait = inboxWait(inst, r)
  if (!last || !wait || cannot(inst, r.id, 'inbox')) return null
  // Never in the past (the setting was just made shorter, or the server was off): then it is now.
  return new Date(Math.max(last + wait * 60_000, restEnds(inst, r.id), +inst.now()))
}

/** When background reads of a channel may start again after the platform asked them to rest. */
export function restEnds(inst: Instance, id: string): number {
  const at = inst.settings.get(`rest:${id}`, 0)
  return at > +inst.now() + LONGEST_WAIT_MS ? 0 : at
}

/** How often a channel can check for replies, in minutes; 0 is off. */
export const INBOX_CHOICES = [
  { minutes: 0, label: 'Off' },
  { minutes: 5, label: 'Every 5 minutes' },
  { minutes: 15, label: 'Every 15 minutes' },
  { minutes: 30, label: 'Every 30 minutes' },
  { minutes: 60, label: 'Every hour' },
  { minutes: 180, label: 'Every 3 hours' },
  { minutes: 720, label: 'Every 12 hours' },
  { minutes: 1440, label: 'Once a day' },
]

export function setInboxEvery(inst: Instance, id: string, minutes: number) {
  const p = platformOf(inst, id)
  if (!p.fetchReplies) throw new UserError(`${p.name} replies are not supported yet.`)
  if (!INBOX_CHOICES.some((x) => x.minutes === minutes))
    throw new UserError('Pick off, or every 5 minutes to 24 hours.')
  inst.settings.set(`inbox:every:${id}`, minutes)
  // A new pace starts now: not stretched by the quiet checks before it.
  inst.settings.delete(`inbox:quiet:${id}`)
  // Off: it will not be checked again, so the last failure would stay on screen for good.
  if (!minutes) for (const k of ['error', 'bad']) inst.settings.delete(`inbox:${k}:${id}`)
  return describe(inst, id)
}

export const list = (inst: Instance) => {
  const rows = all(inst)
  return rows.map((r) => describe(inst, r.id, rows))
}

/** Channels where each read costs money (X). */
export const paidReads = (inst: Instance) =>
  all(inst).flatMap((r) => (platform(r.platform).inboxBackoff ? [r.id] : []))

/** What every screen needs about each channel. Far cheaper than list(): `state` asks on every poll. */
export const summaries = (inst: Instance) => {
  const rows = all(inst)
  const names = labels(rows)
  const accounts = accountNames(rows)
  return rows.map((r) =>
    summary(inst, r, names.get(r.id)!, accounts.get(r.id) ?? null, statusOf(inst, r)),
  )
}

/**
 * Why a channel cannot use a feature right now, in plain words, or null when it can: it must be
 * there, on, signed in, and have the feature on and granted. Inbox syncs, replies and analytics ask this.
 */
export function cannot(inst: Instance, id: string, f: Feature): string | null {
  const r = find(inst, id)
  if (!r) return 'This account was removed from Settings › Channels.'
  const p = platform(r.platform)
  const status = computeStatus(inst, p, r)
  if (status === 'off')
    return `${nameOf(inst, id)} is turned off. Turn it on in Settings › Channels.`
  if (status === 'need')
    return `${nameOf(inst, id)} is not set up yet. Finish it in Settings › Channels.`
  if (status === 'expired') return `Reconnect ${nameOf(inst, id)} in Settings › Channels.`
  if (!featureOn(inst, r, f)) {
    const what = FEATURES[f].name
    return `${what[0].toUpperCase()}${what.slice(1)} is off for ${nameOf(inst, id)}, or ${p.name} did not grant it. Turn it on in Settings › Channels and reconnect.`
  }
  return null
}

/** The platforms to add an account on, and the apps there that a new account can share. */
export const platforms = (inst: Instance) => {
  const rows = all(inst)
  const names = labels(rows)
  return PLATFORMS.map((p) => {
    const apps = [...new Set(rows.filter((r) => sharesApps(p, r) && r.appId).map((r) => r.appId!))]
    return {
      id: p.id,
      name: p.addAs ?? p.name,
      short: p.short,
      about: p.about,
      /** Signing in takes a developer app on the platform. */
      ownApp: p.oauth && p.fields.some((f) => f.app),
      /** Its apps are another service's (Zernio), shared with that service's other platforms. */
      appOf: p.appOf ?? null,
      named: !!p.named,
      /** Null when the platform has no app keys (Bluesky, Mastodon): each account brings its own. */
      apps: p.fields.some((f) => f.app)
        ? apps.map((id) => ({
            id,
            accounts: rows
              .filter((r) => r.appId === id)
              .map((r) => r.accountHandle ?? r.accountName ?? names.get(r.id)!),
          }))
        : null,
    }
  })
}

/** How the person connects an account of a platform, for an assistant that helps them. */
export function howTo(inst: Instance, id: string) {
  const p = platform(id)
  const callback = p.oauth ? callbackUrl(inst, p) : ''
  return {
    name: p.addAs ?? p.name,
    about: p.about,
    steps: p
      .guide({ baseUrl: inst.url(''), callbackUrl: callback, scopes: scopesOf(p) })
      .map(({ title, text, link, copy }) => ({ title, text, link: link?.href, copy })),
    /** Typed in Settings › Channels, never in a chat. */
    fields: p.fields.map(
      (f) => f.label + (f.optional && !f.label.includes('(') ? ' (optional)' : ''),
    ),
    permissions: p.permissions.map(({ id, need, why }) => ({ id, need, why })),
    instead_of_a_sign_in_it_says: p.stuck,
    ...(p.oauth &&
      pastesBack(inst, p) && {
        without_https: `${p.name} takes only https addresses, and this server has none. After signing in, the browser ends on a page that does not open: its address is then pasted in Settings › Channels.`,
      }),
  }
}

/** A new account on `p` may use the app of channel `r`: the same platform, or the same service (Zernio). */
const sharesApps = (p: Platform, r: Row) =>
  r.platform === p.id || (!!p.appOf && platform(r.platform).appOf === p.appOf)

/** `base`, else `base-2`, `base-3`... the first one not in `used`. */
function freeId(base: string, used: Set<string>) {
  if (!used.has(base)) return base
  let n = 2
  while (used.has(`${base}-${n}`)) n++
  return `${base}-${n}`
}

/** Settings kept per channel id. */
const PER_CHANNEL = [
  'features',
  'limit',
  'media',
  'held',
  'place',
  'inbox:every',
  'inbox:quiet',
  'inbox:last',
  'inbox:since',
  'inbox:error',
  'inbox:bad',
  'inbox:invites',
  'analytics:error',
  'online',
  'audience',
  'found',
  'compared',
  'rest',
  'renew:warned',
  'picture',
  'memo',
  'account:since',
  'gen',
  'link',
]

/**
 * Adds an account on a platform. On a platform with app keys it uses app `appId`, or a new app
 * when none is given. Ids are never used twice, so old posts never show another account.
 */
export function add(inst: Instance, platformId: string, appId?: string | null) {
  const p = platform(platformId)
  const rows = all(inst)
  let app: string | null = null
  if (p.fields.some((f) => f.app)) {
    if (appId) {
      if (!rows.some((r) => sharesApps(p, r) && r.appId === appId))
        throw new UserError(`No such ${p.appOf ?? p.name} app`, 'NOT_FOUND')
      app = appId
    } else {
      const base = p.appOf?.toLowerCase() ?? p.id
      app = freeId(base, new Set(rows.flatMap((r) => (r.appId ? [r.appId] : []))))
      inst.secrets.delete(appKeysName(app))
    }
  }
  const used = new Set(rows.map((r) => r.id))
  for (const t of [postTargets, inbox, metrics])
    for (const { id } of inst.db.selectDistinct({ id: t.channelId }).from(t).all()) used.add(id)
  const id = freeId(p.id, used)
  forget(inst, id)
  inst.db
    .insert(channels)
    .values({ id, platform: p.id, appId: app, enabled: true, updatedAt: inst.now() })
    .run()
  return describe(inst, id)
}

/** Clears what an account id leaves behind: its own settings, keys and sign-in. */
function forget(inst: Instance, id: string) {
  for (const k of PER_CHANNEL) inst.settings.delete(`${k}:${id}`)
  // A sign-in page left open for it must not land on an account added later with this id.
  inst.db
    .delete(settingsTable)
    .where(
      and(
        like(settingsTable.key, 'oauth:%'),
        sql`json_extract(${settingsTable.value}, '$.id') = ${id}`,
      ),
    )
    .run()
  inst.secrets.delete(keysName(id))
  inst.secrets.delete(tokenName(id))
  typedOf(inst).delete(id)
}

/**
 * Removes an account: its keys, sign-in, replies and stats. Posts not out yet lose this channel
 * (one left with no channel goes back to drafts, counted in `drafted`); published posts keep it in their history.
 */
export function remove(inst: Instance, id: string) {
  const r = row(inst, id)
  const pending = inst.db
    .select({ postId: postTargets.postId, status: posts.status })
    .from(postTargets)
    .innerJoin(posts, eq(posts.id, postTargets.postId))
    .where(and(eq(postTargets.channelId, id), ne(postTargets.status, 'published')))
    .all()
  if (pending.some((x) => x.status === 'publishing'))
    throw new UserError(
      'A post is going out on this channel right now. Try again in a minute.',
      'CONFLICT',
    )
  const ids = pending.map((x) => x.postId)
  let drafted = 0
  // All or nothing: a crash part way never leaves a scheduled post with no channel.
  inst.db.transaction(() => {
    // Part of a thread is out here: what is out stays in the post's history, nothing more goes.
    inst.db
      .update(postTargets)
      .set({ status: 'published', sending: null, error: null, publishedAt: inst.now() })
      .where(
        and(
          eq(postTargets.channelId, id),
          ne(postTargets.status, 'published'),
          sql`json_array_length(${postTargets.remoteParts}) > 0`,
        ),
      )
      .run()
    inst.db
      .delete(postTargets)
      .where(and(eq(postTargets.channelId, id), ne(postTargets.status, 'published')))
      .run()
    // Nothing waits to be posted there by hand any more.
    inst.db
      .update(postTargets)
      .set({ remoteId: null })
      .where(and(eq(postTargets.channelId, id), eq(postTargets.remoteId, '')))
      .run()
    inst.db.delete(inbox).where(eq(inbox.channelId, id)).run()
    inst.db.delete(metrics).where(eq(metrics.channelId, id)).run()
    inst.db.delete(channels).where(eq(channels.id, id)).run()
    if (ids.length) {
      const left = new Set(
        inst.db
          .selectDistinct({ id: postTargets.postId })
          .from(postTargets)
          .where(inArray(postTargets.postId, ids))
          .all()
          .map((x) => x.id),
      )
      const orphans = ids.filter((x) => !left.has(x))
      for (const postId of orphans) inst.jobs.cancel(`post:${postId}`)
      drafted = pending.filter(
        (x) => !left.has(x.postId) && x.status !== 'draft' && x.status !== 'deleting',
      ).length
      if (orphans.length)
        inst.db
          .update(posts)
          .set({ status: 'draft', updatedAt: inst.now() })
          .where(
            and(inArray(posts.id, orphans), notInArray(posts.status, ['published', 'deleting'])),
          )
          .run()
      // A post now out on every channel it has left (it failed only here) is published.
      const out = inst.db
        .select({ id: postTargets.postId, at: sql<number>`max(${postTargets.publishedAt})` })
        .from(postTargets)
        .where(inArray(postTargets.postId, [...left]))
        .groupBy(postTargets.postId)
        .having(sql`sum(${postTargets.status} != 'published') = 0`)
        .all()
      for (const p of out) {
        inst.jobs.cancel(`post:${p.id}`)
        inst.db
          .update(posts)
          .set({
            status: 'published',
            publishedAt: new Date(p.at),
            failReason: null,
            updatedAt: inst.now(),
          })
          .where(and(eq(posts.id, p.id), notInArray(posts.status, ['published', 'deleting'])))
          .run()
      }
    }
    forget(inst, id)
    if (r.appId && !all(inst).some((x) => x.appId === r.appId))
      inst.secrets.delete(appKeysName(r.appId))
  })
  // A post being deleted stays so: its job finishes it with the channels it has left.
  for (const x of pending) if (x.status === 'deleting') takedown.queue(inst, x.postId)
  return { ok: true, drafted }
}

export function setEnabled(inst: Instance, id: string, enabled: boolean) {
  row(inst, id)
  inst.db.update(channels).set({ enabled, updatedAt: inst.now() }).where(eq(channels.id, id)).run()
  return describe(inst, id)
}

/**
 * Saves pasted keys, and says which changed (for Activity), never their values. Empty secret
 * fields keep their stored value. App keys go to the app, so every account on it uses them and is
 * tested again.
 */
export function saveKeys(inst: Instance, id: string, input: Record<string, string>) {
  const r = row(inst, id)
  const p = platform(r.platform)
  const changes: string[] = []
  const save = (fields: KeyField[], name: string) => {
    const cur = inst.secrets.get<Record<string, string>>(name) ?? {}
    const next: Record<string, string> = { ...cur }
    const before = changes.length
    let plainChanged = false
    for (const f of fields) {
      // Copied text may have signs nobody sees around it: bsky.app puts some around a handle.
      const v = input[f.key] === undefined ? undefined : clean(input[f.key])
      if (v === undefined || (f.secret && v === '') || (next[f.key] ?? '') === v) continue
      next[f.key] = v
      changes.push(v ? f.label : `${f.label} (cleared)`)
      if (!f.secret && !f.loose) plainChanged = true
    }
    // Saved secrets belong to the account or server they were saved for (a changed Bluesky
    // server would otherwise get the app password), so changing a plain field drops any
    // secret not sent again. A name of the person's own says nothing of where it goes.
    if (plainChanged && !p.named)
      for (const f of fields)
        if (f.secret && !input[f.key]?.trim() && next[f.key]) {
          delete next[f.key]
          changes.push(`${f.label} (removed)`)
        }
    const changed = changes.length > before
    if (changed) inst.secrets.set(name, next)
    return changed
  }
  // As typed: a password may have signs that a key never has.
  const once = p.fields.filter((f) => f.once && input[f.key])
  changes.push(...once.map((f) => f.label))
  typedOf(inst).set(id, Object.fromEntries(once.map((f) => [f.key, input[f.key]])))
  // All or nothing: the old sign-in must not stay beside keys for another server.
  inst.db.transaction(() => {
    const appChanged =
      !!r.appId &&
      save(
        p.fields.filter((f) => isApp(r, f)),
        appKeysName(r.appId),
      )
    const ownChanged =
      save(
        p.fields.filter((f) => !isApp(r, f) && !f.once),
        keysName(id),
      ) || once.length > 0
    const touched = appChanged
      ? all(inst).filter((x) => x.appId === r.appId)
      : ownChanged
        ? [r]
        : []
    for (const t of touched) {
      bump(inst, t.id)
      // Facebook keeps its sign-in: its Page token still works. One that expired stays so, as new
      // app keys don't renew it. A sign-in on another server (Mastodon) is of no use there.
      if (p.oauth && !ownChanged) {
        if (t.status === 'expired') continue
      }
      // Any other sign-in belongs to the keys it was made with. Zernio's and Telegram's is only
      // which account to post as: it stays, so the other channels on the key keep posting.
      else if (!p.choose || p.fields.some((f) => f.once)) inst.secrets.delete(tokenName(t.id))
      setStatus(inst, t.id, 'ready', {
        lastError: null,
        // The account on the server before is not the one that signs in next.
        ...(p.oauth && ownChanged && { accountName: null, accountHandle: null }),
      })
    }
  })
  return { channel: describe(inst, id), changes }
}

export async function test(inst: Instance, id: string) {
  const p = platformOf(inst, id)
  const ctx = ctxFor(inst, id, true)
  typedOf(inst).delete(id) // `ctx` has it, and it is tried once
  const changed = () => ({
    ok: false as const,
    error: 'The channel changed while this test ran. Test again.',
    channel: describe(inst, id),
  })
  try {
    const acc = await settle(inst, row(inst, id), p, ctx, await p.test(ctx))
    if (outdated(inst, ctx)) return changed()
    await connectedAs(inst, id, acc)
    // Signed in with a password, for its other rooms (Matrix) too.
    const typed = p.fields.some((f) => f.once && ctx.keys[f.key])
    const also = typed && sharesSignIn(ctx) ? namesOf(inst, await renewOthers(inst, id)) : []
    const { picture: _, ...account } = acc // a file, at times: the channel has its link
    return { ok: true as const, account, also, channel: describe(inst, id) }
  } catch (e) {
    if (outdated(inst, ctx)) return changed()
    const msg = said(e, ctx.log)
    // Another channel's account: what signed this one in goes, or every post would go out twice.
    if (e instanceof TwinError) {
      inst.secrets.delete(tokenName(id))
      if (!p.oauth) inst.secrets.delete(keysName(id))
    }
    // A refused sign-in needs one again; a test that fails another way (the platform is down)
    // leaves a sign-in known to be dead as it is.
    const expired =
      find(inst, id)?.status === 'expired' ||
      (e instanceof AuthExpiredError && signedIn(p, ctx.token))
    setStatus(inst, id, expired ? 'expired' : 'ready', {
      lastError: msg,
      lastTestAt: inst.now(),
      // Not connected as that account any more (as after Disconnect): it can connect elsewhere.
      ...(e instanceof TwinError && { accountName: null, accountHandle: null }),
    })
    return { ok: false as const, error: msg, channel: describe(inst, id) }
  }
}

/**
 * Once a day: the account may have another name, picture or limit by now. By its name its own
 * comments are told from other people's. What it says of a failing Inbox stays: a new sign-in
 * clears that, a look does not.
 */
export async function lookAgain(inst: Instance, r: Row, ctx: PlatformCtx) {
  const p = platform(r.platform)
  if (p.longer || statusOf(inst, r) !== 'ok') return
  const acc = await p.test(ctx)
  // Moved to another account meanwhile, or taken away and added again: not this one's name.
  if (acc.partial || outdated(inst, ctx) || find(inst, r.id)?.accountId !== acc.id) return
  inst.db.transaction(() => writeAccount(inst, r.id, acc))
  // None may only mean that it could not be read this time.
  if (acc.picture) await savePicture(inst, r.id, acc)
}

/**
 * Why a platform that charges (X) takes nothing more, until something works again: its credits are
 * used up. They belong to the app, so every account on it goes without.
 */
const spentKey = (r: Row) => `spent:${r.appId ?? r.id}:${r.platform}`
export const spent = (inst: Instance, r: Row) => inst.settings.get<string | null>(spentKey(r), null)
export const setSpent = (inst: Instance, r: Row, why: string | null) =>
  why ? inst.settings.set(spentKey(r), why) : inst.settings.delete(spentKey(r))

/** A post went out: a sign-in that was refused, or a Test that failed, during an outage works. */
export function worked(inst: Instance, id: string) {
  const r = find(inst, id)
  if (r) setSpent(inst, r, null)
  if (r?.status === 'expired' || (r?.lastError && r.accountName))
    setStatus(inst, id, 'ok', { lastError: null })
}

/** Marks the login as needing a reconnect. True if it was fine until now. */
export function markExpired(inst: Instance, ctx: PlatformCtx, reason: string): boolean {
  // Removed, or signed in again, while the call that found out was waiting: nothing to mark.
  const id = channelOf(ctx)
  const was = find(inst, id)?.status
  if (!was || replaced(inst, ctx)) return false
  setStatus(inst, id, 'expired', { lastError: reason })
  return was !== 'expired'
}

/** When the channel last switched to another account: posts before it were the old account's. */
const accountSince = (inst: Instance, id: string) =>
  new Date(inst.settings.get(`account:since:${id}`, 0))

/**
 * A post went out from another account than the one the channel has now: the old one's. Posts from
 * before the account was kept with them go by when the channel last moved.
 */
export const fromOther = (
  inst: Instance,
  r: Row,
  t: { accountId: string | null; publishedAt: Date | null },
) =>
  t.accountId
    ? t.accountId !== r.accountId
    : !!t.publishedAt && accountSince(inst, r.id) > t.publishedAt

/**
 * The platform answered (even with an error), or the request never left: either way nothing went
 * out unseen. A 500 ("unexpected error") and a gateway's 502 or 504 (at Cloudflare 520 or 524) are
 * no answer: the platform may have made the post all the same.
 */
export function answered(e: unknown): boolean {
  if ((e as { unclear?: boolean })?.unclear) return false
  return (
    e instanceof Unreached ||
    (e as { sentNothing?: boolean })?.sentNothing === true ||
    (e instanceof ApiError && ![500, 502, 504, 520, 524].includes(e.status)) ||
    // A setup problem or a refused sign-in is an answer too: nothing was posted.
    e instanceof SetupError
  )
}

/** A platform call someone waits on: whatever goes wrong is shown to them as the platform said it. */
export async function told<T>(ctx: PlatformCtx, run: Promise<T>): Promise<T> {
  try {
    return await run
  } catch (e) {
    throw e instanceof UserError ? e : new UserError(said(e, ctx.log), undefined, undefined, e)
  }
}

/** `link`: the one that lets someone without a sign-in here do this (see sign-in-link.ts). */
export async function startOAuth(inst: Instance, id: string, link?: string): Promise<string> {
  const p = platformOf(inst, id)
  if (!p.oauth || !p.authorize) throw new UserError(`${p.name} does not use OAuth`)
  const ctx = ctxFor(inst, id, true)
  if (!hasKeys(p, ctx.keys)) throw new UserError(`Add the ${p.name} keys first`)
  const state = newToken()
  // The platform takes the code back only with the same address, even if the public URL moves.
  const back = callbackUrl(inst, p)
  const to = await told(ctx, p.authorize(ctx, back, state))
  const { url, keep } = typeof to === 'string' ? { url: to } : to
  const now = inst.now().getTime()
  // Sign-ins started and never finished: gone once expired, not kept forever.
  inst.db
    .delete(settingsTable)
    .where(
      and(
        like(settingsTable.key, 'oauth:%'),
        sql`json_extract(${settingsTable.value}, '$.exp') < ${now}`,
      ),
    )
    .run()
  // What was asked for: a feature turned on meanwhile was not, so it is not granted.
  inst.settings.set(`oauth:${state}`, {
    id,
    exp: now + 15 * 60_000,
    scopes: ctx.scopes,
    back,
    keep,
    link,
  })
  return url
}

/** Someone with a link pasted the keys of their own account. Kept only once they work. */
export async function pasteKeys(inst: Instance, id: string, input: Record<string, string>) {
  const r = row(inst, id)
  const p = platform(r.platform)
  if (p.oauth || !p.guest) throw new UserError(`${p.name} is not connected this way.`)
  const asked = p.fields.filter((f) => !f.optional)
  const keys = Object.fromEntries(asked.map((f) => [f.key, clean(input[f.key] ?? '')]))
  if (!hasKeys(p, keys)) throw new UserError(`Fill in ${andList(asked.map((f) => f.label))}.`)
  const wrong = p.guest.wrong?.(keys)
  if (wrong) throw new UserError(wrong)
  bump(inst, id)
  const all = { ...inst.secrets.get<Record<string, string>>(keysName(id)), ...keys }
  const acc = await signIn(
    inst,
    r,
    async (ctx) => {
      ctx.keys = all
      ctx.token = undefined
      // An address they typed must not make this server call one on the owner's own network.
      const open = async (to: string | URL, init?: RequestInit) =>
        (await followPublic(inst, new URL(to), init)).res
      ctx.fetch = quiet(open as typeof fetch)
      const acc = await told(
        ctx,
        p.test(ctx).catch((e) => {
          if (e instanceof PrivateAddress)
            throw new UserError(
              `This address is on a private network. ${asker(inst)} has to enter it in Settings › Channels.`,
            )
          if (!(e instanceof OtherServerError)) throw e
          // They have no field for it, and are not to make this server call any address.
          throw new UserError(
            `Your account is on another server: ${e.server}. ${asker(inst)} has to enter that as the server in Settings › Channels first. Then connect here again.`,
          )
        }),
      )
      if (r.accountName && r.accountId && acc.id !== r.accountId)
        throw new UserError(
          `This is ${acc.handle ?? acc.name}. Use ${r.accountHandle ?? r.accountName}.`,
        )
      return acc
    },
    () => inst.secrets.set(keysName(id), all),
  )
  auditConnect(inst, null, id, acc)
  return describe(inst, id)
}

/** The same from the address the browser ended at, pasted by the person. */
export async function pasteBack(inst: Instance, actor: Actor, id: string, address: string) {
  const p = platformOf(inst, id)
  const u = URL.parse(shown(address))
  if (!u?.pathname.endsWith(`/oauth/${p.id}/callback`))
    throw new UserError(
      `This is not where ${p.name} sent you. Copy the whole address of the page that does not open: it starts with ${callbackUrl(inst, p)}?`,
    )
  return told(ctxFor(inst, id), finishOAuth(inst, actor, p.id, u.searchParams))
}

const oauthKey = (params: URLSearchParams) => `oauth:${params.get('state')}`

/** The channel a sign-in callback is for, without using it up, and the link it began with. */
export const oauthFor = (inst: Instance, params: URLSearchParams) =>
  inst.settings.get<{ id?: string; link?: string }>(oauthKey(params), {})

/** Signed in on the platform, which sent the person back with a code. */
export async function finishOAuth(
  inst: Instance,
  /** Null: someone with a link. */
  actor: Actor | null,
  platformId: string,
  params: URLSearchParams,
) {
  const saved = inst.settings.take<{
    id: string
    exp: number
    scopes?: string[]
    back?: string
    keep?: unknown
  }>(oauthKey(params))
  const r = saved && find(inst, saved.id)
  if (!saved || !r || r.platform !== platformId || saved.exp < inst.now().getTime())
    throw new UserError('This sign-in expired. Connect again.')
  const p = platform(platformId)
  // A Test still running now finds the account this replaces: it must not put it back.
  bump(inst, r.id)
  const account = await signIn(inst, r, async (ctx) => {
    if (saved.scopes) ctx.scopes = saved.scopes
    const was = ctx.token
    let acc: Account
    try {
      acc = await p.callback!(ctx, params, saved.back ?? callbackUrl(inst, p), saved.keep)
    } catch (e) {
      // Signed in, but whose it is could not be read: the sign-in before may have ended with it.
      if (p.oneSignIn && was && ctx.token !== was && !outdated(inst, ctx))
        setStatus(inst, r.id, 'expired', { lastError: said(e, ctx.log) })
      throw e
    }
    acc = await settle(inst, r, p, ctx, acc)
    // Signed in as someone else (the platform's page was still signed in to another account):
    // posts made for this account must not go out as that one. Disconnect first to switch.
    const twin = twinOf(inst, r.id, acc.id)
    if (r.accountName && r.accountId && acc.id !== r.accountId && !twin)
      throw new UserError(
        `You signed in to ${p.name} as ${acc.handle ?? acc.name}, but this channel is ${r.accountHandle ?? r.accountName}. Sign out of ${p.name}, then connect again as ${r.accountHandle ?? r.accountName}.${actor ? ' To switch accounts, disconnect this channel first.' : ''}`,
      )
    // Adding an account while the browser is still signed in as the one another channel has: that
    // channel's sign-in just ended, so it gets this one.
    if (p.oneSignIn && twin && keysOf(inst, row(inst, twin.id)).clientId === ctx.keys.clientId) {
      inst.secrets.set(tokenName(twin.id), ctx.token)
      worked(inst, twin.id)
    }
    return acc
  })
  auditConnect(inst, actor, r.id, account, namesOf(inst, await renewOthers(inst, r.id)))
  return describe(inst, r.id)
}

const auditConnect = (
  inst: Instance,
  actor: Actor | null,
  id: string,
  acc: Account,
  also: string[] = [],
) =>
  inst.audit.add(
    actor,
    'channel.connect',
    `Connected ${nameOf(inst, id)} as ${acc.name}${actor ? '' : ', through a link'}` + serves(also),
    id,
  )
export const serves = (also: string[]) =>
  also.length ? `. The same sign-in now serves ${andList(also)}` : ''

/**
 * The other channels of the same login (Facebook Pages) that signed out, or will: they get the new
 * sign-in too. Answers with their ids. One it cannot reach stays as it was.
 */
async function renewOthers(inst: Instance, id: string): Promise<string[]> {
  const from = row(inst, id)
  const p = platform(from.platform)
  const ctx = ctxOf(inst, from)
  const reach = new Set(p.choices?.(ctx).map((c) => c.id))
  const has = p.granted?.(ctx)
  const due = all(inst).filter((r) => {
    if (r.id === id || r.platform !== from.platform || r.appId !== from.appId) return false
    if (!r.accountName || !reach.has(r.accountId ?? '')) return false
    const old = ctxOf(inst, r)
    // Someone else's, in the same room.
    if (p.fields.some((f) => !f.once && old.keys[f.key] !== ctx.keys[f.key])) return false
    if (r.status === 'expired') return true
    // One that still works: not when it may do more than this sign-in, or that is not known.
    return !!p.signInEnds?.(old) && !!has && !!p.granted?.(old)?.every((x) => has.includes(x))
  })
  const renewed = await Promise.all(
    due.map((r) => {
      // A Test of the old sign-in, still running: what it finds no longer counts.
      bump(inst, r.id)
      return signIn(inst, r, (its) => {
        its.token = ctx.token
        return p.choose!(its, r.accountId!)
      }).then(
        () => r.id,
        (e) => {
          inst.log.warn(`sign-in for ${r.id}`, said(e, ctx.log))
        },
      )
    }),
  )
  return renewed.filter((x) => x != null)
}

/**
 * The account to connect as, when the login has several (Facebook Pages, Zernio accounts). After
 * Disconnect or new keys the login's first one comes back: keep the one this channel posted as
 * when the login still has it. When the first one is another channel's, take one that is not
 * (adding a second Facebook Page).
 */
async function settle(
  inst: Instance,
  r: Row,
  p: Platform,
  ctx: PlatformCtx,
  acc: Account,
): Promise<Account> {
  // With the sign-in's own context: one replaced meanwhile (other keys, another account picked)
  // saves nothing, and the caller says the channel changed.
  if (!p.choose || outdated(inst, ctx)) return acc
  const has = (id: string) => !!p.choices?.(ctx).some((c) => c.id === id)
  if (r.accountId && acc.id !== r.accountId && !twinOf(inst, r.id, r.accountId) && has(r.accountId))
    acc = await p.choose(ctx, r.accountId)
  if (twinOf(inst, r.id, acc.id) && !outdated(inst, ctx)) {
    const free = p.choices?.(ctx).find((c) => !twinOf(inst, r.id, c.id))
    if (free) acc = await p.choose(ctx, free.id)
  }
  return acc
}

/**
 * Signs a channel in. The new sign-in is kept only once `find` says whose it is and that is fine:
 * a post going out meanwhile must not go out as someone else, and one refused leaves the old one.
 */
async function signIn(
  inst: Instance,
  r: Row,
  find: (ctx: PlatformCtx) => Promise<Account>,
  keep?: () => void,
) {
  const ctx = ctxOf(inst, r, true)
  const save = ctx.saveToken
  ctx.saveToken = (t) => {
    ctx.token = t
  }
  const acc = await find(ctx)
  if (outdated(inst, ctx))
    throw new UserError('The channel changed while you signed in. Connect it again.')
  await connectedAs(inst, r.id, acc, () => {
    keep?.()
    save(ctx.token)
    inst.settings.delete(`link:${r.id}`) // one sent for it has nothing left to do
  })
  return acc
}

/** When its link for someone else to sign in was made (see sign-in-link.ts). */
export const linkSince = (inst: Instance, id: string) => inst.settings.get(`link:${id}`, 0)
export function setLink(inst: Instance, id: string, on: boolean) {
  if (on) return inst.settings.set(`link:${id}`, +inst.now())
  inst.settings.delete(`link:${id}`)
  bump(inst, id) // someone signing in with it right now does not get in either
}

/**
 * Sets a channel's posting times, or changes one of those it has now: `remove` with `add` puts
 * another time or other days in its place.
 */
export function setPostingTimes(
  inst: Instance,
  id: string,
  { times, add, remove }: { times?: string[]; add?: string; remove?: string },
) {
  const now = times ?? row(inst, id).postingTimes
  const bad = [...(times ?? []), add].find((t) => t && !isSlot(t))
  if (bad) throw new UserError(`${bad} is not a time. Use HH:MM, like 09:30.`)
  const clean = changeSlots(now.filter(isSlot), { add: add ? [add] : [], remove })
  if (clean.length > 48) throw new UserError('A channel takes at most 48 posting times.')
  inst.db
    .update(channels)
    .set({ postingTimes: clean, updatedAt: inst.now() })
    .where(eq(channels.id, id))
    .run()
  return clean
}

/** Puts the place of its Facebook Page on every post from now on, or no longer. */
export async function setPlace(inst: Instance, id: string, on: boolean) {
  const p = platformOf(inst, id)
  if (!on) inst.settings.delete(`place:${id}`)
  else {
    if (!p.placeOf) throw new UserError(`${p.name} takes no place from Wingpost.`)
    const ctx = ctxFor(inst, id)
    const place = await told(ctx, p.placeOf(ctx))
    if (!place)
      throw new UserError(
        p.id === 'facebook'
          ? 'Your Page has no address. Add it on Facebook, in the details of the Page, then turn this on again.'
          : 'No Facebook Page with an address is linked to this account. Link one, or add the address in the details of the Page on Facebook, then turn this on again.',
      )
    if (!replaced(inst, ctx)) inst.settings.set(`place:${id}`, place)
  }
  return placeOn(inst, id)?.name ?? null
}

/** The time zone of a channel's posting times: its own, or the workspace's. */
export const zoneOf = (inst: Instance, id: string) => row(inst, id).timezone ?? tz(inst)

/** Puts its posting times on the clock of another place, for readers there. Null: yours again. */
export function setTimezone(inst: Instance, id: string, zone: string | null) {
  const timezone = zone && zoneName(zone)
  if (zone && !timezone) throw new UserError(`Unknown time zone: ${zone}`)
  row(inst, id)
  inst.db.update(channels).set({ timezone, updatedAt: inst.now() }).where(eq(channels.id, id)).run()
  return timezone
}

/** Posts as another account of the same login, such as another Facebook Page. */
export async function choose(inst: Instance, id: string, accountId: string) {
  const p = platformOf(inst, id)
  const pick = p.choose && p.choices?.(ctxFor(inst, id)).find((c) => c.id === accountId)
  if (!pick) throw new UserError(`${p.name} has no such account to post as`)
  const twin = twinOf(inst, id, accountId)
  if (twin) throw new UserError(`${nameOf(inst, twin.id)} already posts as ${pick.name}.`)
  // A Test still running now finds the account this replaces: it must not put it back.
  bump(inst, id)
  await signIn(inst, row(inst, id), (ctx) => told(ctx, p.choose!(ctx, accountId)))
  return describe(inst, id)
}

/**
 * Adds another account the sign-in of `id` reaches, such as a second Facebook Page. The channel is
 * made only once the platform says whose it is, so nothing half made is ever used.
 */
export async function addOther(inst: Instance, id: string, on: string, accountId: string) {
  const open = () =>
    others(inst, row(inst, id)).some((a) => a.platform === on && a.id === accountId)
  if (!open()) throw new UserError(`${nameOf(inst, id)} has no such account to add.`)
  // The same keys, and for the same platform the same sign-in. What it saves is the new one's.
  const ctx = ctxFor(inst, id, true)
  ctx.saveToken = (t) => {
    ctx.token = t
  }
  const acc = await told(ctx, platform(on).choose!(ctx, accountId))
  if (outdated(inst, ctx) || !open())
    throw new UserError('The channel changed meanwhile. Try again.')
  const { id: made } = add(inst, on, row(inst, id).appId)
  // What was asked for when signing in, so also what was granted.
  inst.settings.set(`features:${made}`, inst.settings.get(`features:${id}`, {}))
  // Who it signs in as, where that is typed.
  const own = inst.secrets.get(keysName(id))
  await connectedAs(inst, made, acc, () => {
    if (own) inst.secrets.set(keysName(made), own)
    inst.secrets.set(tokenName(made), ctx.token)
  })
  return describe(inst, made)
}

export function disconnect(inst: Instance, id: string) {
  row(inst, id)
  inst.db.transaction(() => {
    inst.secrets.delete(tokenName(id))
    bump(inst, id)
    // The account id stays, so connecting another account here later is seen as a change. What the
    // account showed (its picture, limits, last error) goes with it.
    setStatus(inst, id, 'ready', { accountName: null, accountHandle: null, lastError: null })
    for (const k of ['picture', 'limit', 'media', 'held', 'place'])
      inst.settings.delete(`${k}:${id}`)
  })
  return describe(inst, id)
}
