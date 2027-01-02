import { keepPreviousData, useQuery } from '@tanstack/react-query'
import * as React from 'react'

import type { WeekStart } from '../../app/time'
import { byName } from '../../core/words'
import { Bars, Chips, ShowFor, useApp, useRoute } from '../ctx'
import {
  addDays,
  addMonths,
  api,
  canChangePost,
  clock,
  fromZoned,
  hourLabel,
  isDate,
  isPhone,
  monthName,
  orpc,
  parts,
  plural,
  pollPosts,
  type Post,
  postAt,
  postsByDay,
  postText,
  stateOf,
  today,
  whenInText,
  willNot,
  zoned,
} from '../lib'
import { act, Icon, toast, useMinute, useUndo } from '../ui'
import { droppedIn } from '../uploads'
import { DayNotes } from './DayNotes'
import { Grid, Views } from './Grid'
import { Thumb } from './Media'

// The week shows 8 AM to 10 PM, and earlier or later hours when a post that week needs them.
const HSTART = 8,
  HEND = 22,
  HH = 44,
  CARD = 46
/** The hours the week showed last on this device. */
function savedHours(): [number, number] {
  try {
    const [a, b] = localStorage.getItem('cal:hours')!.split('-').map(Number)
    if (a >= 0 && a <= HSTART && b >= HEND && b <= 24) return [a, b]
  } catch {}
  return [HSTART, HEND]
}
const hoursIn = (t: string) => {
  const [h, m] = t.split(':').map(Number)
  return h + m / 60
}
const topOf = (t: string, start: number, end: number) =>
  Math.max(0, Math.min((hoursIn(t) - start) * HH, (end - start) * HH - CARD))
/**
 * Posts closer together than a card's height go side by side, so none hides another: each gets a
 * lane, and every post in an overlapping group gets the group's number of lanes.
 */
function lanes(tops: number[]) {
  const out = tops.map(() => ({ lane: 0, of: 1, group: 0 }))
  let group: number[] = []
  let ends: number[] = []
  let end = -Infinity
  let n = 0
  const close = () => {
    for (const i of group) Object.assign(out[i], { of: ends.length, group: n })
    n++
    group = []
    ends = []
  }
  for (const i of tops.map((_, i) => i).toSorted((a, b) => tops[a] - tops[b])) {
    if (tops[i] >= end) close()
    let lane = ends.findIndex((e) => e <= tops[i])
    if (lane < 0) lane = ends.push(0) - 1
    ends[lane] = tops[i] + HH
    end = Math.max(end, ends[lane])
    out[i].lane = lane
    group.push(i)
  }
  close()
  return out
}
/** Side by side at most: past that, the last place lists the rest ("+2 more"). */
const MAX_LANES = 3
/** The first day of the week `iso` is in. */
const weekOf = (iso: string, first: WeekStart) => {
  const at = { Sunday: 0, Monday: 1, Saturday: 6 }[first]
  return addDays(iso, -((parts(iso).dowIdx - at + 7) % 7))
}

/** What a card's colour shows, for screen readers. */
const said = (p: Post & { again: boolean }) => (p.again ? 'Goes out again' : stateOf(p))
const snippet = (p: Post) => postText(p).slice(0, 120)
/** ", 1 failed": on a phone a failed post is only a red dot, so the day's name says it. */
const failedOf = (list: Post[]) => {
  const n = list.filter((x) => x.status === 'failed').length
  const will = list.filter(willNot).length
  return `${n ? `, ${n} failed` : ''}${will ? `, ${will} will not go out` : ''}`
}
export function Calendar() {
  const { path, go } = useRoute()
  return path === 'grid' ? (
    <Grid
      pick={(v) => {
        keepView(v)
        go('')
      }}
    />
  ) : (
    <Dates />
  )
}

/** The view the Calendar opens in next. */
function keepView(v: 'week' | 'month') {
  try {
    localStorage.setItem('cal:view', v)
  } catch {}
}

