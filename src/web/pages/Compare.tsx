import { useQuery } from '@tanstack/react-query'
import * as React from 'react'

import { useApp } from '../ctx'
import { api, fmtN, orpc, queryClient, type State } from '../lib'
import { ConfirmButton, Tile, toastError, useOneAtATime } from '../ui'

/** Your accounts beside others like them: who follows them, how often they post and what works. */
export function Compare({ from }: { from: State['channels'] }) {
  const { canWrite } = useApp()
  const list = orpc.analytics.compared.queryOptions()
  const q = useQuery({ ...list, enabled: from.length > 0 })
  const [pick, setPick] = React.useState('')
  const [account, setAccount] = React.useState('')
  const [busy, one] = useOneAtATime()
  const shown = (q.data ?? []).filter((c) => from.some((x) => x.id === c.id))
  if (!from.length || !q.data || (!canWrite && !shown.length)) return null
  const on = from.find((c) => c.id === pick) ?? from[0]
  const change = (what: Promise<unknown>) =>
    what.then(() => queryClient.invalidateQueries(list)).catch(toastError)
  return (
    <section className="an-sec" aria-label="Accounts like yours">
      <div className="an-h">
        <h3>Accounts like yours</h3>
        <span className="muted small no-print">
          {shown.length
            ? 'The last 4 weeks, looked at once a day.'
            : 'See how often they post and what works for them, beside your own account.'}
        </span>
      </div>
      {shown.map((c) => {
        const views = c.accounts.some((a) => a.usualViews !== undefined)
        return (
          <div key={c.id} className={views ? 'peers peers-views' : 'peers'}>
            <div className="peer peer-h">
              <span className="chn">
                <Tile id={c.platform} short={c.short} size="sm" title={c.name} />
                {c.name}
              </span>
              <span>Followers</span>
              <span>Posts a week</span>
              {views && <span title="Of a post in the middle of them">Views a post</span>}
              <span title="Likes, reposts and comments of a post in the middle of them">
                Engagements a post
              </span>
              <span></span>
            </div>
            {c.accounts.map((a) => (
              <div key={a.id} className="peer">
                <span className="peer-who">
                  <a className="one-line" href={a.url} target="_blank" rel="noreferrer">
                    {a.mine ? <strong>{a.name}</strong> : a.name}
                  </a>
                  {a.best && (
                    <a
                      className="one-line muted small"
                      href={a.best.url}
                      target="_blank"
                      rel="noreferrer"
                    >
                      Best ({fmtN(a.best.engagements)}): {a.best.text || 'a post without text'}
                    </a>
                  )}
                </span>
                <span data-of="Followers">
                  {a.followers === undefined ? '–' : fmtN(a.followers)}
                  {!!a.change && (
                    <span className={`small ${a.change > 0 ? 'kpi-up' : 'kpi-down'}`}>
                      {' '}
                      {a.change > 0 ? '+' : '−'}
                      {fmtN(Math.abs(a.change))}
                    </span>
                  )}
                </span>
                <span data-of="Posts a week">{a.aWeek}</span>
                {views && (
                  <span data-of="Views a post">
                    {a.usualViews === undefined ? '–' : fmtN(a.usualViews)}
                  </span>
                )}
                <span data-of="Engagements a post">{a.usual === null ? '–' : fmtN(a.usual)}</span>
                <span className="peer-off no-print">
                  {a.mine ? (
                    <span className="muted small">You</span>
                  ) : (
                    canWrite && (
                      <ConfirmButton
                        className="ghost sm"
                        again="Click again"
                        label={`Remove ${a.name}`}
                        onConfirm={() =>
                          change(api.analytics.uncompare({ channel: c.id, id: a.id }))
                        }
                      >
                        Remove
                      </ConfirmButton>
                    )
                  )}
                </span>
              </div>
            ))}
          </div>
        )
      })}
      {canWrite && (
        <form
          className="row peer-add no-print"
          onSubmit={(e) => {
            e.preventDefault()
            void one(() =>
              api.analytics
                .compare({ channel: on.id, account })
                .then(() => {
                  setAccount('')
                  return queryClient.invalidateQueries(list)
                })
                .catch(toastError),
            )
          }}
        >
          {from.length > 1 && (
            <select
              className="input"
              aria-label="Compare on"
              value={on.id}
              onChange={(e) => setPick(e.target.value)}
            >
              {from.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name}
                </option>
              ))}
            </select>
          )}
          <input
            className="input"
            aria-label="Account to compare with"
            placeholder="@name or a link"
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
            maxLength={300}
            value={account}
            onChange={(e) => setAccount(e.target.value)}
          />
          <button className="btn sm" disabled={busy || !account.trim()}>
            {busy ? 'Looking…' : 'Compare'}
          </button>
        </form>
      )}
    </section>
  )
}
