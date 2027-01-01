// What platforms tell of an account besides its posts. It changes slowly, so it is kept.
import { errMsg } from '../../core/errors'
import type { Instance } from '../../core/instance'
import type { Audience, Found, Platform, PlatformCtx } from '../platforms/types'
import { resting } from './background'
import * as channels from './channels'

const DAY = 86400_000

/** What a platform tells of an account, as last asked. Null: too few people to say. */
type Told = {
  /** Followers online at each hour of the day (UTC), on average. */
  online: number[] | null
  audience: Audience | null
  /** How people found the business. */
  found: Found | null
}
type Kept<T> = { at: number; next: number; told: T }
const keptOf = <K extends keyof Told>(inst: Instance, what: K, id: string) =>
  inst.settings.get<Kept<Told[K]> | null>(`${what}:${id}`, null)

/** Asks each channel, each so many days. One that fails is asked again a day later. */
export async function keepTold<K extends keyof Told>(
  inst: Instance,
  what: K,
  days: number,
  ask: (p: Platform, ctx: PlatformCtx) => Promise<Told[K] | undefined>,
) {
  for (const { id } of channels.summaries(inst)) {
    const p = channels.platformOf(inst, id)
    const now = +inst.now()
    const kept = keptOf(inst, what, id)
    if (!p[what] || (kept?.told !== undefined && kept.next > now)) continue
    if (channels.cannot(inst, id, 'analytics') || resting(inst, id)) continue
    const accountId = channels.find(inst, id)?.accountId
    const ctx = channels.ctxFor(inst, id)
    const told = await ask(p, ctx).catch((e) => ctx.log(`numbers: ${what}`, errMsg(e)))
    // Not after the channel was removed or moved to another account meanwhile.
    if (!accountId || channels.find(inst, id)?.accountId !== accountId) continue
    inst.settings.set(
      `${what}:${id}`,
      told !== undefined
        ? { at: now, next: now + days * DAY, told }
        : { at: now, told: null, ...keptOf(inst, what, id), next: now + DAY },
    )
  }
}

/** What was told in the last month. */
export function told<K extends keyof Told>(inst: Instance, what: K, id: string): Told[K] | null {
  const kept = keptOf(inst, what, id)
  return kept && kept.at > +inst.now() - 30 * DAY ? (kept.told ?? null) : null
}
