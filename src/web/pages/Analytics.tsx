import { keepPreviousData, useQuery } from '@tanstack/react-query'
import * as React from 'react'

import { withoutMarkdown } from '../../app/markdown'
import { andList } from '../../core/words'
import { Chips, PickOne, tooMany, useApp, useRoute } from '../ctx'
import {
  accountName,
  addDays,
  addMonths,
  api,
  byReason,
  errMsg,
  fmtN,
  hoursText,
  monthName,
  orpc,
  parts,
  plural,
  refresh,
  shortDate,
  type State,
  today,
  whenInText,
  wrongDates,
  zoned,
} from '../lib'
import { saveSheet } from '../sheet'
import { ConfirmButton, Icon, Seg, Tile, toast, toastError, useKept, useOneAtATime } from '../ui'
import { Compare } from './Compare'
import { Thumb } from './Media'
import { ShareReport } from './Shared'
import { NumbersPicture } from './TextPicture'

const KINDS: Record<string, string> = {
  words: 'Words only',
  link: 'A link',
  photo: 'One photo',
  photos: 'Several photos',
  video: 'A video',
  poll: 'A poll',
}

/** Kinds of posts, by how a typical one does. */
function Best({
  name,
  rows,
  one,
}: {
  name: string
  rows: { kind: string; posts: number; times: number }[]
  /** One channel is shown. */
  one: boolean
}) {
  if (!rows.length) return null
  // From best to worst: the first one's bar is full.
  const top = rows[0].times || 1
  return (
    <section className="an-sec" aria-label={name}>
      <div className="an-h">
        <h3 className="grow">{name}</h3>
        <span className="muted small">
          Engagements of a typical post, against what {one ? 'this' : 'its'} channel usually gets
        </span>
      </div>
      <ul className="kinds">
        {rows.map((x) => (
          <li key={x.kind}>
            <span>{x.kind}</span>
            <span className="muted">{plural(x.posts, 'post')}</span>
            <span className="share">
              <span style={{ width: `${(x.times / top) * 100}%` }}></span>
            </span>
            <span>{x.times.toFixed(1)}×</span>
          </li>
        ))}
      </ul>
    </section>
  )
}

/** What people did on the page for the link in your bio. */
function LinksPage({
  it,
}: {
  it: NonNullable<Awaited<ReturnType<typeof api.analytics.report>>['linksPage']>
}) {
  const { compose } = useApp()
  return (
    <section className="an-sec">
      <div className="an-h">
        <h3>Your links page</h3>
        <span className="muted small">
          Opened {plural(it.opened, 'time')}, and {plural(it.pressed, 'link')} pressed. Your own
          visits are not counted.
        </span>
      </div>
      <ul className="kinds">
        {it.top.map((x, i) => (
          <li key={i}>
            {x.post ? (
              <button type="button" className="tpost-text" onClick={() => compose({ id: x.post! })}>
                {x.name}
              </button>
            ) : (
              <span>{x.name}</span>
            )}
            <span className="muted">{x.post ? 'Post' : 'Link'}</span>
            <span className="share">
              <span style={{ width: `${(x.pressed / it.top[0].pressed) * 100}%` }}></span>
            </span>
            <span>{fmtN(x.pressed)}</span>
          </li>
        ))}
      </ul>
    </section>
  )
}

/** Clicks on links to the person's own website, by channel and by post. */
function Clicks({
  it,
}: {
  it: NonNullable<Awaited<ReturnType<typeof api.analytics.report>>['clicks']>
}) {
  const { state, compose } = useApp()
  return (
    <section className="an-sec">
      <div className="an-h">
        <h3>Clicks on your links</h3>
        <span className="muted small">
          {plural(it.clicks, 'click')} to your website from your posts. Your own are not counted.
        </span>
      </div>
      <ul className="kinds">
        {it.channels.map((x) => (
          <li key={x.id}>
            <span>{state.channels.find((c) => c.id === x.id)?.name ?? 'A removed channel'}</span>
            <span className="muted">Channel</span>
            <span className="share">
              <span style={{ width: `${(x.clicks / it.channels[0].clicks) * 100}%` }}></span>
            </span>
            <span>{fmtN(x.clicks)}</span>
          </li>
        ))}
      </ul>
      <ul className="kinds">
        {it.top.map((x, i) => (
          <li key={i}>
            {x.post ? (
              <button type="button" className="tpost-text" onClick={() => compose({ id: x.post! })}>
                {x.name}
              </button>
            ) : (
              <span>{x.name}</span>
            )}
            <span className="muted">Post</span>
            <span className="share">
              <span style={{ width: `${(x.clicks / it.top[0].clicks) * 100}%` }}></span>
            </span>
            <span>{fmtN(x.clicks)}</span>
          </li>
        ))}
      </ul>
    </section>
  )
}

