import { useQuery } from '@tanstack/react-query'
import * as React from 'react'

import { FailBar, useApp, useRoute } from '../ctx'
import {
  api,
  dayLabel,
  orpc,
  parts,
  postAt,
  PST,
  refresh,
  t12,
  today,
  zoned,
  type Post,
} from '../lib'
import { Icon, Switch, Tile, toast, toastError } from '../ui'
import { Chips } from './Calendar'

type F = 'scheduled' | 'draft' | 'published' | 'failed'
const FILTERS: [F, string][] = [
  ['scheduled', 'Scheduled'],
  ['draft', 'Drafts'],
  ['published', 'Published'],
  ['failed', 'Failed'],
]

export function Queue() {
  const { state, tz, compose, canFull, canDraft } = useApp()
  const { go } = useRoute()
  const [filter, setFilter] = React.useState<F>(
    () => (new URLSearchParams(location.search).get('filter') as F) || 'scheduled',
  )
  const [slotsOpen, setSlotsOpen] = React.useState(false)
  const q = useQuery({
    ...orpc.posts.list.queryOptions({
      input: { status: filter === 'scheduled' ? ['scheduled', 'publishing'] : [filter] },
    }),
    refetchInterval: 5000,
  })
  const list = q.data ?? []
  const sorted = filter === 'published' || filter === 'draft' ? [...list].toReversed() : list
  const groups: { date: string; posts: Post[] }[] = []
  for (const p of sorted) {
    const d = zoned(postAt(p), tz).date
    const g = groups.find((x) => x.date === d)
    if (g) g.posts.push(p)
    else groups.push({ date: d, posts: [p] })
  }
  const counts = {
    scheduled: state.counts.scheduled + state.counts.publishing,
    draft: state.counts.draft,
    published: state.counts.published,
    failed: state.counts.failed,
  }
  const pick = (f: F) => {
    setFilter(f)
    history.replaceState(null, '', location.pathname + (f === 'scheduled' ? '' : `?filter=${f}`))
  }
  async function togglePause() {
    try {
      await api.settings.setQueuePaused({ paused: !state.queuePaused })
      toast(state.queuePaused ? 'Queue resumed' : 'Queue paused')
      void refresh()
    } catch (e) {
      toastError(e)
    }
  }
  const tzShort = tz.replace(/_/g, ' ')
  return (
    <div className="queue">
      <div className="qtool">
        <div className="seg">
          {FILTERS.map(([f, l]) => (
            <button
              key={f}
              type="button"
              className={filter === f ? 'seg-btn seg-on' : 'seg-btn'}
              aria-pressed={filter === f}
              onClick={() => pick(f)}
            >
              {l} <span className="count">{counts[f]}</span>
            </button>
          ))}
        </div>
        <span className="grow"></span>
        <button
          type="button"
          className="btn sm"
          aria-expanded={slotsOpen}
          onClick={() => setSlotsOpen(!slotsOpen)}
        >
          <Icon n="clock" /> Posting times
        </button>
        <div className="seg">
          <button type="button" className="seg-btn" onClick={() => go('')}>
            Week
          </button>
          <button type="button" className="seg-btn seg-on">
            List
          </button>
        </div>
      </div>
      {filter !== 'failed' && <FailBar />}
      {state.queuePaused && (
        <div className="qpaused" role="status">
          <Icon n="pause" />
          <span className="grow">
            The queue is paused. Nothing will be published until you resume it.
          </span>
          {canFull && (
            <button type="button" className="btn sm" onClick={togglePause}>
              Resume
            </button>
          )}
        </div>
      )}
      {slotsOpen && (
        <section className="qslots" aria-label="Posting times">
          <div className="qs-head">
            <h3>Posting times</h3>
            <span className="muted small grow">
              "Add to queue" puts a post in the next free time for its channels. Times are in{' '}
              {tzShort}.
            </span>
            <span className="muted small">{state.queuePaused ? 'Paused' : 'Running'}</span>
            <Switch
              on={!state.queuePaused}
              onChange={togglePause}
              label="Queue is running"
              disabled={!canFull}
            />
          </div>
          {state.channels
            .filter((c) => c.enabled)
            .map((c) => (
              <SlotRow key={c.id} id={c.id} name={c.name} short={c.short} times={c.postingTimes} />
            ))}
          {!state.channels.some((c) => c.enabled) && (
            <p className="muted small">Turn on a channel in Settings to give it posting times.</p>
          )}
        </section>
      )}
      {!groups.length && (
        <div className="empty">
          {filter === 'failed' ? 'Nothing failed. Good.' : 'Nothing here yet.'}{' '}
          {canDraft && filter !== 'failed' && (
            <button type="button" className="link" onClick={() => compose()}>
              Write a post
            </button>
          )}
        </div>
      )}
      {groups.map((g) => (
        <section key={g.date} className="qg">
          <div className="qg-head">
            <div className="row">
              <span className="qg-label">{dayLabel(g.date, tz)}</span>
              <span className="muted small">
                {(() => {
                  const p = parts(g.date)
                  return `${p.mon} ${p.num}`
                })()}
              </span>
            </div>
            <span className="muted small">
              {g.posts.length === 1 ? '1 post' : `${g.posts.length} posts`}
            </span>
          </div>
          <div className="qg-list">
            {g.posts.map((p) => (
              <button
                key={p.id}
                type="button"
                className="qrow"
                onClick={() => compose({ id: p.id })}
              >
                <span className="qr-time">{t12(zoned(postAt(p), tz).time)}</span>
                <span className="qr-body">
                  <span className="qr-text">{p.text || p.thread[0] || '(no text)'}</span>
                  <span className="qr-meta">
                    <span className="chs">
                      <Chips ids={p.channels} />
                    </span>
                    {p.media.length > 0 && (
                      <span className="row" style={{ gap: 4 }}>
                        <Icon n="image" /> {mediaLabel(p.media)}
                      </span>
                    )}
                    {p.status === 'failed' && p.failReason && (
                      <span className="muted small">{p.failReason}</span>
                    )}
                  </span>
                </span>
                <span className={`ps ps-${p.status}`}>{PST[p.status]}</span>
                <span className="qr-go">
                  <Icon n="next" />
                </span>
              </button>
            ))}
          </div>
          {filter === 'scheduled' && g.date >= today(tz) && <OpenTimes date={g.date} />}
          {canDraft && filter !== 'failed' && (
            <button type="button" className="qg-add" onClick={() => compose({ date: g.date })}>
              <Icon n="plus" /> Add a post for {dayLabel(g.date, tz)}
            </button>
          )}
        </section>
      ))}
    </div>
  )
}