function Dates() {
  const { state, tz, compose, scope, canDraft, showChannels, showLabel, setShow } = useApp()
  const { go } = useRoute()
  useMinute()
  const t = today(tz)
  const [view, setView] = React.useState<'week' | 'month'>(() => {
    if (history.state?.view) return history.state.view
    try {
      return localStorage.getItem('cal:view') === 'month' ? 'month' : 'week'
    } catch {
      return 'week'
    }
  })
  const pickView = (v: 'week' | 'month') => {
    setView(v)
    keepView(v)
  }
  // The day looked at is in the address (?d=), so Back from another page and a reload return to it.
  // Today is not kept as a date: a calendar left open overnight moves on with it.
  const inAddress = () => {
    const d = new URLSearchParams(location.search).get('d')
    // A mistyped date (2026-13-01) in a link opens this week.
    return d && isDate(d) && d !== t ? d : null
  }
  const [picked, setPicked] = React.useState(inAddress)
  const anchor = picked ?? t
  const setAnchor = (d: string) => setPicked(d === today(tz) ? null : d)
  React.useEffect(() => {
    const u = new URL(location.href)
    if (picked) u.searchParams.set('d', picked)
    else u.searchParams.delete('d')
    if (u.href !== location.href || history.state?.view !== view)
      history.replaceState({ ...history.state, view }, '', u)
  }, [picked, view])
  // Back from a day opened in the month goes to the month.
  const onStep = React.useEffectEvent(() => {
    if (!history.state?.view) return
    setPicked(inAddress())
    pickView(history.state.view)
  })
  React.useEffect(() => {
    const step = () => onStep()
    addEventListener('popstate', step)
    return () => removeEventListener('popstate', step)
  }, [])
  // The "+N more" list open in the week, as "day:group".
  const [more, setMore] = React.useState<string | null>(null)
  const [dragId, setDragId] = React.useState<string | null>(null)
  // When the dragged post was set when the drag started.
  const dragFrom = React.useRef(0)
  const [over, setOver] = React.useState<string | null>(null)

  // The month grid starts with the week the 1st is in (addMonths(x, 0) is the 1st).
  const start = weekOf(view === 'week' ? anchor : addMonths(anchor, 0), state.general.weekStart)
  const nDays = view === 'week' ? 7 : 42
  const from = fromZoned(start, '00:00', tz),
    to = fromZoned(addDays(start, nDays), '00:00', tz)
  const q = useQuery({
    ...orpc.posts.calendar.queryOptions({
      input: { from, to, channels: showChannels ?? undefined, label: showLabel ?? undefined },
    }),
    refetchInterval: pollPosts(state),
  })
  // A draft with no time yet is on no day.
  const posts = React.useMemo(
    () =>
      (q.data ?? [])
        .filter((p) => p.status !== 'draft' || p.scheduledAt)
        .map((p) => ({
          ...p,
          key: p.again ? `${p.id} ${+postAt(p)}` : p.id,
          look: p.again ? 'repeat' : willNot(p) ? 'failed' : p.status,
        })),
    [q.data],
  )
  // Work out each post's day and time once, not on every render (dragging re-renders a lot).
  const byDay = React.useMemo(() => postsByDay(posts, tz), [posts, tz])

  const others = useQuery(
    orpc.otherCalendars.days.queryOptions({
      input: { from: start, to: addDays(start, nDays - 1) },
      placeholderData: keepPreviousData,
      staleTime: 10 * 60_000,
    }),
  )
  /** Holidays and events of other calendars on a day, in one line. */
  const onDay = (d: string) =>
    (others.data ?? [])
      .filter((x) => x.date === d)
      .map((x) => (x.time ? `${clock(x.time)} ${x.title}` : x.title))
      .join(' · ')

  // A day in the month opens in the week view, where every post on it shows.
  // On a phone the week is a long list: it opens at the day tapped.
  const jump = React.useRef<string | null>(null)
  const showDay = (d: string) => {
    const day = document.querySelector(`.ag-day[data-day="${d}"]`)
    day?.scrollIntoView()
    return !!day
  }
  const openWeek = (d: string) => {
    history.pushState(null, '')
    setAnchor(d)
    pickView('week')
    jump.current = d
  }
  // Once the week's posts are in, so the days above it no longer grow.
  React.useEffect(() => {
    const d = jump.current
    if (!d || !q.data) return
    jump.current = null
    if (isPhone()) showDay(d)
  }, [view, anchor, q.data])
  // Moving on (arrows, Today) drops a jump to a day picked in the month not yet made.
  const moveTo = (d: string) => {
    jump.current = null
    setAnchor(d)
  }
  const step = (n: number) =>
    moveTo(view === 'week' ? addDays(anchor, 7 * n) : addMonths(anchor, n))
  const days = Array.from({ length: 7 }, (_, i) => addDays(start, i))
  const a = parts(days[0]),
    b = parts(days[6])
  const label =
    view === 'month'
      ? monthName(anchor)
      : a.year !== b.year
        ? `${a.mon} ${a.num}, ${a.year} – ${b.mon} ${b.num}, ${b.year}`
        : `${a.mon} ${a.num} – ${a.mon === b.mon ? '' : `${b.mon} `}${b.num}, ${b.year}`
  // The month's own days only: the grid also shows the ends of the months around it.
  const counts: Record<string, number> = {}
  const mix = new Map<string, number>()
  let bare = 0
  for (const [d, list] of byDay)
    if (view === 'week' || d.startsWith(anchor.slice(0, 7)))
      for (const p of list) {
        const s =
          p.look === 'publishing'
            ? 'scheduled'
            : p.look === 'deleting'
              ? 'published'
              : p.look === 'failed' && willNot(p)
                ? 'willNot'
                : p.look
        counts[s] = (counts[s] ?? 0) + 1
        for (const l of p.labels) mix.set(l, (mix.get(l) ?? 0) + 1)
        if (!p.labels.length) bare++
      }
  const sum =
    [
      counts.scheduled && `${counts.scheduled} scheduled`,
      counts.repeat && plural(counts.repeat, 'repeat'),
      counts.draft && plural(counts.draft, 'draft'),
      counts.published && `${counts.published} published`,
      counts.failed && `${counts.failed} failed`,
      counts.willNot && `${counts.willNot} will not go out`,
    ]
      .filter(Boolean)
      .join(' · ') || 'Nothing planned'

  const endDrag = () => {
    setDragId(null)
    setOver(null)
  }
  // Moved or deleted meanwhile (by an agent, in another tab): its card may be gone, and with it
  // the end of the drag, which would leave every other card clicking through to its hour.
  React.useEffect(() => {
    if (!dragId) return
    const p = q.data?.find((x) => x.id === dragId)
    if (!p || +postAt(p) !== dragFrom.current) endDrag()
  }, [dragId, q.data])
  const [notes, setNotes] = React.useState(false)
  const undo = useUndo()
  async function drop(date: string, time?: string) {
    const id = dragId
    endDrag()
    const p = posts.find((x) => x.id === id)
    if (!p) return toast('This post was moved or deleted meanwhile.')
    const old = zoned(postAt(p), tz)
    // Let go where it was (in the week, its own hour): nothing moved.
    if (date === old.date && (time ?? old.time).slice(0, 2) === old.time.slice(0, 2)) return
    const at = fromZoned(date, time ?? old.time, tz)
    const move = (at: Date) => api.posts.move({ id: p.id, at })
    await act(move(at), () => {
      const said = `Moved to ${whenInText(at, tz)}`
      const was = p.scheduledAt
      // A time gone by cannot be taken again.
      if (!was || (p.status !== 'draft' && +was < Date.now())) toast(said)
      else undo(said, () => void act(move(was), `Back to ${whenInText(was, tz)}`))
    })
  }
  const dragProps = (p: (typeof posts)[number]) => ({
    draggable: !p.again && canChangePost(scope, p.status),
    onDragStart: (e: React.DragEvent) => {
      e.dataTransfer.effectAllowed = 'move'
      e.dataTransfer.setData('text/plain', p.id)
      dragFrom.current = +postAt(p)
      setDragId(p.id)
    },
    onDragEnd: endDrag,
  })
  // A day or hour a post can be dropped on, or photos from the computer for a new one.
  const dropZone = (key: string, date: string, time?: string) => ({
    onDragOver: (e: React.DragEvent) => {
      if (dragId || (canDraft && e.dataTransfer.types.includes('Files'))) {
        e.preventDefault()
        setOver(key)
      }
    },
    onDragLeave: () => setOver(null),
    onDrop: (e: React.DragEvent) => {
      e.preventDefault()
      setOver(null)
      const { files } = droppedIn(e.dataTransfer)
      if (dragId) void drop(date, time)
      else if (canDraft && files.length) compose({ date, time, files })
    },
  })
  const nowZ = zoned(new Date(), tz)
  const weekTimes = days.flatMap((d) => (byDay.get(d) ?? []).map((x) => hoursIn(x.at.time)))
  // While a week loads it shows the hours of the last one: posts at 6 AM each day would push the
  // whole week down, away from under a click.
  const lastHours = React.useRef(savedHours())
  const [hStart, hEnd] = q.data
    ? [
        Math.min(HSTART, ...weekTimes.map(Math.floor)),
        Math.min(24, Math.max(HEND, ...weekTimes.map((h) => Math.ceil(h + CARD / HH)))),
      ]
    : lastHours.current
  React.useEffect(() => {
    if (!q.data || view !== 'week') return
    lastHours.current = [hStart, hEnd]
    try {
      localStorage.setItem('cal:hours', `${hStart}-${hEnd}`)
    } catch {}
  }, [q.data, view, hStart, hEnd])
  const hours = Array.from({ length: hEnd - hStart }, (_, i) => hStart + i)
  const nowH = hoursIn(nowZ.time)

  return (
    <>
      <div className="cal-tool">
        <div className="row">
          <button
            type="button"
            className="ghost icon"
            aria-label={view === 'week' ? 'Previous week' : 'Previous month'}
            onClick={() => step(-1)}
          >
            <Icon n="back" />
          </button>
          <button
            type="button"
            className="btn sm"
            onClick={() => {
              const d = today(tz)
              moveTo(d)
              // On a phone the week is a long list: today may be far down.
              if (view === 'week' && isPhone() && !showDay(d)) jump.current = d
            }}
          >
            Today
          </button>
          <button
            type="button"
            className="ghost icon"
            aria-label={view === 'week' ? 'Next week' : 'Next month'}
            onClick={() => step(1)}
          >
            <Icon n="next" />
          </button>
        </div>
        <div className="cal-range">{label}</div>
        <span className="muted small cal-sum">
          {q.data && sum}
          {state.undated > 0 && !showChannels && !showLabel && (
            <>
              {' · '}
              <button type="button" className="link" onClick={() => go('queue?filter=draft')}>
                {plural(state.undated, 'draft')} with no time
              </button>
            </>
          )}
        </span>
        {canDraft && (
          <button type="button" className="btn sm" onClick={() => setNotes(true)}>
            Notes
          </button>
        )}
        <ShowFor />
        <Views value={view} pick={pickView} />
      </div>
      {state.general.weeklyGoal > 0 && <Goal />}
      {/* Whether it is all offers and no tips. */}
      {mix.size > 0 && !showLabel && (
        <p className="small muted cal-mix">
          By label:{' '}
          {[...mix]
            .toSorted((a, b) => b[1] - a[1] || byName(a[0], b[0]))
            .map(([l, n], i) => (
              <React.Fragment key={l}>
                {i > 0 && ' · '}
                <button type="button" className="link" onClick={() => setShow(`l:${l}`)}>
                  {l}
                </button>{' '}
                {n}
              </React.Fragment>
            ))}
          {bare > 0 && ` · none ${bare}`}
        </p>
      )}
      <Bars />
      {notes && (
        <DayNotes
          day={(view === 'week' ? days.includes(t) : t.startsWith(anchor.slice(0, 7))) ? t : anchor}
          onClose={() => setNotes(false)}
        />
      )}
      {view === 'week' ? (
        <>
          <div className="calw">
            <div className="cal-scroll">
              <div className="cal-in">
                <div className="cal-head" aria-hidden="true">
                  <div className="gutter"></div>
                  {days.map((d) => {
                    const p = parts(d)
                    const other = onDay(d)
                    return (
                      <div key={d} className={d === t ? 'dh dh-today' : 'dh'}>
                        <span className="dh-dow">{p.dow}</span>
                        <span className="dh-num">{p.num}</span>
                        {other && (
                          <span className="dh-other" title={other}>
                            {other}
                          </span>
                        )}
                      </div>
                    )
                  })}
                </div>
                <div className={dragId ? 'cal-body cal-dragging' : 'cal-body'}>
                  <div className="hours" aria-hidden="true">
                    {hours.map((h) => (
                      <div key={h} className="hl">
                        <span>{hourLabel(h)}</span>
                      </div>
                    ))}
                  </div>
                  {days.map((d) => {
                    const p = parts(d)
                    const list = byDay.get(d) ?? []
                    const other = onDay(d)
                    const tops = list.map((x) => topOf(x.at.time, hStart, hEnd))
                    const at = lanes(tops)
                    // Too many at once to read side by side: the rest, by group.
                    const rest = Map.groupBy(
                      list.flatMap((_, i) =>
                        at[i].of > MAX_LANES && at[i].lane >= MAX_LANES - 1 ? [i] : [],
                      ),
                      (i) => at[i].group,
                    )
                    return (
                      <div key={d} className={d === t ? 'dcol dcol-today' : 'dcol'}>
                        {/* A screen reader goes from day to day, and hears the posts before the empty hours. */}
                        <h2 className="sr">
                          {p.dow} {p.num}
                          {other && `, ${other}`}
                        </h2>
                        {d === t && nowH >= hStart && nowH < hEnd && (
                          <div
                            className="now"
                            // Its dot stays inside: past the end, the calendar would scroll by a hair.
                            style={{
                              top: Math.min((nowH - hStart) * HH, (hEnd - hStart) * HH - 6),
                            }}
                          >
                            <span className="now-dot"></span>
                          </div>
                        )}
                        {list.map((x, i) => {
                          const z = x.at
                          const lane = at[i].lane
                          const of = Math.min(at[i].of, MAX_LANES)
                          if (at[i].of > MAX_LANES && lane >= MAX_LANES - 1) return null
                          const side =
                            of > 1
                              ? {
                                  left: `calc(4px + (100% - 8px) * ${lane / of})`,
                                  width: `calc((100% - 8px) / ${of} - 2px)`,
                                }
                              : {}
                          return (
                            <button
                              key={x.key}
                              type="button"
                              data-post={x.id}
                              className={`ev ev-${x.look}${of > 1 ? ' ev-narrow' : ''}${dragId === x.key ? ' ev-dragging' : ''}`}
                              style={{ top: tops[i], ...side }}
                              {...dragProps(x)}
                              onClick={() => compose({ id: x.id })}
                            >
                              <span className="ev-top">
                                <span className="ev-time">
                                  {/* Side by side: the hour rows say AM or PM. */}
                                  {of > 1 ? clock(z.time).replace(/ [AP]M$/, '') : clock(z.time)}
                                </span>
                                <span className="ev-chs">
                                  <Chips ids={x.channels} max={3} />
                                </span>
                              </span>
                              <span className="ev-text">{snippet(x)}</span>
                              {of === 1 && x.media.length > 0 && (
                                <span className="qr-th">
                                  <Thumb m={x.media[0]} size={14} />
                                </span>
                              )}
                              {/* Said, not seen: the colour shows it. */}
                              <span className="sr">
                                {said(x)}, {p.dow} {p.num}
                              </span>
                            </button>
                          )
                        })}
                        {[...rest].map(([g, idx]) => {
                          const key = `${d}:${g}`
                          const first = list[idx[0]]
                          return (
                            <div
                              key={key}
                              className="ev-more"
                              style={{
                                top: Math.min(...idx.map((i) => tops[i])),
                                left: `calc(4px + (100% - 8px) * ${(MAX_LANES - 1) / MAX_LANES})`,
                                width: `calc((100% - 8px) / ${MAX_LANES} - 2px)`,
                              }}
                            >
                              <button
                                type="button"
                                className="ev-more-btn"
                                aria-expanded={more === key}
                                aria-label={`${plural(idx.length, 'more post')} from ${clock(first.at.time)}, ${p.dow} ${p.num}`}
                                onClick={() => setMore(more === key ? null : key)}
                              >
                                +{idx.length} <span>more</span>
                              </button>
                              {more === key && (
                                <div className="ev-more-list">
                                  {idx.map((i) => (
                                    <button
                                      key={list[i].key}
                                      type="button"
                                      className="ev-more-item"
                                      {...dragProps(list[i])}
                                      onClick={() => {
                                        setMore(null)
                                        compose({ id: list[i].id })
                                      }}
                                    >
                                      <span className="ev-time">{clock(list[i].at.time)}</span>{' '}
                                      {snippet(list[i])}
                                      <span className="sr">, {said(list[i])}</span>
                                    </button>
                                  ))}
                                </div>
                              )}
                            </div>
                          )
                        })}
                        {hours.map((h) => {
                          const key = `${d} ${h}`
                          const time = `${String(h).padStart(2, '0')}:00`
                          if (!canDraft)
                            return <div key={h} className="slot" aria-hidden="true"></div>
                          return (
                            <button
                              key={h}
                              type="button"
                              className={over === key ? 'slot slot-over' : 'slot'}
                              aria-label={`New post on ${p.dow} ${p.num} at ${hourLabel(h)}`}
                              // A mouse shortcut: the keyboard reaches the posts, and New post, without
                              // a hundred hours in between.
                              tabIndex={-1}
                              onClick={() => compose({ date: d, time })}
                              {...dropZone(key, d, time)}
                            >
                              <span className="slot-plus">
                                <Icon n="plus" />
                              </span>
                            </button>
                          )
                        })}
                      </div>
                    )
                  })}
                </div>
              </div>
            </div>
          </div>
          <Hint to="time" />
          <div className="cal-agenda">
            {days.map((d) => {
              const p = parts(d)
              const list = byDay.get(d) ?? []
              // This week starts at today, after the days gone by that had something.
              if (q.data && !list.length && !onDay(d) && d < t && days.includes(t)) return null
              return (
                <section key={d} data-day={d} className={d === t ? 'ag-day ag-today' : 'ag-day'}>
                  <div className="ag-h">
                    <h2 className="sr">
                      {p.dow} {p.num}
                    </h2>
                    <span className="ag-num" aria-hidden="true">
                      {p.num}
                    </span>
                    <span className="ag-dow" aria-hidden="true">
                      {p.dow}
                    </span>
                    <span className="grow muted small">{q.data && !list.length && 'No posts'}</span>
                    {canDraft && (
                      <button
                        type="button"
                        className="ghost icon"
                        aria-label={`New post on ${p.dow} ${p.num}`}
                        onClick={() => compose({ date: d })}
                      >
                        <Icon n="plus" />
                      </button>
                    )}
                  </div>
                  {onDay(d) && <p className="ag-other">{onDay(d)}</p>}
                  {list.map((x) => (
                    <button
                      key={x.key}
                      type="button"
                      data-post={x.id}
                      className={`ag-row ag-${x.look}`}
                      onClick={() => compose({ id: x.id })}
                    >
                      <span className="ag-time">{clock(x.at.time)}</span>
                      <span className="ag-text">{snippet(x)}</span>
                      <span className="sr">{said(x)}</span>
                      {x.media.length > 0 && (
                        <span className="qr-th">
                          <Thumb m={x.media[0]} size={14} />
                        </span>
                      )}
                      <span className="chs">
                        {/* Three and a count, as on the week grid, so the text has room. */}
                        <Chips ids={x.channels} max={3} />
                      </span>
                    </button>
                  ))}
                </section>
              )
            })}
          </div>
        </>
      ) : (
        <>
          <div className="calm" role="grid" aria-label="Month">
            <div className="calm-head" role="row">
              {days.map((d) => (
                <div key={d} className="calm-dow" role="columnheader">
                  {parts(d).dow}
                </div>
              ))}
            </div>
            {Array.from({ length: 6 }, (_, w) => (
              <div key={w} className="calm-week" role="row">
                {Array.from({ length: 7 }, (_, i) => {
                  const d = addDays(start, w * 7 + i)
                  const p = parts(d)
                  const list = byDay.get(d) ?? []
                  const other = onDay(d)
                  const cls =
                    'mday' +
                    (other ? ' mday-has' : '') +
                    (d.startsWith(anchor.slice(0, 7)) ? '' : ' mday-out') +
                    (d === t ? ' mday-today' : '') +
                    (over === d ? ' mday-over' : '')
                  return (
                    <div key={d} className={cls} role="gridcell" tabIndex={-1} {...dropZone(d, d)}>
                      <div className="mday-top">
                        <span className="mday-num">{p.num}</span>
                        {other && (
                          <span className="mday-other" title={other}>
                            {other}
                          </span>
                        )}
                        {canDraft && (
                          <button
                            type="button"
                            className="mday-add"
                            aria-label={`New post on ${p.mon} ${p.num}`}
                            onClick={() => compose({ date: d })}
                          >
                            <Icon n="plus" size={14} />
                          </button>
                        )}
                      </div>
                      {list.slice(0, 3).map((x) => (
                        <button
                          key={x.key}
                          type="button"
                          className={`mev mev-${x.look}`}
                          {...dragProps(x)}
                          onClick={() => compose({ id: x.id })}
                          title={postText(x)}
                        >
                          <span className="mev-time">{clock(x.at.time)}</span>
                          <span className="mev-text">{snippet(x)}</span>
                          {/* The grid shows days of the months on either side: say the month. */}
                          <span className="sr">
                            {said(x)}, {p.dow} {p.mon} {p.num}
                          </span>
                        </button>
                      ))}
                      {list.length > 3 && (
                        <button
                          type="button"
                          className="mday-more"
                          aria-label={`${list.length - 3} more on ${p.mon} ${p.num}`}
                          onClick={() => openWeek(d)}
                        >
                          +{list.length - 3} more
                        </button>
                      )}
                      {/* On a phone the day shows dots: tapping it opens its week. */}
                      <button
                        type="button"
                        className="mdots"
                        aria-label={`${p.mon} ${p.num}: ${plural(list.length, 'post')}${failedOf(list)}${other && `, ${other}`}. Show its week`}
                        onClick={() => openWeek(d)}
                      >
                        {list.map((x) => (
                          <span key={x.key} className={`mdot-p mdot-${x.look}`}></span>
                        ))}
                      </button>
                    </div>
                  )
                })}
              </div>
            ))}
          </div>
          <Hint to="day" />
        </>
      )}
    </>
  )
}

