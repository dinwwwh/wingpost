import { useQuery } from '@tanstack/react-query'
import * as React from 'react'

import { useApp } from '../ctx'
import { api, fmtN, orpc, parts, refresh, shortDate } from '../lib'
import { Tile, toast, toastError } from '../ui'
import { Chips } from './Calendar'

export function Analytics() {
  const { state, tz, canDraft } = useApp()
  const [days, setDays] = React.useState<7 | 30 | 90>(30)
  const [ch, setCh] = React.useState<string | undefined>()
  const q = useQuery(orpc.analytics.report.queryOptions({ input: { days, channel: ch } }))
  const r = q.data
  const chans = state.channels.filter((c) => c.enabled)
  if (!r) return null
  const k = r.kpis.current,
    p = r.kpis.previous
  const delta = (a: number, b: number) => {
    if (!b) return { delta: a ? 'New' : '–', cls: 'kpi-d' }
    const d = Math.round(((a - b) / b) * 100)
    return {
      delta: `${d >= 0 ? '+' : '−'}${Math.abs(d)}%`,
      cls: d >= 0 ? 'kpi-d kpi-up' : 'kpi-d kpi-down',
    }
  }
  const kpis = [
    { label: 'Posts', value: String(k.posts), ...delta(k.posts, p.posts) },
    {
      label: 'Impressions',
      value: r.hasImpressions ? fmtN(k.impressions) : '–',
      ...delta(k.impressions, p.impressions),
    },
    { label: 'Engagements', value: fmtN(k.engagements), ...delta(k.engagements, p.engagements) },
    {
      label: 'Eng. rate',
      value: k.impressions ? (k.rate * 100).toFixed(1) + '%' : '–',
      ...delta(k.rate, p.rate),
    },
    { label: 'Replies', value: fmtN(k.replies), ...delta(k.replies, p.replies) },
  ]
  const metric = r.hasImpressions ? 'impressions' : 'engagements'
  const max = Math.max(1, ...r.days.map((d) => d[metric]))
  const nice = (() => {
    const m = Math.pow(10, Math.floor(Math.log10(max)))
    return Math.ceil(max / m) * m
  })()
  const every = days === 7 ? 1 : days === 30 ? 5 : 15
  const heatMax = Math.max(1, ...r.heat.cells.flat())
  const totalImpr = r.byChannel.reduce((a, x) => a + x.impressions, 0) || 1
  let best = { v: 0, d: '', b: '' }
  r.heat.cells.forEach((row, i) =>
    row.forEach((v, j) => {
      if (v > best.v) best = { v, d: r.heat.dows[i], b: r.heat.blocks[j] }
    }),
  )
  async function sync() {
    try {
      await api.analytics.sync()
      toast('Numbers updated')
      void refresh()
    } catch (e) {
      toastError(e)
    }
  }
  return (
    <div className="an">
      <div className="an-tool">
        <div className="seg">
          {([7, 30, 90] as const).map((d) => (
            <button
              key={d}
              type="button"
              className={days === d ? 'seg-btn seg-on' : 'seg-btn'}
              aria-pressed={days === d}
              onClick={() => setDays(d)}
            >
              {d} days
            </button>
          ))}
        </div>
        <div className="an-chs">
          <button
            type="button"
            className={!ch ? 'anch anch-on' : 'anch'}
            onClick={() => setCh(undefined)}
          >
            All channels
          </button>
          {chans.map((c) => (
            <button
              key={c.id}
              type="button"
              className={ch === c.id ? 'anch anch-on' : 'anch'}
              onClick={() => setCh(c.id)}
            >
              <Tile id={c.id} short={c.short} size="xs" />
              {c.name}
            </button>
          ))}
        </div>
        <span className="grow"></span>
        {canDraft && (
          <button type="button" className="btn sm" onClick={sync}>
            Refresh numbers
          </button>
        )}
      </div>
      <div className="kpis">
        {kpis.map((x) => (
          <div key={x.label} className="kpi">
            <div className="kpi-l">{x.label}</div>
            <div className="kpi-v">{x.value}</div>
            <div className={x.cls} title={`Compared with the previous ${days} days`}>
              {x.delta}
            </div>
          </div>
        ))}
      </div>
      <section className="an-sec">
        <div className="an-h">
          <h3>{r.hasImpressions ? 'Impressions' : 'Engagements'}</h3>
          <span className="muted small">
            Per day, by the day each post went out
            {!r.hasImpressions ? '. Bluesky does not report impressions' : ''}
          </span>
        </div>
        <div className="chart">
          <div className="yax">
            <span>{fmtN(nice)}</span>
            <span>{fmtN(Math.round(nice / 2))}</span>
            <span>0</span>
          </div>
          <div className="plot">
            <div className="gridl">
              <span></span>
              <span></span>
              <span></span>
            </div>
            <div className="bars">
              {r.days.map((d) => {
                const pd = parts(d.date)
                return (
                  <button
                    key={d.date}
                    type="button"
                    className="bar"
                    aria-label={`${pd.mon} ${pd.num}: ${d[metric]} ${metric}`}
                  >
                    <span
                      className="bar-fill"
                      style={{ height: `${(d[metric] / nice) * 100}%` }}
                    ></span>
                    <span className="tip">
                      <strong>{fmtN(d[metric])}</strong>
                      <span>
                        {pd.dow}, {pd.mon} {pd.num}
                      </span>
                    </span>
                  </button>
                )
              })}
            </div>
          </div>
          <div></div>
          <div className="xax">
            {r.days.map((d, i) => {
              const pd = parts(d.date)
              const last = i === r.days.length - 1 - ((r.days.length - 1) % every)
              return (
                <span key={d.date} className={last ? 'xax-last' : undefined}>
                  {i % every === 0 ? `${pd.mon} ${pd.num}` : ''}
                </span>
              )
            })}
          </div>
        </div>
      </section>
      <div className="an-2">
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
              <span>Share</span>
            </div>
            {r.byChannel.map((x) => (
              <div key={x.id} className={ch === x.id ? 'chrow chrow-on' : 'chrow'}>
                <span className="chn">
                  <Tile id={x.id} short={x.short} size="sm" />
                  {x.name}
                </span>
                <span>{x.posts}</span>
                <span>{x.impressions ? fmtN(x.impressions) : '–'}</span>
                <span>{x.impressions ? (x.rate * 100).toFixed(1) + '%' : '–'}</span>
                <span className="share">
                  <span
                    className="share-bar"
                    style={{ width: `${(x.impressions / totalImpr) * 100}%` }}
                  ></span>
                </span>
              </div>
            ))}
          </div>
        </section>
        <section className="an-sec">
          <div className="an-h">
            <h3>When people engage</h3>
            <span className="muted small">
              {best.v ? `Best: ${best.d} ${best.b}h` : 'Not enough data yet'}
            </span>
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
                  const lv = v ? Math.min(4, Math.floor((v / heatMax) * 4.99)) : 0
                  const tip = `${r.heat.dows[i]} ${r.heat.blocks[j]}h: ${v} engagements`
                  return (
                    <span key={j} className={`hm hm-${lv}`} title={tip}>
                      <span className="sr">{tip}</span>
                    </span>
                  )
                })}
              </div>
            ))}
          </div>
          <div className="hm-legend">
            <span className="muted small">Less</span>
            <span className="hm hm-0"></span>
            <span className="hm hm-1"></span>
            <span className="hm hm-2"></span>
            <span className="hm hm-3"></span>
            <span className="hm hm-4"></span>
            <span className="muted small">More</span>
          </div>
        </section>
      </div>
      <section className="an-sec">
        <div className="an-h">
          <h3>Top posts</h3>
        </div>
        <div className="tops">
          <div className="trow trow-h">
            <span>#</span>
            <span>Post</span>
            <span>Impressions</span>
            <span>Engagements</span>
          </div>
          {r.top.map((t, i) => (
            <div key={t.postId + t.channelId} className="trow">
              <span className="muted">{i + 1}</span>
              <span className="tpost">
                <span className="tpost-text">{t.text}</span>
                <span className="tpost-meta">
                  <span className="chs">
                    <Chips ids={[t.channelId]} />
                  </span>
                  <span className="muted small">{shortDate(t.at, tz)}</span>
                </span>
              </span>
              <span>{t.impressions ? fmtN(t.impressions) : '–'}</span>
              <span>{fmtN(t.engagements)}</span>
            </div>
          ))}
          {!r.top.length && (
            <div className="empty">
              No published posts{ch ? ' on this channel' : ''} in this range yet.
            </div>
          )}
        </div>
      </section>
    </div>
  )
}
