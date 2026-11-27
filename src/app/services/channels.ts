import { and, count, eq, gte } from 'drizzle-orm'

import { newToken } from '../../core/auth/tokens'
import { errMsg, UserError } from '../../core/errors'
import type { Instance } from '../../core/instance'
import { fetchPublic } from '../../core/public-fetch'
import {
  type Account,
  AuthExpiredError,
  type Feature,
  FEATURES,
  type Platform,
  platform,
  type PlatformCtx,
  PLATFORMS,
} from '../platforms'
import { channels, type ChannelStatus, postTargets } from '../schema'
import { isTime } from '../time'

export type { ChannelStatus }
type Row = typeof channels.$inferSelect

const keysName = (id: string) => `channel:${id}:keys`
const tokenName = (id: string) => `channel:${id}:token`

/** The stored settings (enabled, posting times, status). Cheaper than describe() inside services. */
export function row(inst: Instance, id: string): Row {
  platform(id)
  inst.db.insert(channels).values({ id, updatedAt: inst.now() }).onConflictDoNothing().run()
  return inst.db.select().from(channels).where(eq(channels.id, id)).get()!
}

export const keysOf = (inst: Instance, id: string) =>
  inst.secrets.get<Record<string, string>>(keysName(id)) ?? {}
const tokenOf = (inst: Instance, id: string) => inst.secrets.get<any>(tokenName(id))

function hasKeys(p: Platform, keys: Record<string, string>) {
  return p.fields.every((f) => f.optional || (keys[f.key] ?? '').trim().length > 0)
}

function computeStatus(inst: Instance, p: Platform, r: Row): ChannelStatus {
  if (!r.enabled) return 'off'
  if (r.status === 'expired') return 'expired'
  if (!hasKeys(p, keysOf(inst, p.id))) return 'need'
  if (p.oauth && !tokenOf(inst, p.id)) return 'need'
  return r.status === 'ok' ? 'ok' : 'ready'
}

type StatusExtra = Partial<
  Pick<Row, 'accountName' | 'accountHandle' | 'accountId' | 'lastError' | 'lastTestAt'>
>
function setStatus(inst: Instance, id: string, status: ChannelStatus, extra: StatusExtra = {}) {
  inst.db
    .update(channels)
    .set({ ...extra, status, updatedAt: inst.now() })
    .where(eq(channels.id, id))
    .run()
}

const connectedAs = (inst: Instance, id: string, acc: Account) =>
  setStatus(inst, id, 'ok', {
    accountName: acc.name,
    accountHandle: acc.handle ?? null,
    accountId: acc.id,
    lastError: null,
    lastTestAt: inst.now(),
  })

/** Features of a channel that need optional permissions, and whether the user wants them (default yes). */
export function features(inst: Instance, id: string): Partial<Record<Feature, boolean>> {
  const saved = inst.settings.get<Partial<Record<Feature, boolean>>>(`features:${id}`, {})
  const out: Partial<Record<Feature, boolean>> = {}
  for (const x of platform(id).permissions)
    if (x.need === 'optional' && x.feature) out[x.feature] = saved[x.feature] ?? true
  return out
}

const scopesFor = (inst: Instance, id: string) => {
  const want = features(inst, id)
  return platform(id)
    .permissions.filter(
      (x) => x.need === 'required' || (x.need === 'optional' && x.feature && want[x.feature]),
    )
    .map((x) => x.id)
}

/**
 * Whether a feature can run on a channel: the user wants it and the platform granted what it needs.
 * Features that need no extra permission on a platform are always on.
 */
export function featureOn(inst: Instance, id: string, f: Feature): boolean {
  const p = platform(id)
  const needs = p.permissions.filter((x) => x.need === 'optional' && x.feature === f)
  if (!needs.length) return true
  if (features(inst, id)[f] === false) return false
  const granted = p.granted?.(ctxFor(inst, id))
  return !granted || needs.every((x) => granted.includes(x.id))
}

export function setFeature(inst: Instance, id: string, f: Feature, on: boolean) {
  if (!(f in features(inst, id))) throw new UserError(`${platform(id).name} has no ${f} setting`)
  inst.settings.set(`features:${id}`, { ...inst.settings.get(`features:${id}`, {}), [f]: on })
  return describe(inst, id)
}

export function ctxFor(inst: Instance, id: string): PlatformCtx {
  const ctx: PlatformCtx = {
    keys: keysOf(inst, id),
    token: tokenOf(inst, id),
    scopes: scopesFor(inst, id),
    saveToken: (t) => {
      ctx.token = t
      inst.secrets.set(tokenName(id), t)
    },
    fetch: inst.fetch,
    fetchPublic: (url, max) => fetchPublic(inst, url, max),
    log: (m, e) => inst.log.warn(`[${id}] ${m}`, e),
  }
  return ctx
}

export const callbackUrl = (inst: Instance, id: string) => inst.url(`oauth/${id}/callback`)