/** A count beside the one of the time before. */
const delta = (a: number, b: number) => {
  if (!b) return { delta: a ? 'New' : '–', cls: 'kpi-d' }
  const d = Math.round(((a - b) / b) * 100)
  return {
    delta: `${d >= 0 ? '+' : '−'}${Math.abs(d)}%`,
    cls: d >= 0 ? 'kpi-d kpi-up' : 'kpi-d kpi-down',
  }
}

/** 45 min, 5 h, 3 days. */
const wait = (minutes: number) =>
  minutes < 60
    ? `${minutes} min`
    : minutes < 48 * 60
      ? `${Math.round(minutes / 60)} h`
      : plural(Math.round(minutes / 1440), 'day')
/** Shorter is better, so more of it is no gain. */
const answerTime = ({ minutes, before }: { minutes: number; before: number | null }) => ({
  label: 'Time to answer',
  value: wait(minutes),
  delta: before ? `was ${wait(before)}` : 'New',
  cls: `kpi-d ${!before || minutes === before ? '' : minutes < before ? 'kpi-up' : 'kpi-down'}`,
})

type Business = Awaited<ReturnType<typeof api.analytics.report>>['found'][number]
const FOUND: [key: keyof Business['counts'], label: string][] = [
  ['seen', 'Seen in Search and Maps'],
  ['directions', 'Directions'],
  ['calls', 'Calls'],
  ['website', 'Website visits'],
  ['bookings', 'Bookings'],
  ['orders', 'Food orders'],
  ['menu', 'Menu opened'],
]
/** How people found a business on Google, and what they did then. */
function OnGoogle({ it }: { it: Business }) {
  const { mon, num } = parts(it.until)
  const most = it.searches[0]?.count || 1
  return (
    <section className="an-sec">
      <div className="an-h">
        <h3>{it.name} on Google</h3>
        <span className="muted small">
          The 30 days up to {mon} {num}, against the 30 before.
        </span>
      </div>
      <div className="kpis">
        {FOUND.map(([key, label], i) => {
          const [now, before] = it.counts[key]
          const { delta: change, cls } = delta(now, before)
          // Not every business takes bookings or orders.
          return (
            (i < 4 || now + before > 0) && (
              <div key={key} className="kpi">
                <div className="kpi-l">{label}</div>
                <div className="kpi-v">{fmtN(now)}</div>
                <div className={cls}>{change}</div>
              </div>
            )
          )
        })}
      </div>
      {it.searches.length > 0 && (
        <div>
          <span className="muted small">What people searched for, in the last three months</span>
          <ul className="kinds searches">
            {it.searches.map((x) => (
              <li key={x.words}>
                <span>{x.words}</span>
                <span className="share">
                  <span style={{ width: `${(x.count / most) * 100}%` }}></span>
                </span>
                <span>
                  {x.under && 'under '}
                  {fmtN(x.count)}
                </span>
              </li>
            ))}
          </ul>
        </div>
      )}
    </section>
  )
}

type Day = { date: string; impressions: number; engagements: number }
/** Days added up by week, the last one ending today. The first takes the day left over. */
function weeksOf(days: Day[]) {
  const weeks: Day[] = []
  days.forEach((d, i) => {
    const w = weeks.at(-1)
    if (!w || (i >= 7 && (days.length - i) % 7 === 0)) return weeks.push({ ...d })
    w.impressions += d.impressions
    w.engagements += d.engagements
  })
  return weeks
}

type Dates = { from: string; to: string }
/** The first and the last day to show. What is typed counts once both make sense. */
function PickDates({ value, onChange }: { value: Dates; onChange: (d: Dates) => void }) {
  const { tz } = useApp()
  const [typed, setTyped] = React.useState(value)
  const now = today(tz)
  const wrong = typed.from && typed.to && wrongDates(typed.from, typed.to, now)
  const pick = (next: Dates) => {
    setTyped(next)
    if (!wrongDates(next.from, next.to, now)) onChange(next)
  }
  const day = (key: keyof Dates, name: string) => (
    <input
      className="input"
      type="date"
      aria-label={name}
      max={now}
      value={typed[key]}
      onChange={(e) => pick({ ...typed, [key]: e.target.value })}
    />
  )
  const year = Number(now.slice(0, 4))
  return (
    <div className="row an-dates">
      {day('from', 'First day')} to {day('to', 'Last day')}
      {[year - 1, year].map((y) => {
        const all = { from: `${y}-01-01`, to: y === year ? now : `${y}-12-31` }
        const on = value.from === all.from && value.to === all.to
        return (
          <button
            key={y}
            type="button"
            className={on ? 'anch anch-on' : 'anch'}
            aria-pressed={on}
            onClick={() => pick(all)}
          >
            {y}
          </button>
        )
      })}
      {wrong && (
        <span className="muted small" role="status">
          {wrong}
        </span>
      )}
    </div>
  )
}

