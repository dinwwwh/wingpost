import { useQuery } from '@tanstack/react-query'
import * as React from 'react'

import { BackupBar, FailBar, useApp, useRoute } from '../ctx'
import {
  addDays,
  api,
  fromZoned,
  hourLabel,
  orpc,
  parts,
  type Post,
  postAt,
  refresh,
  t12,
  today,
  zoned,
} from '../lib'
import { Icon, Tile, toast, toastError } from '../ui'

const HSTART = 8,
  HEND = 22,
  HH = 44
const topOf = (t: string) => {
  const [h, m] = t.split(':').map(Number)
  return Math.max(0, Math.min((h - HSTART + m / 60) * HH, (HEND - HSTART) * HH - 46))
}
const mondayOf = (iso: string) => addDays(iso, -((parts(iso).dowIdx + 6) % 7))

export function Chips({ ids }: { ids: string[] }) {
  const { state } = useApp()
  return (
    <>
      {ids.map((id) => {
        const c = state.channels.find((x) => x.id === id)
        return c ? <Tile key={id} id={id} short={c.short} size="xs" title={c.name} /> : null
      })}
    </>
  )
}
const snippet = (p: Post) => (p.text || p.thread[0] || '(no text)').slice(0, 120)

export function Calendar() {
  const { tz, compose, canDraft, canWrite } = useApp()
  const { go } = useRoute()
  const t = today(tz)
  const [view, setView] = React.useState<'week' | 'month'>(
    () => (localStorage.getItem('cal:view') as any) ?? 'week',
  )
  const [anchor, setAnchor] = React.useState(t)
  const [dragId, setDragId] = React.useState<string | null>(null)
  const [over, setOver] = React.useState<string | null>(null)
  React.useEffect(() => {
    try {
      localStorage.setItem('cal:view', view)
    } catch {}
  }, [view])

  const start = view === 'week' ? mondayOf(anchor) : mondayOf(anchor.slice(0, 8) + '01')
  const nDays = view === 'week' ? 7 : 42
  const from = fromZoned(start, '00:00', tz),
    to = fromZoned(addDays(start, nDays), '00:00', tz)
  const q = useQuery({
    ...orpc.posts.list.queryOptions({ input: { from, to } }),
    refetchInterval: 15_000,
  })
  const posts = q.data ?? []
  const byDay = new Map<string, Post[]>()
  for (const p of posts) {
    const d = zoned(postAt(p), tz).date
    byDay.set(d, [...(byDay.get(d) ?? []), p])
  }

  const step = (n: number) =>
    setAnchor(
      view === 'week'
        ? addDays(anchor, 7 * n)
        : (() => {
            const p = parts(anchor)
            const d = new Date(Date.UTC(p.year, p.month + n, 1))
            return d.toISOString().slice(0, 10)
          })(),
    )
  const days = Array.from({ length: 7 }, (_, i) => addDays(start, i))
  const pa = parts(anchor)
  const label =
    view === 'week'
      ? (() => {
          const a = parts(days[0]),
            b = parts(days[6])
          return a.mon === b.mon
            ? `${a.mon} ${a.num} – ${b.num}, ${b.year}`
            : `${a.mon} ${a.num} – ${b.mon} ${b.num}, ${b.year}`
        })()
      : `${['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'][pa.month]} ${pa.year}`
  const counts = posts.reduce(
    (a, p) => ((a[p.status] = (a[p.status] ?? 0) + 1), a),
    {} as Record<string, number>,
  )
  const sum =
    [
      counts.scheduled && `${counts.scheduled} scheduled`,
      counts.draft && `${counts.draft} drafts`,
      counts.published && `${counts.published} published`,
    ]
      .filter(Boolean)
      .join(' · ') || 'Nothing planned'

  async function drop(date: string, time?: string) {
    const id = dragId
    setDragId(null)
    setOver(null)
    const p = posts.find((x) => x.id === id)
    if (!p) return
    const old = zoned(postAt(p), tz)
    const at = fromZoned(date, time ?? old.time, tz)
    if (at.getTime() <= Date.now() && p.status !== 'draft') {
      toastError('Pick a time in the future.')
      return
    }
    try {
      await api.posts.move({ id: p.id, at })
      toast(
        `Moved to ${date === t ? 'today' : `${parts(date).dow} ${parts(date).num}`}, ${t12(zoned(at, tz).time)}`,
      )
      void refresh()
    } catch (e) {
      toastError(e)
    }
  }
  const canDrag = (p: Post) =>
    (canWrite && p.status !== 'published' && p.status !== 'publishing') ||
    (canDraft && p.status === 'draft')
  const dragProps = (p: Post) => ({
    draggable: canDrag(p),
    onDragStart: (e: React.DragEvent) => {
      e.dataTransfer.effectAllowed = 'move'
      e.dataTransfer.setData('text/plain', p.id)
      setDragId(p.id)
    },
    onDragEnd: () => {
      setDragId(null)
      setOver(null)
    },
  })
  const nowZ = zoned(new Date(), tz)
  const hours = Array.from({ length: HEND - HSTART }, (_, i) => HSTART + i)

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
          <button type="button" className="btn sm" onClick={() => setAnchor(t)}>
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
        <span className="muted small">{sum}</span>
        <span className="grow"></span>
        <div className="legend">
          <span className="lg lg-s">Scheduled</span>
          <span className="lg lg-d">Draft</span>
          <span className="lg lg-p">Published</span>
          <span className="lg lg-f">Failed</span>
        </div>
        <div className="seg cal-views" role="group" aria-label="Calendar view">
          <button
            type="button"
            className={view === 'week' ? 'seg-btn seg-on' : 'seg-btn'}
            aria-pressed={view === 'week'}
            onClick={() => setView('week')}
          >
            Week
          </button>
          <button
            type="button"
            className={view === 'month' ? 'seg-btn seg-on' : 'seg-btn'}
            aria-pressed={view === 'month'}
            onClick={() => setView('month')}
          >
            Month
          </button>
          <button type="button" className="seg-btn" onClick={() => go('queue')}>
            List
          </button>
        </div>
      </div>
      <FailBar />
      <BackupBar />
      {view === 'week' ? (
        <>
          <div className="calw">
            <div className="cal-scroll">
              <div className="cal-in">
                <div className="cal-head">
                  <div className="gutter"></div>
                  {days.map((d) => {
                    const p = parts(d)
                    return (
                      <div key={d} className={d === t ? 'dh dh-today' : 'dh'}>
                        <span className="dh-dow">{p.dow}</span>
                        <span className="dh-num">{p.num}</span>
                      </div>
                    )
                  })}
                </div>
                <div className="cal-body">
                  <div className="hours">
                    {hours.map((h) => (
                      <div key={h} className="hl">
                        <span>{hourLabel(h)}</span>
                      </div>
                    ))}
                  </div>
                  {days.map((d) => {
                    const p = parts(d)
                    return (
                      <div key={d} className={d === t ? 'dcol dcol-today' : 'dcol'}>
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
                              onClick={() => canDraft && compose({ date: d, time })}
                              onDragOver={(e) => {
                                if (dragId) {
                                  e.preventDefault()
                                  setOver(key)
                                }
                              }}
                              onDrop={(e) => {
                                e.preventDefault()
                                void drop(d, time)
                              }}
                            >
                              <span className="slot-plus">
                                <Icon n="plus" />
                              </span>
                            </button>
                          )
                        })}
                        {d === t && (
                          <div className="now" style={{ top: topOf(nowZ.time) }}>
                            <span className="now-dot"></span>
                          </div>
                        )}
                        {(byDay.get(d) ?? []).map((x) => {
                          const z = zoned(postAt(x), tz)
                          return (
                            <button
                              key={x.id}
                              type="button"
                              className={`ev ev-${x.status}${dragId === x.id ? ' ev-dragging' : ''}`}
                              style={{ top: topOf(z.time) }}
                              {...dragProps(x)}
                              onClick={() => compose({ id: x.id })}
                            >
                              <span className="ev-top">
                                <span className="ev-time">{t12(z.time)}</span>
                                <span className="ev-chs">
                                  <Chips ids={x.channels} />
                                </span>
                              </span>
                              <span className="ev-text">{snippet(x)}</span>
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
          <p className="cal-hint">
            Drag a post to another time to move it. Published posts stay put.
          </p>
          <div className="cal-agenda">
            {days.map((d) => {
              const p = parts(d)
              const list = byDay.get(d) ?? []
              return (
                <section key={d} className={d === t ? 'ag-day ag-today' : 'ag-day'}>
                  <div className="ag-h">
                    <span className="ag-num">{p.num}</span>
                    <span className="ag-dow">{p.dow}</span>
                    <span className="grow"></span>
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
                  {list.map((x) => (
                    <button
                      key={x.id}
                      type="button"
                      className={`ag-row ag-${x.status}`}
                      onClick={() => compose({ id: x.id })}
                    >
                      <span className="ag-time">{t12(zoned(postAt(x), tz).time)}</span>
                      <span className="ag-text">{snippet(x)}</span>
                      <span className="chs">
                        <Chips ids={x.channels} />
                      </span>
                    </button>
                  ))}
                  {!list.length && <p className="muted small">No posts</p>}
                </section>
              )
            })}
          </div>
        </>
      ) : (
        <>
          <div className="calm" role="grid" aria-label="Month">
            <div className="calm-head" role="row">
              {['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'].map((w) => (
                <div key={w} className="calm-dow" role="columnheader">
                  {w}
                </div>
              ))}
            </div>
            {Array.from({ length: 6 }, (_, w) => (
              <div key={w} className="calm-week" role="row">
                {Array.from({ length: 7 }, (_, i) => {
                  const d = addDays(start, w * 7 + i)
                  const p = parts(d)
                  const list = byDay.get(d) ?? []
                  const cls =
                    'mday' +
                    (p.month === pa.month ? '' : ' mday-out') +
                    (d === t ? ' mday-today' : '') +
                    (over === d ? ' mday-over' : '')
                  return (
                    <div
                      key={d}
                      className={cls}
                      role="gridcell"
                      tabIndex={-1}
                      onDragOver={(e) => {
                        if (dragId) {
                          e.preventDefault()
                          setOver(d)
                        }
                      }}
                      onDrop={(e) => {
                        e.preventDefault()
                        void drop(d)
                      }}
                    >
                      <div className="mday-top">
                        <span className="mday-num">{p.num}</span>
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
                          key={x.id}
                          type="button"
                          className={`mev mev-${x.status}`}
                          {...dragProps(x)}
                          onClick={() => compose({ id: x.id })}
                          title={x.text}
                        >
                          <span className="mev-time">{t12(zoned(postAt(x), tz).time)}</span>
                          <span className="mev-text">{snippet(x)}</span>
                        </button>
                      ))}
                      {list.length > 3 && (
                        <span className="mday-more">+{list.length - 3} more</span>
                      )}
                      <div className="mdots" aria-hidden="true">
                        {list.map((x) => (
                          <span key={x.id} className={`mdot-p mdot-${x.status}`}></span>
                        ))}
                      </div>
                    </div>
                  )
                })}
              </div>
            ))}
          </div>
          <p className="cal-hint">
            Drag a post to another day to move it. Published posts stay put.
          </p>
        </>
      )}
    </>
  )
}
