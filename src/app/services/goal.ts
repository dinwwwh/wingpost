import { and, gte, inArray, lt } from 'drizzle-orm'

import type { Instance } from '../../core/instance'
import { posts } from '../schema'
import { addDays, fromZoned, WEEKDAYS, zoned } from '../time'
import { repeats, when } from './post-list'
import { general } from './settings'

const YEAR = 52

/**
 * How this week and the next stand against the posts a week the person aims for, and how many weeks
 * in a row before this one reached it. Null without a goal. A post counts once, however many
 * channels it is on.
 */
export function goal(inst: Instance) {
  const { weeklyGoal: aim, weekStart, timezone } = general(inst)
  if (!aim) return null
  const today = zoned(inst.now(), timezone)
  const into =
    (WEEKDAYS.findIndex((d) => d === today.weekday) -
      WEEKDAYS.findIndex((d) => weekStart.startsWith(d)) +
      7) %
    7
  const week = (n: number) => fromZoned(addDays(today.date, 7 * n - into), '00:00', timezone)
  const all = times(inst, week(-YEAR), week(2))
  const count = (n: number, out: boolean) =>
    all.filter((p) => p.out === out && p.at >= +week(n) && p.at < +week(n + 1)).length
  let inARow = 0
  while (inARow < YEAR && count(-1 - inARow, true) >= aim) inARow++
  const again = (n: number) => repeats(inst, { from: week(n), to: week(n + 1) }).length
  return {
    posts: aim,
    out: count(0, true),
    planned: count(0, false) + again(0),
    next: count(1, false) + again(1),
    inARow,
  }
}

/** When each post went out or is to. */
const times = (inst: Instance, from: Date, to: Date) =>
  inst.db
    .select({ at: when, status: posts.status })
    .from(posts)
    .where(
      and(
        gte(when, +from),
        lt(when, +to),
        inArray(posts.status, ['published', 'publishing', 'scheduled']),
      ),
    )
    .all()
    .map((p) => ({ at: p.at, out: p.status === 'published' }))
