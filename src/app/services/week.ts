import type { Instance } from '../../core/instance'
import { andList } from '../../core/words'
import { addDays, dateText, fromZoned, WEEKDAYS, zoned } from '../time'
import { report } from './analytics'
import { called } from './audit'
import * as channels from './channels'
import { goal } from './goal'
import { days } from './other-calendars'
import { get, list } from './post-list'
import { heard, notify } from './push'
import { general, tz } from './settings'

const DAY = 86400_000
const num = new Intl.NumberFormat('en')
const many = (n: number, what: string) => `${num.format(n)} ${what}${n === 1 ? '' : 's'}`

/** The next time a week ends: 6 PM on its last day, in the person's time zone. */
function nextEnd(inst: Instance): number {
  const zone = tz(inst)
  const now = inst.now()
  const last = WEEKDAYS.at(WEEKDAYS.findIndex((d) => general(inst).weekStart.startsWith(d)) - 1)
  const today = zoned(now, zone).date
  for (let i = 0; ; i++) {
    const at = fromZoned(addDays(today, i), '18:00', zone)
    if (at > now && zoned(at, zone).weekday === last) return +at
  }
}

/** What the days to come hold, and which of the channels that had posts this week get none yet. */
function planned(inst: Instance, had: { id: string; name: string }[]) {
  const now = +inst.now()
  const soon = { from: new Date(now), to: new Date(now + 7 * DAY) }
  const all = list(inst, { ...soon, status: ['scheduled'] })
  if (!all.length) return 'Nothing is planned for the next 7 days yet.'
  const without = had.filter((c) => !all.some((p) => p.channels.includes(c.id))).map((c) => c.name)
  const none = without.length ? `, none on ${andList(without)} yet` : ''
  const { weeklyGoal } = general(inst)
  const short = all.length < weeklyGoal ? ` Your goal is ${weeklyGoal}.` : ''
  return `Planned for the next 7 days: ${many(all.length, 'post')}${none}.${short}`
}

/** The holidays and other whole days of the next two weeks, while there is time to make a post. */
function comingUp(inst: Instance) {
  const today = zoned(inst.now(), tz(inst)).date
  const found = days(inst, { from: today, to: addDays(today, 14) })
  const on = new Set(found.map((d) => `${d.date} ${d.title}`))
  // Not one that is on already, nor the second day of one.
  const begin = found.filter(
    (d) => !d.time && d.date > today && !on.has(`${addDays(d.date, -1)} ${d.title}`),
  )
  return [...Map.groupBy(begin, (d) => d.title)]
    .slice(0, 3)
    .map(([title, [{ date }]]) => `${title} on ${dateText(date)}`)
}

/**
 * Tells how the week went, once at its end. Only from what costs nothing to read: X bills each
 * read, so its numbers are those of the last look.
 */
export async function tellWeek(inst: Instance) {
  const end = inst.settings.get('weekEnds', 0)
  const next = nextEnd(inst)
  if (end !== next) inst.settings.set('weekEnds', next)
  // Not yet, the first run, or the server was off for a day since.
  const ago = +inst.now() - end
  if (ago < 0 || ago > DAY || !heard(inst)) return
  const { kpis, followers, top, byChannel, clicks } = await report(inst, { days: 7, free: true })
  const { posts, engagements, impressions } = kpis.current
  if (!posts) return
  // Not where the count before is from longer ago.
  const lately = addDays(zoned(inst.now(), tz(inst)).date, -8)
  const came = followers.reduce((n, f) => n + (f.since >= lately ? (f.change ?? 0) : 0), 0)
  const got = [
    ...(impressions ? [many(impressions, 'impression')] : []),
    ...(engagements ? [many(engagements, 'engagement')] : []),
    ...(clicks ? [`${many(clicks.clicks, 'click')} to your website`] : []),
    ...(came ? [many(Math.abs(came), `${came > 0 ? 'more' : 'fewer'} follower`)] : []),
  ]
  if (!got.length) return
  const before = kpis.previous.engagements
  const soon = comingUp(inst)
  const aim = goal(inst)
  const paid = byChannel.find((c) => c.posts && channels.paidReads(inst).includes(c.id))
  await notify(inst, {
    title: `Your week: ${many(posts, 'post')}`,
    body: [
      `${andList(got)}.`,
      ...(before ? [`${many(before, 'engagement')} the week before.`] : []),
      ...(posts > 1 && top[0].engagements
        ? [`The best: ${called(inst, get(inst, top[0].postId))}.`]
        : []),
      // Only once it is reached: a week with fewer is no reason to feel bad.
      ...(aim && aim.out >= aim.posts
        ? [`You reached your goal${aim.inARow ? `, ${aim.inARow + 1} weeks in a row` : ''}.`]
        : []),
      planned(
        inst,
        byChannel.filter((c) => c.posts),
      ),
      ...(soon.length ? [`Coming up: ${andList(soon)}.`] : []),
      ...(paid ? [`Open it for the newest numbers from ${paid.name}.`] : []),
    ].join(' '),
    url: inst.url('analytics?days=7'),
    tag: 'week',
    about: 'news',
  })
}