export function describe(inst: Instance, id: string) {
  const p = platform(id)
  const r = row(inst, id)
  const keys = keysOf(inst, id)
  const status = computeStatus(inst, p, r)
  return {
    id: p.id,
    name: p.name,
    short: p.short,
    about: p.about,
    hint: p.hint,
    docs: p.docs,
    limit: p.limit,
    oauth: p.oauth,
    threads: p.threads,
    firstComment: p.firstComment,
    media: p.media,
    callbackUrl: p.oauth ? callbackUrl(inst, id) : null,
    enabled: r.enabled,
    status,
    account: r.accountName ? { name: r.accountName, handle: r.accountHandle } : null,
    lastError: r.lastError,
    lastTestAt: r.lastTestAt,
    connected: !!tokenOf(inst, id),
    // Secret values are write-only: never returned, whatever the caller's scope.
    fields: p.fields.map((f) => ({
      key: f.key,
      label: f.label,
      placeholder: f.placeholder ?? '',
      secret: f.secret,
      optional: !!f.optional,
      set: !!keys[f.key],
      value: f.secret ? null : (keys[f.key] ?? ''),
    })),
    keysUpdatedAt: inst.secrets.updatedAt(keysName(id)),
    postingTimes: r.postingTimes,
    inbox: p.fetchReplies
      ? {
          every: inboxEvery(inst, id),
          note: p.inboxNote ?? null,
          choices: INBOX_CHOICES,
          nextAt: inboxNextAt(inst, id),
        }
      : null,
    // What to allow, and what was granted (null when the platform does not say).
    permissions: (() => {
      const granted = tokenOf(inst, id) ? p.granted?.(ctxFor(inst, id)) : undefined
      return p.permissions.map((x) => ({
        ...x,
        feature: x.feature ?? null,
        // Nothing to grant on what should be left off.
        granted: granted && x.need !== 'no' ? granted.includes(x.id) : null,
      }))
    })(),
    features: features(inst, id),
    guide: p.guide({
      baseUrl: inst.url(''),
      callbackUrl: callbackUrl(inst, id),
      scopes: scopesFor(inst, id),
    }),
    /** Accounts this login can post as, when there is more than one (Facebook Pages). */
    choices: p.choices?.(ctxFor(inst, id)) ?? [],
    accountId: r.accountId,
  }
}

/** Minutes between reply checks for a channel; 0 means off. */
export const inboxEvery = (inst: Instance, id: string): number =>
  inst.settings.get(`inbox:every:${id}`, platform(id).inboxEvery ?? 5)

/** Where checks cost money, quiet checks stretch the wait up to this many minutes. */
const QUIET_MAX = 4 * 60

/**
 * Minutes until a channel's next reply check; 0 means off. Where each check costs money (X),
 * every check that finds nothing doubles the wait, up to 4 hours (or the setting, if longer). A
 * new reply, or a post there in the last day, brings it back to the setting.
 */
export function inboxWait(inst: Instance, id: string): number {
  const every = inboxEvery(inst, id)
  const quiet = inst.settings.get(`inbox:quiet:${id}`, 0)
  if (!every || !platform(id).inboxBackoff || !quiet) return every
  const posted = inst.db
    .select({ n: count() })
    .from(postTargets)
    .where(
      and(
        eq(postTargets.channelId, id),
        gte(postTargets.publishedAt, new Date(inst.now().getTime() - 86400_000)),
      ),
    )
    .get()!.n
  return posted ? every : Math.min(every * 2 ** quiet, Math.max(every, QUIET_MAX))
}

/** When the background check next asks this channel for replies, or null (off, or never asked). */
function inboxNextAt(inst: Instance, id: string): Date | null {
  const last = inst.settings.get<number>(`inbox:last:${id}`, 0)
  const wait = inboxWait(inst, id)
  return last && wait ? new Date(last + wait * 60_000) : null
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
  if (!platform(id).fetchReplies)
    throw new UserError(`${platform(id).name} replies are not supported yet.`)
  if (!INBOX_CHOICES.some((x) => x.minutes === minutes))
    throw new UserError('Pick off, or every 5 minutes to 24 hours.')
  inst.settings.set(`inbox:every:${id}`, minutes)
  return describe(inst, id)
}

export const list = (inst: Instance) => PLATFORMS.map((p) => describe(inst, p.id))

/** What every screen needs about each channel. Far cheaper than list(): `state` asks on every poll. */
export const summaries = (inst: Instance) =>
  PLATFORMS.map((p) => {
    const r = row(inst, p.id)
    return {
      id: p.id,
      name: p.name,
      short: p.short,
      enabled: r.enabled,
      status: computeStatus(inst, p, r),
      limit: p.limit,
      threads: p.threads,
      firstComment: p.firstComment,
      media: p.media,
      account: r.accountName ? { name: r.accountName, handle: r.accountHandle } : null,
      postingTimes: r.postingTimes,
    }
  })
/**
 * Why a channel cannot use a feature right now, in plain words, or null when it can: it must be
 * on, signed in, and have the feature on and granted. Inbox syncs, replies and analytics ask this.
 */