/** Under the week and the month: what dragging does, and what the colours mean. */
const Hint = ({ to }: { to: 'time' | 'day' }) => (
  <div className="cal-hint">
    <span>Drag a post to another {to} to move it. Published posts stay put.</span>
    <div className="legend">
      <span className="lg lg-s">Scheduled</span>
      <span className="lg lg-d">Draft</span>
      <span className="lg lg-p">Published</span>
      <span className="lg lg-f">Failed</span>
    </div>
  </div>
)

/** How this week and the next stand against the posts a week the person aims for. */
function Goal() {
  const { state, canDraft } = useApp()
  const { go } = useRoute()
  const { data: g } = useQuery({
    ...orpc.posts.goal.queryOptions(),
    refetchInterval: pollPosts(state),
  })
  if (!g) return null
  const now = g.out >= g.posts
  return (
    <p className="small muted cal-mix">
      This week: {g.out} of {plural(g.posts, 'post')} out
      {g.planned > 0 && `, ${g.planned} planned`}
      {now && `, goal reached${g.inARow ? ` ${g.inARow + 1} weeks in a row` : ''}`}
      {'. '}Next week: {g.next} of {g.posts} planned.
      {!now && g.inARow > 1 && ` Reached ${g.inARow} weeks in a row so far.`}
      {/* One of them can go out again, or give an idea. */}
      {canDraft && g.next < g.posts && (
        <>
          {' '}
          <button type="button" className="link" onClick={() => go('analytics?days=365')}>
            Your best posts of the last year
          </button>
        </>
      )}
    </p>
  )
}