/** Adds what was posted by hand, or before Wingpost, on the channels shown. */
function BringIn({ from }: { from: State['channels'] }) {
  const [busy, one] = useOneAtATime()
  const costs = from.find((c) => c.brings?.cost)
  const bring = () =>
    one(async () => {
      let added = 0
      let failed = 0
      for (const c of from)
        try {
          added += (await api.posts.bringIn({ channel: c.id })).added
        } catch (e) {
          failed++
          toastError(new Error(`${c.name}: ${errMsg(e)}`))
        }
      if (added || failed < from.length)
        toast(added ? `${plural(added, 'post')} added` : 'Nothing new: every post is here already')
      if (added) await refresh()
    })
  const text = busy ? 'Adding your posts…' : 'Add my other posts'
  return (
    <section className="an-sec no-print" aria-label="Posts made outside Wingpost">
      <div className="an-h">
        <h3 className="grow">Posts made outside Wingpost</h3>
        {costs ? (
          <ConfirmButton
            className="btn sm"
            again="Click again to pay and add"
            onConfirm={() => void bring()}
          >
            {text}
          </ConfirmButton>
        ) : (
          <button type="button" className="btn sm" disabled={busy} onClick={() => void bring()}>
            {text}
          </button>
        )}
      </div>
      <p className="muted small">
        Posts you made by hand or before Wingpost can count here too: the newest 100 or so of each
        account. They are then listed under Published as well.
        {costs && ` Reading them on ${costs.name} costs ${costs.brings!.cost}.`}
      </p>
    </section>
  )
}