export function cannot(inst: Instance, id: string, f: Feature): string | null {
  const p = platform(id)
  const status = computeStatus(inst, p, row(inst, id))
  if (status === 'off') return `${p.name} is turned off. Turn it on in Settings › Channels.`
  if (status !== 'ok' && status !== 'ready') return `Reconnect ${p.name} in Settings › Channels.`
  if (!featureOn(inst, id, f)) {
    const name = FEATURES[f].name
    return `${name[0].toUpperCase()}${name.slice(1)} is off for ${p.name}, or ${p.name} did not grant it. Turn it on in Settings › Channels and reconnect.`
  }
  return null
}

export function setEnabled(inst: Instance, id: string, enabled: boolean) {
  row(inst, id)
  inst.db.update(channels).set({ enabled, updatedAt: inst.now() }).where(eq(channels.id, id)).run()
  return describe(inst, id)
}

/** Saves pasted keys. Empty secret fields keep their stored value. */
export function saveKeys(inst: Instance, id: string, input: Record<string, string>) {
  const p = platform(id)
  const cur = keysOf(inst, id)
  const next: Record<string, string> = { ...cur }
  let changed = false
  let plainChanged = false
  for (const f of p.fields) {
    const v = input[f.key]
    if (v === undefined) continue
    if (f.secret && v === '') continue
    if (next[f.key] !== v.trim()) {
      next[f.key] = v.trim()
      changed = true
      if (!f.secret) plainChanged = true
    }
  }
  // Saved secrets belong to the account or server they were saved for (a changed Bluesky
  // server would otherwise get the app password), so changing a plain field drops any
  // secret not sent again.
  if (plainChanged) for (const f of p.fields) if (f.secret && !input[f.key]) delete next[f.key]
  inst.secrets.set(keysName(id), next)
  if (changed) {
    if (!p.oauth) inst.secrets.delete(tokenName(id))
    setStatus(inst, id, 'ready', { lastError: null })
  }
  return describe(inst, id)
}

export async function test(inst: Instance, id: string) {
  const p = platform(id)
  row(inst, id)
  try {
    const acc = await p.test(ctxFor(inst, id))
    connectedAs(inst, id, acc)
    return { ok: true as const, account: acc, channel: describe(inst, id) }
  } catch (e) {
    const msg = errMsg(e)
    setStatus(
      inst,
      id,
      e instanceof AuthExpiredError && tokenOf(inst, id) && p.oauth ? 'expired' : 'ready',
      { lastError: msg, lastTestAt: inst.now() },
    )
    return { ok: false as const, error: msg, channel: describe(inst, id) }
  }
}

/** Marks the login as needing a reconnect. True if it was fine until now. */
export function markExpired(inst: Instance, id: string, reason: string): boolean {
  const was = row(inst, id).status
  setStatus(inst, id, 'expired', { lastError: reason })
  return was !== 'expired'
}

export function startOAuth(inst: Instance, id: string): string {
  const p = platform(id)
  if (!p.oauth || !p.authorizeUrl) throw new UserError(`${p.name} does not use OAuth`)
  const ctx = ctxFor(inst, id)
  if (!hasKeys(p, ctx.keys)) throw new UserError(`Add the ${p.name} keys first`)
  const state = newToken()
  inst.settings.set(`oauth:${state}`, { id, exp: inst.now().getTime() + 15 * 60_000 })
  return p.authorizeUrl(ctx, callbackUrl(inst, id), state)
}

export async function finishOAuth(inst: Instance, id: string, params: URLSearchParams) {
  const p = platform(id)
  const state = params.get('state') ?? ''
  const saved = inst.settings.take<{ id: string; exp: number }>(`oauth:${state}`)
  if (!saved || saved.id !== id || saved.exp < inst.now().getTime())
    throw new UserError('This sign-in link expired. Start the connection again from Settings.')
  const acc = await p.callback!(ctxFor(inst, id), params, callbackUrl(inst, id))
  connectedAs(inst, id, acc)
  return acc
}

export function setPostingTimes(inst: Instance, id: string, times: string[]) {
  row(inst, id)
  const clean = [...new Set(times.filter(isTime))].toSorted()
  inst.db
    .update(channels)
    .set({ postingTimes: clean, updatedAt: inst.now() })
    .where(eq(channels.id, id))
    .run()
  return clean
}

/** Posts as another account of the same login, such as another Facebook Page. */
export async function choose(inst: Instance, id: string, accountId: string) {
  const p = platform(id)
  if (!p.choose || !p.choices?.(ctxFor(inst, id)).some((c) => c.id === accountId))
    throw new UserError(`${p.name} has no such account to post as`)
  const acc = await p.choose(ctxFor(inst, id), accountId)
  connectedAs(inst, id, acc)
  return describe(inst, id)
}

export function disconnect(inst: Instance, id: string) {
  inst.secrets.delete(tokenName(id))
  setStatus(inst, id, 'ready', { accountName: null, accountHandle: null, accountId: null })
  return describe(inst, id)
}
