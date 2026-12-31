import { useQuery } from '@tanstack/react-query'
import * as React from 'react'

import { type AppCtx, Ctx } from '../ctx'
import { orpc, shortDate } from '../lib'
import { Brand, Waiting } from '../ui'
import { Analytics } from './Analytics'
import { Unreachable } from './Unlock'

/** The page behind a link to the numbers of a group, or of every channel. */
export function SharedReport({ link }: { link: string }) {
  const q = useQuery(orpc.analytics.shared.queryOptions({ input: { key: link, days: 30 } }))
  const gone = (q.error as { code?: string } | null)?.code === 'NOT_FOUND'
  // Taken back while it was open.
  const s = gone ? undefined : q.data
  React.useEffect(() => {
    document.title = `How posts did · ${s?.by.name ?? 'Wingpost'}`
  }, [s])
  if (q.isError && !gone && !s) return <Unreachable retry={() => q.refetch()} />
  if (q.isLoading) return <Waiting />
  return (
    <div className="shared">
      <header className="e-lhead">
        <Brand by={s?.by} />
      </header>
      <main>
        <h1 className="serif e-h1">{s ? 'How posts did' : 'Nothing to see here'}</h1>
        <p className="muted">
          {!s
            ? 'This link does not work any more. Ask the person who sent it for a new one.'
            : `${s.name ? `On the channels for ${s.name}` : 'On every channel'}. Times are in ${s.tz.replaceAll('_', ' ')}.`}
        </p>
        {s?.note && (
          <blockquote key={+s.note.at} className="report-note">
            <p>{s.note.text}</p>
            <footer className="muted small">{shortDate(s.note.at, s.tz)}</footer>
          </blockquote>
        )}
        {s && (
          <Ctx.Provider
            // All that the page reads of it for someone who only looks.
            value={
              {
                state: { channels: s.channels, groups: [] },
                tz: s.tz,
                canWrite: false,
              } as unknown as AppCtx
            }
          >
            <Analytics link={link} />
          </Ctx.Provider>
        )}
      </main>
    </div>
  )
}
