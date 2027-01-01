import { and, asc, eq } from 'drizzle-orm'

import { errMsg } from '../../core/errors'
import type { Instance } from '../../core/instance'
import { type Platform, TRAITS } from '../platforms/types'
import { followers } from '../schema'
import { zoned } from '../time'
import { resting } from './background'
import * as channels from './channels'
import * as compare from './compare'
import { lookFound } from './found'
import { tz } from './settings'
import { keepTold, told } from './told'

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
        /** Who they are now, where the platform tells. */
        audience: audience(inst, c.id, p),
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
  await lookWho(inst)
  await lookFound(inst)
  await compare.lookDaily(inst)
}

const lookOnline = (inst: Instance) =>
  keepTold(inst, 'online', 7, async (p, ctx) => {
    const seen = await p.online!(ctx)
    const by = Map.groupBy(seen, (x) => x.at.getUTCHours())
    const hours = Array.from({ length: 24 }, (_, h) => {
      const all = by.get(h) ?? []
      return all.length ? all.reduce((n, x) => n + x.count, 0) / all.length : 0
    })
    return seen.length ? hours : null
  })

const lookWho = (inst: Instance) =>
  keepTold(inst, 'audience', 7, async (p, ctx) => {
    const all = await p.audience!(ctx)
    if (!all) return
    return TRAITS.some((k) => all[k].length) ? all : null
  })

/** The three hours in which most followers of a channel are online ("18:00–21:00"), or null. */
export function mostOnline(inst: Instance, id: string) {
  const hours = told(inst, 'online', id)
  if (!hours) return null
  const three = hours.map((n, h) => n + hours[(h + 1) % 24] + hours[(h + 2) % 24])
  const most = Math.max(...three)
  if (most === Math.min(...three)) return null
  const day = inst.now().toISOString().slice(0, 10)
  const from = Date.parse(`${day}T00:00Z`) + three.indexOf(most) * 3600_000
  return [from, from + 3 * 3600_000].map((t) => zoned(new Date(t), tz(inst)).time).join('–')
}

/** The largest groups of a channel's followers, or viewers, each with its share in percent, or null. */
function audience(inst: Instance, id: string, p: Platform) {
  const all = told(inst, 'audience', id)
  if (!all) return null
  const sum = (k: (typeof TRAITS)[number]) => all[k].reduce((n, [, count]) => n + count, 0)
  // Some tell shares of one instead of counts.
  const most = (k: (typeof TRAITS)[number], of = Math.max(1, sum(k))) =>
    all[k]
      // Those who told nothing may have no name.
      .filter(([name]) => name)
      .toSorted((a, b) => b[1] - a[1])
      .slice(0, 5)
      .map(([name, count]) => ({ name, percent: Math.round((count / of) * 100) }))
      .filter((x) => x.percent)
  return {
    of: p.viewers ? 'viewers' : 'followers',
    // Only the largest cities are told, so they are counted against everyone.
    country: most('country'),
    city: most('city', Math.max(1, sum('country'), sum('city'))),
    age: most('age').toSorted((a, b) => a.name.localeCompare(b.name)),
    gender: most('gender'),
  }
}
