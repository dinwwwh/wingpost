import { and, asc, eq } from 'drizzle-orm'

import { errMsg } from '../../core/errors'
import type { Instance } from '../../core/instance'
import { followers } from '../schema'
import { zoned } from '../time'
import { resting } from './background'
import * as channels from './channels'
import { tz } from './settings'

/**
 * The followers of each channel that tells, and how many came or went from `first` to `end` (dates).
 * Read once a day at most: when someone looks, else in the background (`free`: not where a read costs
 * money, as on X).
 */
export async function report(
  inst: Instance,
  first: string,
  end: string,
  { channels: only, free }: { channels?: string[]; free?: boolean },
) {
  const paid = free ? channels.paidReads(inst) : []
  const day = zoned(inst.now(), tz(inst)).date
  const all = await Promise.all(
    channels.summaries(inst).map(async (c) => {
      const p = channels.platformOf(inst, c.id)
      const accountId = channels.find(inst, c.id)?.accountId
      if (!p.followers || !accountId || (only && !only.includes(c.id))) return []
      if (channels.cannot(inst, c.id, 'analytics')) return []
      const kept = () =>
        inst.db
          .select()
          .from(followers)
          .where(and(eq(followers.channelId, c.id), eq(followers.accountId, accountId)))
          .orderBy(asc(followers.day))
          .all()
      if (kept().at(-1)?.day !== day && !paid.includes(c.id) && !resting(inst, c.id)) {
        const ctx = channels.ctxFor(inst, c.id)
        const count = await p.followers(ctx).catch((e) => ctx.log('followers', errMsg(e)))
        // Not after the channel was removed or moved to another account meanwhile.
        if (Number.isInteger(count) && channels.find(inst, c.id)?.accountId === accountId)
          inst.db
            .insert(followers)
            .values({ channelId: c.id, accountId, day, count: count! })
            .onConflictDoNothing()
            .run()
      }
      const days = kept()
      const last = days.findLast((x) => x.day <= end)
      if (!last) return []
      const from = days.findLast((x) => x.day <= first) ?? days[0]
      return {
        id: c.id,
        platform: c.platform,
        name: c.name,
        account: c.account?.name ?? null,
        short: c.short,
        count: last.count,
        /** Since that day; null until there are two days to compare. */
        change: from.day === last.day ? null : last.count - from.count,
        since: from.day,
        /** Each count from that day on, to draw. */
        days: days
          .slice(days.indexOf(from), days.indexOf(last) + 1)
          .map((x) => ({ day: x.day, count: x.count })),
      }
    }),
  )
  return all.flat()
}

/** Counts them for today, so the days nobody looked are there too. */
export async function countDaily(inst: Instance) {
  const day = zoned(inst.now(), tz(inst)).date
  await report(inst, day, day, { free: true })
  await lookOnline(inst)
}

/** Followers online at each hour of the day (UTC), on average. Null: the platform cannot say. */
type Hours = { at: number; hours: number[] | null; next: number }
const keptOnline = (inst: Instance, id: string) =>
  inst.settings.get<Hours | null>(`online:${id}`, null)

const DAY = 86400_000
const WEEK = 7 * DAY

/** Asks once a week when followers are online: their habits change slowly. */
async function lookOnline(inst: Instance) {
  for (const { id } of channels.summaries(inst)) {
    const p = channels.platformOf(inst, id)
    const now = +inst.now()
    if (!p.online || (keptOnline(inst, id)?.next ?? 0) > now) continue
    if (channels.cannot(inst, id, 'analytics') || resting(inst, id)) continue
    const accountId = channels.find(inst, id)?.accountId
    const ctx = channels.ctxFor(inst, id)
    const seen = await p.online(ctx).catch((e) => ctx.log('followers online', errMsg(e)))
    // Not after the channel was removed or moved to another account meanwhile.
    if (!accountId || channels.find(inst, id)?.accountId !== accountId) continue
    const by = Map.groupBy(seen ?? [], (x) => x.at.getUTCHours())
    const hours = Array.from({ length: 24 }, (_, h) => {
      const all = by.get(h) ?? []
      return all.length ? all.reduce((n, x) => n + x.count, 0) / all.length : 0
    })
    inst.settings.set(
      `online:${id}`,
      seen
        ? { at: now, hours: seen.length ? hours : null, next: now + WEEK }
        : { at: now, hours: null, ...keptOnline(inst, id), next: now + DAY },
    )
  }
}

/** The three hours in which most followers of a channel are online ("18:00–21:00"), or null. */
export function mostOnline(inst: Instance, id: string) {
  const { at, hours } = keptOnline(inst, id) ?? {}
  // It has not answered for a month.
  if (!hours || at! < +inst.now() - 30 * DAY) return null
  const three = hours.map((n, h) => n + hours[(h + 1) % 24] + hours[(h + 2) % 24])
  const most = Math.max(...three)
  if (most === Math.min(...three)) return null
  const day = inst.now().toISOString().slice(0, 10)
  const from = Date.parse(`${day}T00:00Z`) + three.indexOf(most) * 3600_000
  return [from, from + 3 * 3600_000].map((t) => zoned(new Date(t), tz(inst)).time).join('–')
}
