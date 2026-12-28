import { keepPreviousData, useInfiniteQuery } from '@tanstack/react-query'
import * as React from 'react'

import { useApp } from '../ctx'
import { orpc, ownClock, when } from '../lib'
import { useKept, useSettled } from '../ui'

const ACTIONS: [string, string][] = [
  ['', 'Everything'],
  ['post.*', 'Posts'],
  ['inbox.*', 'Replies'],
  ['channel.*', 'Channels'],
  ['group.*', 'Groups'],
  ['session.*', 'Sign-ins'],
  ['token.*', 'MCP tokens'],
  ['mcp.*', 'MCP settings'],
  ['settings.*', 'Settings'],
  ['backup.*', 'Backups'],
  ['media.*', 'Media'],
  ['queue.*', 'Queue'],
  ['data.*', 'Exports'],
]

const PAGE = 50

/** The audit log: who did what, kept for 90 days. */
export function Activity() {
  const { tz } = useApp()
  const heading = React.useRef<HTMLHeadingElement>(null)
  const [action, setAction] = useKept('action', '')
  const [qs, setQs] = useKept('words', '')
  const search = useSettled(qs)
  // The last results stay while a new search loads, so the list does not blank on each word.
  const q = useInfiniteQuery({
    ...orpc.audit.list.infiniteOptions({
      input: (before: number | undefined) => ({
        action: action || undefined,
        q: search || undefined,
        limit: PAGE,
        before,
      }),
      initialPageParam: undefined,
      getNextPageParam: (page) => (page.length === PAGE ? page.at(-1)!.id : undefined),
    }),
    placeholderData: keepPreviousData,
  })
  const rows = q.data?.pages.flat() ?? []
  return (
    <>
      <div className="set-intro">
        <h3 ref={heading} tabIndex={-1}>
          Activity
        </h3>
        <p className="muted small">
          Who did what, and when. Kept for 90 days. Secret values are never logged.
        </p>
      </div>
      <div className="row log-filters">
        <select
          className="input"
          value={action}
          onChange={(e) => setAction(e.target.value)}
          aria-label="Kind of activity"
        >
          {ACTIONS.map(([v, l]) => (
            <option key={v} value={v}>
              {l}
            </option>
          ))}
        </select>
        <input
          className="input grow"
          value={qs}
          onChange={(e) => setQs(e.target.value)}
          maxLength={100}
          placeholder="Search by name or words, like “Laptop” or “Bluesky”"
          aria-label="Search activity"
        />
      </div>
      <section className="card">
        <div className="card-b">
          <div className="dtable">
            {rows.map((e) => (
              <div key={e.id} className="drow">
                <span className="small log-when">{when(e.at, tz)}</span>
                <span className="small grow log-what">
                  <strong>{e.actor}</strong> · {ownClock(e.summary)}
                </span>
              </div>
            ))}
            {q.data && !rows.length && (
              <div className="empty">{action || search ? 'Nothing matches.' : 'Nothing yet.'}</div>
            )}
          </div>
        </div>
        {q.hasNextPage && (
          <div className="card-f">
            <button
              type="button"
              className="btn sm"
              disabled={q.isFetchingNextPage}
              // The last page takes the button away: focus moves to the log's heading.
              onClick={() =>
                void q.fetchNextPage().then((r) => !r.hasNextPage && heading.current?.focus())
              }
            >
              Show older
            </button>
          </div>
        )}
      </section>
    </>
  )
}