/** `link`: the key of a link you gave someone, who only looks at what is behind it. */
export function Analytics({ link }: { link?: string }) {
  const { state, tz, compose, canWrite } = useApp()
  const { go } = useRoute()
  // The weekly summary opens the week it tells of, the Calendar the best posts of a year.
  const asked = Number(new URLSearchParams(location.search).get('days'))
  const [days, setDays] = useKept<7 | 30 | 'month' | 90 | 365 | 'dates'>(
    'days',
    asked === 7 || asked === 365 ? asked : 30,
  )
  // With 'month': how many months back.
  const [back, setBack] = useKept('back', 1)
  // With 'dates': the first and the last day, the last two weeks to begin with.
  const [dates, setDates] = useKept<Dates>('dates', {
    from: addDays(today(tz), -13),
    to: today(tz),
  })
  // The day under a finger on the chart: a bar is too thin to tap, so it follows the finger.
  const [touched, setTouched] = React.useState<string>()
  const [pick, setCh] = useKept<string | undefined>('channel', undefined)
  // Accounts never connected, and platforms with no numbers, have nothing to show.
  const chans = state.channels.filter((c) => c.enabled && c.account && c.metrics)
  // A channel removed or turned off meanwhile leaves All channels.
  const ch = chans.find((c) => c.id === pick)
  // The channels of one client, say.
  const groups = state.groups.filter((g) => chans.some((c) => g.channels.includes(c.id)))
  const group = groups.find((g) => g.id === pick)
  const only = ch ? [ch.id] : group?.channels
  const there = ch ? ' on this channel' : group ? ' on these channels' : ''
  const month = addMonths(today(tz), -back)
  const period =
    days === 'month' ? { month: month.slice(0, 7) } : days === 'dates' ? dates : { days }
  // The last report stays on screen while another range or channel loads, so the page never blanks.
  const q = useQuery({
    ...(link === undefined
      ? orpc.analytics.report.queryOptions({ input: { ...period, channels: only } })
      : (orpc.analytics.shared.queryOptions({ input: { key: link, ...period } }) as never)),
    placeholderData: keepPreviousData,
  })
  const [saving, one] = useOneAtATime()
  const [drawing, setDrawing] = React.useState(false)
  const [sharing, setSharing] = React.useState(false)
  const shared = canWrite && state.sharedReports.some((x) => x.id === (group?.id ?? 'all'))
  const save = () =>
    one(async () => {
      const { each = [], noImpressions } = await api.analytics.report({
        ...period,
        channels: only,
        all: true,
      })
      const rows = each.map((t) => {
        const c = state.channels.find((x) => x.id === t.channelId)
        const at = zoned(t.at, tz)
        return {
          'Date': `${at.date} ${at.time}`,
          'Channel': c?.name,
          'Account': c && accountName(c),
          'Post': t.text,
          'Link': t.url,
          'Labels': t.labels.join(', '),
          // Empty, not 0, for a platform that does not count them.
          'Impressions': c && noImpressions.includes(c.name) ? null : t.impressions,
          'Engagements': t.engagements,
          'Likes': t.likes,
          'Reposts': t.reposts,
          'Replies': t.replies,
          'Saves': t.saves,
          'Clicks': t.clicks,
          'Watched (seconds)': t.watchedSeconds,
          'Skipped (%)': t.skippedPercent,
        }
      })
      saveSheet(`posts-${today(tz)}.csv`, rows)
    }).catch(toastError)
  const r = q.data
  if (!r)
    return (
      <div className="empty" role="status">
        {q.isError ? 'Could not load the numbers. Try again in a moment.' : 'Loading the numbers…'}
      </div>
    )
  const k = r.kpis.current
  const p = r.kpis.previous
  // A value shown as "–" has nothing to compare either.
  const kpi = (label: string, key: keyof typeof k, value: string) => ({
    label,
    value,
    ...(value === '–' ? { delta: '–', cls: 'kpi-d' } : delta(k[key], p[key])),
  })
  // No platform these posts are on counts impressions (Bluesky, Mastodon): they are left out.
  const uncounted =
    !k.impressions &&
    !p.impressions &&
    r.byChannel.every((c) => !c.posts || r.noImpressions.includes(c.name))
  const kpis = [
    kpi('Posts', 'posts', String(k.posts)),
    kpi('Impressions', 'impressions', r.hasImpressions ? fmtN(k.impressions) : '–'),
    kpi('Engagements', 'engagements', fmtN(k.engagements)),
    kpi('Eng. rate', 'rate', k.impressions ? (k.rate * 100).toFixed(1) + '%' : '–'),
    kpi('Replies', 'replies', fmtN(k.replies)),
    ...(r.answers ? [answerTime(r.answers)] : []),
  ].filter((x) => !uncounted || !['Impressions', 'Eng. rate'].includes(x.label))
  // Nothing went out in this time or the one before it: one line says more than empty charts.
  const none = !k.posts && !p.posts && !r.top.length && !r.noNumbers.length
  const brings = chans.filter((c) => c.brings && (!only || only.includes(c.id)))
  const bringIn = canWrite && brings.length > 0 && <BringIn from={brings} />
  const metric = r.hasImpressions ? 'impressions' : 'engagements'
  // A year in weeks: a bar for each day would be too thin.
  const year = r.days.length > 90
  const bars = year ? weeksOf(r.days) : r.days
  // A round, even top, so the middle line is a whole number (2, 1, 0 with no data).
  const max = Math.max(2, ...bars.map((d) => d[metric]))
  const step = 10 ** Math.floor(Math.log10(max))
  const top = Math.ceil(max / step) * step
  const nice = top % 2 ? top + 1 : top
  const slide = (e: React.PointerEvent) => {
    if (e.pointerType !== 'touch') return
    const { left, width } = e.currentTarget.getBoundingClientRect()
    const i = Math.floor(((e.clientX - left) / width) * bars.length)
    setTouched(bars[Math.max(0, Math.min(i, bars.length - 1))].date)
  }
  const few = bars.length <= 7
  const every = few ? 1 : Math.ceil(bars.length / 6)
  const before = days === 365 ? 'year' : days === 'month' ? 'month' : plural(r.days.length, 'day')
  const shown = ({ date }: Day) => {
    const d = parts(date)
    return `${d.mon} ${d.num}, ${d.year}`
  }
  // Where a browser translated the page, new words show only in new elements.
  const words = (of: unknown) => (link === undefined ? undefined : String(of))
  const followers = r.followers.reduce((n, x) => n + x.count, 0)
  // What the days are called on a picture: "2026" for all of a year.
  const [from, to] = [r.days[0].date, r.days.at(-1)!.date]
  const named =
    days === 'month'
      ? monthName(month)
      : days !== 'dates'
        ? days === 365
          ? 'The last 12 months'
          : `The last ${days} days`
        : from.endsWith('-01-01') && to === `${from.slice(0, 4)}-12-31`
          ? from.slice(0, 4)
          : from.endsWith('-01-01') && to === today(tz)
            ? `${from.slice(0, 4)} so far`
            : `${shown(r.days[0])} to ${shown(r.days.at(-1)!)}`
  const heatMax = Math.max(...r.heat.cells.flat()) || 1
  const best = r.heat.best
  const online = link === undefined ? r.byChannel.filter((c) => c.followersOnline) : []
  return (
    <div className={uncounted ? 'an an-few' : 'an'}>
      <p key={words([r.days[0].date, r.days.length, days])} className="print-only">
        {link === undefined && `${ch ? accountName(ch) : (group?.name ?? 'All channels')}, `}
        {shown(r.days[0])} to {shown(r.days.at(-1)!)}, compared with the {before} before
      </p>
      <div className="an-tool">
        <Seg
          value={days}
          options={([7, 30, 'month', 90, 365, 'dates'] as const).map((d) => [
            d,
            d === 'month' ? 'Month' : d === 'dates' ? 'Dates' : d === 365 ? '1 year' : `${d} days`,
          ])}
          onChange={setDays}
          label="Time range"
        />
        {days === 'dates' && <PickDates value={dates} onChange={setDates} />}
        {days === 'month' && (
          <div className="row">
            <button
              type="button"
              className="ghost icon"
              aria-label="Previous month"
              onClick={() => setBack(back + 1)}
            >
              <Icon n="back" />
            </button>
            <span className="an-month" aria-live="polite">
              <span key={month}>{monthName(month)}</span>
            </span>
            <button
              type="button"
              className="ghost icon"
              aria-label="Next month"
              disabled={back === 1}
              onClick={() => setBack(back - 1)}
            >
              <Icon n="next" />
            </button>
          </div>
        )}
        {link !== undefined ? null : tooMany(groups, chans) ? (
          <PickOne groups={groups} channels={chans} value={(ch ?? group)?.id} onChange={setCh} />
        ) : (
          (chans.length > 1 || ch) && (
            <div className="an-chs">
              <button
                type="button"
                className={!only ? 'anch anch-on' : 'anch'}
                aria-pressed={!only}
                onClick={() => setCh(undefined)}
              >
                All channels
              </button>
              {groups.map((g) => (
                <button
                  key={g.id}
                  type="button"
                  className={group === g ? 'anch anch-on' : 'anch'}
                  aria-pressed={group === g}
                  onClick={() => setCh(g.id)}
                >
                  <span className="one-line">{g.name}</span>
                </button>
              ))}
              {chans.map((c) => (
                <button
                  key={c.id}
                  type="button"
                  className={ch === c ? 'anch anch-on' : 'anch'}
                  aria-pressed={ch === c}
                  title={accountName(c)}
                  onClick={() => setCh(c.id)}
                >
                  <Tile id={c.platform} short={c.short} size="xs" title={c.name} />
                  <span className="one-line">{accountName(c)}</span>
                </button>
              ))}
            </div>
          )
        )}
        <div className="an-from">
          <span
            key={words(+(r.fetchedAt ?? 0))}
            className="muted small"
            title={
              link === undefined
                ? 'Numbers are fetched when you open this page: at most every 15 minutes, once a day for posts older than two days, and once a week for those over a month old. On X, where reading them costs money, that is once more and then never.'
                : undefined
            }
          >
            {r.fetchedAt
              ? `Numbers from ${whenInText(r.fetchedAt, tz)}`
              : !none && 'No numbers yet'}
          </span>
          {!none && (
            <button type="button" className="btn sm" onClick={() => window.print()}>
              Print or save as PDF
            </button>
          )}
          {link === undefined && k.posts > 0 && (
            <button type="button" className="btn sm" onClick={() => setDrawing(true)}>
              <Icon n="image" /> Make a picture
            </button>
          )}
          {canWrite && !ch && (!none || r.found.length > 0 || shared) && (
            <button type="button" className="btn sm" onClick={() => setSharing(true)}>
              <Icon n="globe" /> {shared ? 'Shared' : 'Share'}
            </button>
          )}
          {/* A group deleted on another device meanwhile: the link shown is not that of every channel. */}
          {sharing && (
            <ShareReport key={group?.id} group={group} onClose={() => setSharing(false)} />
          )}
          {drawing && (
            <NumbersPicture
              numbers={{
                title: named,
                who: ch ? accountName(ch) : (group?.name ?? ''),
                rows: [
                  ...kpis
                    .filter((x) => !['–', '0', '0.0%'].includes(x.value))
                    .map(({ label, value }) => ({
                      label: label === 'Eng. rate' ? 'Engagement rate' : label,
                      value,
                    })),
                  ...(followers ? [{ label: 'Followers', value: fmtN(followers) }] : []),
                ],
                bars: bars.map((d) => d[metric]),
                by: `${r.hasImpressions ? 'Impressions' : 'Engagements'} by ${year ? 'week' : 'day'}`,
              }}
              onDone={(made) => {
                // Closed first, so that Back closes only the composer.
                setDrawing(false)
                compose({ media: made })
              }}
              onClose={() => setDrawing(false)}
            />
          )}
        </div>
      </div>
      <React.Fragment key={words([r.days[0].date, r.days.length, +(r.fetchedAt ?? 0)])}>
        {byReason(r.failed).map((f) => (
          <div key={f.error} className="qpaused" role="status">
            <Icon n="warn" />
            <span className="grow">
              Numbers from {f.names} could not be fetched: {f.error}
            </span>
          </div>
        ))}
        {none ? (
          <>
            <div className="empty">No published posts{there} in this range.</div>
            {/* What a newcomer can do about it. */}
            {bringIn}
          </>
        ) : (
          <>
            <div className="kpis">
              {kpis.map((x) => (
                <div key={x.label} className="kpi">
                  <div className="kpi-l">{x.label}</div>
                  <div className="kpi-v">{x.value}</div>
                  <div className={x.cls} title={`Compared with the previous ${before}`}>
                    {x.delta}
                  </div>
                </div>
              ))}
            </div>
            <section className="an-sec">
              <div className="an-h">
                <h3>{r.hasImpressions ? 'Impressions' : 'Engagements'}</h3>
                <span className="muted small">
                  {year ? 'Per week, by the week' : 'Per day, by the day'} each post went out
                  {r.noImpressions.length > 0 &&
                    `. ${andList(r.noImpressions)} ${r.noImpressions.length > 1 ? 'do' : 'does'} not report impressions`}
                  {r.noViews.map((why) => `. ${why}`)}
                  {link !== undefined &&
                    r.notRead.length > 0 &&
                    `. The newest posts on ${andList(r.notRead)} are not counted yet`}
                  {r.noNumbers.length > 0 &&
                    `. ${andList(r.noNumbers)} ${r.noNumbers.length > 1 ? 'have' : 'has'} no numbers, so ${r.noNumbers.length > 1 ? 'they are' : 'it is'} left out`}
                  .
                </span>
              </div>
              <div className="chart">
                <div className="yax">
                  <span>{fmtN(nice)}</span>
                  <span>{fmtN(nice / 2)}</span>
                  <span>0</span>
                </div>
                <div className="plot">
                  <div className="gridl">
                    <span></span>
                    <span></span>
                    <span></span>
                  </div>
                  <div className="bars" onPointerDown={slide} onPointerMove={slide}>
                    {bars.map((d, i) => {
                      const pd = parts(d.date)
                      // Over its bar, and never past either end of the chart.
                      const at = (i / (bars.length - 1)) * 100
                      return (
                        <button
                          key={d.date}
                          type="button"
                          className={d.date === touched ? 'bar bar-on' : 'bar'}
                          aria-label={`${year ? 'Week from ' : ''}${pd.mon} ${pd.num}: ${plural(d[metric], metric.slice(0, -1))}`}
                        >
                          <span
                            className="bar-fill"
                            style={{ height: `${(d[metric] / nice) * 100}%` }}
                          ></span>
                          <span
                            className="tip"
                            style={{ left: `${at}%`, transform: `translate(-${at}%, -100%)` }}
                          >
                            <strong>{fmtN(d[metric])}</strong>
                            <span>
                              {year ? 'Week from' : `${pd.dow},`} {pd.mon} {pd.num}
                            </span>
                          </span>
                        </button>
                      )
                    })}
                  </div>
                </div>
                <div></div>
                {/* A week's dates on the smallest phones: every other one, so none run together. */}
                <div className={few && bars.length > 4 ? 'xax xax-7' : 'xax'}>
                  {bars.map((d, i) => {
                    const pd = parts(d.date)
                    // Counted back from the newest day, so the last day always has its date.
                    const back = bars.length - 1 - i
                    const cls =
                      back === 0 ? 'xax-last' : back === every && every > 1 ? 'xax-prev' : undefined
                    return (
                      <span key={d.date} className={cls}>
                        {back % every === 0 ? `${pd.mon} ${pd.num}` : ''}
                      </span>
                    )
                  })}
                </div>
              </div>
            </section>
            <section className="an-sec">
              <div className="an-h">
                <h3 className="grow">Top posts</h3>
                {r.top.length > 0 && link === undefined && (
                  <button
                    type="button"
                    className="btn sm"
                    disabled={saving}
                    onClick={() => void save()}
                  >
                    <Icon n="download" /> Download all as CSV
                  </button>
                )}
              </div>
              <div className="tops">
                <div className="trow trow-h">
                  <span>#</span>
                  <span>Post</span>
                  <span>Impressions</span>
                  <span>Engagements</span>
                </div>
                {r.top.map((t, i) => (
                  <div key={t.postId} className="trow">
                    <span className="muted">{i + 1}</span>
                    <span className="tpost-row">
                      {/* Its place is kept, so that the words line up. */}
                      {r.top.some((x) => x.file) && (
                        <span className="ctx-pic">{t.file && <Thumb m={t.file} size={18} />}</span>
                      )}
                      <span className="tpost">
                        {link === undefined ? (
                          <button
                            type="button"
                            className="tpost-text"
                            onClick={() => compose({ id: t.postId, show: t.channels[0] })}
                          >
                            {withoutMarkdown(t.text)}
                          </button>
                        ) : t.url ? (
                          <a className="tpost-text" href={t.url} target="_blank" rel="noreferrer">
                            {withoutMarkdown(t.text)}
                          </a>
                        ) : (
                          <span className="tpost-text">{withoutMarkdown(t.text)}</span>
                        )}
                        <span className="tpost-meta">
                          <span className="chs">
                            <Chips ids={t.channels} />
                          </span>
                          <span className="muted small">{shortDate(t.at, tz)}</span>
                        </span>
                      </span>
                    </span>
                    <span>{t.impressions ? fmtN(t.impressions) : '–'}</span>
                    <span>{fmtN(t.engagements)}</span>
                  </div>
                ))}
                {!r.top.length && (
                  <div className="empty">
                    {r.noNumbers.length
                      ? `No posts with numbers${there} in this range.`
                      : `No published posts${there} in this range.`}
                  </div>
                )}
              </div>
            </section>
            <div className="an-2">
              <div className="an-col">
                <section className="an-sec">
                  <div className="an-h">
                    <h3>By channel</h3>
                  </div>
                  <div className="cht">
                    <div className="chrow chrow-h">
                      <span>Channel</span>
                      <span>Posts</span>
                      <span>Impressions</span>
                      <span>Eng. rate</span>
                      <span>Engagements</span>
                    </div>
                    {r.byChannel.map((x) => (
                      <div key={x.id} className="chrow">
                        <span className="chn" title={x.account ?? x.name}>
                          <Tile id={x.platform} short={x.short} size="sm" title={x.name} />
                          <span className="one-line">{x.account ?? x.name}</span>
                        </span>
                        <span>{x.posts}</span>
                        <span>{x.impressions ? fmtN(x.impressions) : '–'}</span>
                        <span>{x.impressions ? (x.rate * 100).toFixed(1) + '%' : '–'}</span>
                        {/* What every channel reports, so what they are compared by. */}
                        <span className="cheng">
                          <span>{fmtN(x.engagements)}</span>
                          <span className="share">
                            <span
                              style={{ width: `${(x.engagements / (k.engagements || 1)) * 100}%` }}
                            ></span>
                          </span>
                        </span>
                      </div>
                    ))}
                  </div>
                </section>
                <Best
                  name="What does best"
                  rows={r.kinds.map((x) => ({ ...x, kind: KINDS[x.kind] }))}
                  one={!!ch}
                />
                <Best name="Your labels" rows={r.labels} one={!!ch} />
                <Best name="Your hashtags" rows={r.hashtags} one={!!ch} />
              </div>
              <section className="an-sec">
                <div className="an-h">
                  <h3 className="grow">When your posts do best</h3>
                  <span className="muted small">
                    {best ? `Best: ${best}h` : 'No best hours yet'}
                  </span>
                  {best && link === undefined && (
                    <button type="button" className="btn sm" onClick={() => go('queue?times')}>
                      <Icon n="clock" /> Posting times
                    </button>
                  )}
                </div>
                <div className="hmap">
                  <div className="hm-row hm-head">
                    <span></span>
                    {r.heat.blocks.map((b) => (
                      <span key={b}>{b}</span>
                    ))}
                  </div>
                  {r.heat.cells.map((row, i) => (
                    <div key={i} className="hm-row">
                      <span className="hm-day">{r.heat.dows[i]}</span>
                      {row.map((v, j) => {
                        const lv = v ? Math.min(4, 1 + Math.floor((v / heatMax) * 4)) : 0
                        const of = r.heat.posts[i][j]
                        const tip = `${r.heat.dows[i]} ${r.heat.blocks[j]}h: ${of ? `typically ${v.toFixed(1)}× the usual (${plural(of, 'post')})` : 'no posts'}`
                        return (
                          <span key={j} className={`hm hm-${lv}`} title={tip}>
                            <span className="sr">{tip}</span>
                          </span>
                        )
                      })}
                    </div>
                  ))}
                </div>
                {online.length > 0 && (
                  <p className="muted small">
                    Most followers are online on{' '}
                    {online.map((c) => `${c.name} ${hoursText(c.followersOnline!)}`).join('; on ')}.
                  </p>
                )}
                <div className="hm-legend">
                  <span className="muted small">Less</span>
                  <span className="hm hm-0"></span>
                  <span className="hm hm-1"></span>
                  <span className="hm hm-2"></span>
                  <span className="hm hm-3"></span>
                  <span className="hm hm-4"></span>
                  <span className="muted small">More engagement for a typical post</span>
                </div>
              </section>
            </div>
          </>
        )}
        {r.followers.length > 0 && (
          <section className="an-sec">
            <div className="an-h">
              <h3>Followers</h3>
              <span className="muted small no-print">
                Counted once a day
                {link === undefined &&
                  r.followers.some((x) => ['x', 'zernio-x'].includes(x.platform)) &&
                  ', but on X only when you look here, as it charges for it'}
                .
              </span>
            </div>
            <div className="fans">
              {r.followers.map((x) => (
                <div key={x.id} className="fan">
                  <span className="chn" title={x.account ?? x.name}>
                    <Tile id={x.platform} short={x.short} size="sm" title={x.name} />
                    <span className="one-line">{x.account ?? x.name}</span>
                  </span>
                  {/* Two counts say no more than the change beside them. */}
                  {x.days.length > 2 && <Trend days={x.days} />}
                  <strong>{x.count.toLocaleString('en-US')}</strong>
                  {x.change !== null && (
                    <span
                      className={`small ${x.change > 0 ? 'kpi-up' : x.change < 0 ? 'kpi-down' : 'muted'}`}
                    >
                      {x.change
                        ? `${x.change > 0 ? '+' : '−'}${Math.abs(x.change).toLocaleString('en-US')}`
                        : 'No change'}{' '}
                      since {parts(x.since).mon} {parts(x.since).num}
                    </span>
                  )}
                </div>
              ))}
            </div>
            {r.followers.map((x) => x.audience && <Who key={x.id} of={x} who={x.audience} />)}
          </section>
        )}
        {r.regulars.length > 0 && (
          <section className="an-sec" aria-label="Who writes to you most">
            <div className="an-h">
              <h3>Who writes to you most</h3>
              <span className="muted small">Comments, replies and mentions in this time.</span>
            </div>
            <div className="fans">
              {r.regulars.map((x) => {
                const c = state.channels.find((c) => c.id === x.channelId)
                return (
                  <button
                    key={`${x.channelId} ${x.handle ?? x.name}`}
                    type="button"
                    className="fan fan-go"
                    onClick={() => go(`inbox?c=${encodeURIComponent(x.key)}`)}
                  >
                    <span className="chn" title={x.handle ?? undefined}>
                      {c && <Tile id={c.platform} short={c.short} size="sm" title={c.name} />}
                      <span className="one-line">{x.name}</span>
                    </span>
                    <strong>{x.messages}</strong>
                  </button>
                )
              })}
            </div>
          </section>
        )}
        {link === undefined && (
          <Compare from={chans.filter((c) => c.compare && (!only || only.includes(c.id)))} />
        )}
        {r.found.map((x) => (
          <OnGoogle key={x.id} it={x} />
        ))}
        {r.clicks && <Clicks it={r.clicks} />}
        {r.linksPage && <LinksPage it={r.linksPage} />}
      </React.Fragment>
      {!none && bringIn}
    </div>
  )
}

