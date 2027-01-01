import { BRAND } from '../../brand'
import { errMsg } from '../../core/errors'
import type { Instance } from '../../core/instance'
import { freeOn } from '../../core/running'
import { andList } from '../../core/words'
import { ApiError, AuthExpiredError, platform, type PlatformCtx, said } from '../platforms'
import * as channels from './channels'
import { notify } from './push'

// Background reads (inbox, metrics) must not eat the API budget a creator needs for posting.
// When a platform says "out of credits" (402) or "too many requests" (429), they rest a while.
// A login that no longer works marks the channel "needs reconnecting", so the user sees it and
// background syncs stop calling with it until they reconnect.

const key = (ch: string) => `rest:${ch}`

export const resting = (inst: Instance, ch: string) =>
  channels.restEnds(inst, ch) > inst.now().getTime()

/** After a background call with `ctx` failed with `e`. */
export function rest(inst: Instance, ctx: PlatformCtx, e: unknown) {
  const ch = channels.channelOf(ctx)
  if (e instanceof AuthExpiredError) {
    // Said once, before a scheduled post finds out the hard way. A changed password signs out every
    // account of a login, each found by its own read: told together.
    if (channels.markExpired(inst, ctx, e.message))
      inst.jobs.enqueue(
        'channels.out',
        {},
        { runAt: new Date(+inst.now() + inst.jobs.retryBaseMs), dedupeKey: 'channels.out' },
      )
    return
  }
  if (!(e instanceof ApiError) || (e.status !== 402 && e.status !== 429)) return
  if (e.onlyThis || channels.testedSince(inst, ctx)) return
  noteSpent(inst, ctx, e)
  const { status } = e
  const ms = Math.max(e.retryAfterMs ?? 0, status === 402 ? 6 * 3600_000 : 15 * 60_000)
  // A shorter wait does not end a longer one the platform asked for before.
  inst.settings.set(key(ch), Math.max(inst.now().getTime() + ms, channels.restEnds(inst, ch)))
  inst.log.info(`${ch}: background syncs rest for ${Math.round(ms / 60_000)} min (${status})`)
}

/** Credits used up (X): the posts still to go out there would fail too, so `lookAhead` says it. */
export function noteSpent(inst: Instance, ctx: PlatformCtx, e: unknown) {
  if (!(e instanceof ApiError) || e.status !== 402) return
  const r = channels.find(inst, channels.channelOf(ctx))
  const why = e.message.replace(/^.* failed( \(402\))?: /, '')
  if (r) channels.setSpent(inst, r, why[0].toUpperCase() + why.slice(1))
}

/** Tells the owner which channels are signed out: each time all of them, as it replaces the last. */
export async function tellOut(inst: Instance) {
  const out = channels.all(inst).filter((r) => r.enabled && r.status === 'expired')
  // Reconnected, turned off or removed since.
  if (!out.length) return
  const ids = out.map((r) => r.id)
  const one = ids.length === 1
  const names = andList(channels.namesOf(inst, ids))
  // One whose keys never worked was not signed out.
  const was = out.every((r) => r.accountName)
  const verb = was ? 'reconnect' : 'connect'
  await notify(inst, {
    title: `${was ? 'Reconnect' : 'Connect'} ${one ? names : `${ids.length} channels`}`,
    body: `${names} ${was ? `signed ${BRAND.name} out` : `${one ? 'is' : 'are'} not connected`}. Scheduled posts there will fail until you ${verb} ${one ? 'it' : 'them'}.`,
    url: inst.url(`settings/channels${one ? `?ch=${ids[0]}` : ''}`),
    tag: 'expired',
  })
}

/** A background read with `ctx` failed: why is kept, to show on its page until one works. */
export function readFailed(
  inst: Instance,
  ctx: PlatformCtx,
  what: 'inbox' | 'analytics',
  e: unknown,
) {
  rest(inst, ctx, e)
  const ch = channels.channelOf(ctx)
  const msg = said(e, ctx.log)
  inst.log.warn(`${what} ${ch}`, msg)
  if (!channels.testedSince(inst, ctx)) inst.settings.set(`${what}:error:${ch}`, msg)
}

const DAY = 86400_000

/** Once an hour: says that the disk fills up while there is still time to do something about it. */
export async function watchDisk(inst: Instance) {
  const free = freeOn(inst.dataDir)
  // Full has its own notification.
  if (free === null || inst.diskFull) return
  const told = 'disk:low'
  // Told again only after there was plenty: a backup being made takes some room for a moment.
  if (free > 1e9) return inst.settings.delete(told)
  if (free > 5e8 || inst.settings.get(told, false)) return
  const sent = await notify(inst, {
    title: 'The disk is nearly full',
    body: `The server has ${Math.round(free / 1e6)} MB left, and nothing is published once it is full. Delete files you no longer need in Media, or free some space on the server.`,
    url: inst.url('media'),
    tag: 'disk-low',
  }).catch(() => 0)
  // Kept only once a device gets it: one turned on later still hears it.
  if (sent) inst.settings.set(told, true)
}

/**
 * Once a day: reads who each account is again, keeps sign-ins that run out when unused alive while
 * nothing is posted, and tells the owner of one its platform now holds back, and a week before one
 * that cannot be renewed (LinkedIn, Instagram through Facebook) runs out.
 */
export async function renewSignIns(inst: Instance) {
  const told = new Set<number>()
  for (const r of channels.all(inst)) {
    const p = platform(r.platform)
    if (!r.enabled || r.status === 'expired') continue
    const ctx = channels.ctxOf(inst, r)
    const before = channels.heldBack(inst, r.id)
    for (const job of [() => channels.lookAgain(inst, r, ctx), () => p.renew?.(ctx)])
      try {
        await job()
      } catch (e) {
        inst.log.warn(`renew ${r.id} failed`, errMsg(e))
        rest(inst, ctx, e)
      }
    const held = channels.heldBack(inst, r.id)
    if (held && held !== before)
      await notify(inst, {
        title: `Fewer people see your posts on ${channels.nameOf(inst, r.id)}`,
        body: held,
        url: inst.url(`settings/channels?ch=${r.id}`),
        tag: `held-${r.id}`,
      }).catch(() => 0)
    const ends = p.signInEnds?.(ctx)
    if (!ends || +ends < +inst.now()) continue
    const left = Math.ceil((+ends - +inst.now()) / DAY)
    const warned = `renew:warned:${r.id}`
    if (left > 7 || inst.settings.get(warned, 0) === +ends) continue
    // Several accounts of one login end together, and one new sign-in serves them all: said once.
    if (told.has(+ends)) {
      inst.settings.set(warned, +ends)
      continue
    }
    const name = channels.nameOf(inst, r.id)
    // Kept as warned only once a device gets it: one turned on later still hears it.
    const sent = await notify(inst, {
      title: `Reconnect ${name} soon`,
      body: `${name} signs ${BRAND.name} out in ${left === 1 ? '1 day' : `${left} days`}. Reconnect it before then, or scheduled posts to it will fail.`,
      url: inst.url(`settings/channels?ch=${r.id}`),
      tag: `expiring-${r.id}`,
    }).catch(() => 0)
    if (!sent) continue
    inst.settings.set(warned, +ends)
    told.add(+ends)
  }
}