export function mediaLabel(m: { kind: string }[]) {
  const v = m.filter((x) => x.kind === 'video').length,
    i = m.length - v
  return [i && `${i} image${i > 1 ? 's' : ''}`, v && `${v} video${v > 1 ? 's' : ''}`]
    .filter(Boolean)
    .join(', ')
}

function OpenTimes({ date }: { date: string }) {
  const { compose, canDraft } = useApp()
  const q = useQuery(orpc.posts.openTimes.queryOptions({ input: { date } }))
  if (!q.data?.length || !canDraft) return null
  return (
    <div className="qopen">
      <span>Open times</span>
      {q.data.map((o) => (
        <button
          key={o.time}
          type="button"
          className="qopen-chip"
          aria-label={`Write a post for ${t12(o.time)}`}
          onClick={() => compose({ date, time: o.time, channels: o.channels })}
        >
          {t12(o.time)}
        </button>
      ))}
    </div>
  )
}

function SlotRow({
  id,
  name,
  short,
  times,
}: {
  id: string
  name: string
  short: string
  times: string[]
}) {
  const { canFull } = useApp()
  const [adding, setAdding] = React.useState(false)
  const [v, setV] = React.useState('09:00')
  const save = async (next: string[]) => {
    try {
      await api.channels.setPostingTimes({ id, times: next })
      void refresh()
    } catch (e) {
      toastError(e)
    }
  }
  return (
    <div className="qs-row">
      <span className="qs-ch">
        <Tile id={id} short={short} size="sm" />
        {name}
      </span>
      <div className="qs-times">
        {times.map((t) => (
          <span key={t} className="qslot">
            {t12(t)}
            {canFull && (
              <button
                type="button"
                className="ghost icon"
                aria-label={`Remove ${t12(t)} for ${name}`}
                onClick={() => save(times.filter((x) => x !== t))}
              >
                <Icon n="x" size={12} />
              </button>
            )}
          </span>
        ))}
        {canFull &&
          (adding ? (
            <form
              className="row"
              style={{ gap: 6 }}
              onSubmit={(e) => {
                e.preventDefault()
                setAdding(false)
                if (!times.includes(v)) void save([...times, v].toSorted())
              }}
            >
              <input
                className="input"
                type="time"
                value={v}
                onChange={(e) => setV(e.target.value)}
                aria-label={`New time for ${name}`}
                style={{ width: 120, height: 30 }}
                autoFocus
              />
              <button className="btn sm primary" type="submit">
                Add
              </button>
              <button className="btn sm" type="button" onClick={() => setAdding(false)}>
                Cancel
              </button>
            </form>
          ) : (
            <button type="button" className="slot-add" onClick={() => setAdding(true)}>
              <Icon n="plus" size={14} /> Add time
            </button>
          ))}
      </div>
    </div>
  )
}