type Fans = Awaited<ReturnType<typeof api.analytics.report>>['followers'][number]
const GENDERS: Record<string, string> = { F: 'Women', M: 'Men', U: 'Not known' }
const countries = new Intl.DisplayNames('en', { type: 'region' })
/** Who follows an account, or watches it: the largest groups, each as a bar. */
function Who({ of, who }: { of: Fans; who: NonNullable<Fans['audience']> }) {
  const lists: [title: string, rows: typeof who.city, name?: (id: string) => string][] = [
    ['Countries', who.country, (id) => (/^[A-Z]{2}$/.test(id) ? countries.of(id)! : id)],
    ['Cities', who.city],
    ['Ages', who.age, (id) => id.replace('-', '–')],
    ['Genders', who.gender, (id) => GENDERS[id[0].toUpperCase()] ?? GENDERS.U],
  ]
  return (
    <div className="crowd">
      <h4>
        Who {who.of === 'viewers' ? 'watches' : 'follows'} {of.account ?? of.name}
      </h4>
      <div className="crowd-lists">
        {lists.map(
          ([title, rows, name = String]) =>
            rows.length > 0 && (
              <div key={title}>
                <span className="muted small">{title}</span>
                <ul>
                  {rows.map((x) => (
                    <li key={x.name}>
                      <span className="one-line">{name(x.name)}</span>
                      <span>{x.percent}%</span>
                      <i style={{ width: `${x.percent}%` }} />
                    </li>
                  ))}
                </ul>
              </div>
            ),
        )}
      </div>
    </div>
  )
}

/** Counts as a small line over time: a day with none is passed over, and the last has a dot. */
function Trend({ days }: { days: { day: string; count: number }[] }) {
  const [w, h, edge] = [64, 22, 3]
  const at = days.map((d) => +new Date(d.day))
  const counts = days.map((d) => d.count)
  const [low, high] = [Math.min(...counts), Math.max(...counts)]
  const place = (v: number, from: number, to: number, size: number) =>
    edge + (to > from ? (v - from) / (to - from) : 0.5) * (size - 2 * edge)
  const points = days.map((d, i) => [
    place(at[i], at[0], at.at(-1)!, w),
    h - place(d.count, low, high, h),
  ])
  const [x, y] = points.at(-1)!
  return (
    <svg className="fan-trend" width={w} height={h} aria-hidden="true">
      <polyline points={points.map((p) => p.join()).join(' ')} />
      <circle cx={x} cy={y} r="2.5" />
    </svg>
  )
}
