import { useQuery } from '@tanstack/react-query'
import * as React from 'react'

import { api, type Channel, errMsg, orpc } from '../lib'
import { Brand, Icon, Tile, useOneAtATime, Waiting } from '../ui'
import { ShareLink } from './Shared'
import { Unreachable } from './Unlock'

/** For a channel to connect: a link for the person whose account it is. */
export function SignInLink({ c }: { c: Channel }) {
  const { data } = useQuery(orpc.channels.link.queryOptions({ input: { id: c.id } }))
  if (!data) return null
  return (
    <ShareLink
      label="Let someone else sign in"
      shared={!!data.link}
      put={(on) => api.channels.setLink({ id: c.id, on })}
      about={`Send this link to the person whose account it is. They sign in on ${c.platformName}, and you never see their password. It works once, for a day, and opens nothing else here.`}
    />
  )
}

/** The page behind such a link. */
export function SignInFor({ link }: { link: string }) {
  const [came] = React.useState(() => new URLSearchParams(location.search))
  const done = came.has('connected')
  const q = useQuery({
    ...orpc.channels.invited.queryOptions({ input: { link } }),
    enabled: !done,
  })
  const [err, setErr] = React.useState(came.get('error'))
  const [busy, one] = useOneAtATime()
  React.useEffect(() => {
    document.title = 'Connect an account · Wingpost'
  }, [])
  const gone = (q.error as { code?: string } | null)?.code === 'NOT_FOUND'
  if (q.isError && !gone) return <Unreachable retry={() => q.refetch()} />
  if (q.isLoading) return <Waiting />
  const a = q.data
  const go = () =>
    one(async () => {
      try {
        location.assign((await api.channels.connectInvited({ link })).url)
      } catch (e) {
        setErr(errMsg(e))
      }
    })
  return (
    <div className="e-login">
      <header className="e-lhead">
        <Brand />
      </header>
      <main className="e-lmain">
        {done ? (
          <>
            <h1 className="serif e-h1">Your account is connected</h1>
            <p className="muted e-lead">Thank you. You can close this page.</p>
          </>
        ) : !a ? (
          <>
            <h1 className="serif e-h1">Nothing to see here</h1>
            <p className="muted e-lead">
              This link does not work any more. Ask the person who sent it for a new one.
            </p>
          </>
        ) : (
          <>
            <h1 className="serif e-h1">
              <Tile id={a.platform} short={a.short} /> Connect your {a.platformName} account
            </h1>
            <p className="muted e-lead">
              {a.workspace} asks to post for you with Wingpost. You sign in{' '}
              {a.account && (
                <>
                  as <strong>{a.account}</strong>{' '}
                </>
              )}
              on {a.platformName} itself, so nobody here sees your password. You can take it back in
              your {a.platformName} settings at any time.
            </p>
            {err && (
              <div className="err" role="alert">
                {err}
              </div>
            )}
            <div className="row">
              <button
                type="button"
                className="btn primary lg"
                disabled={busy}
                aria-busy={busy}
                onClick={go}
              >
                Go to {a.platformName} <Icon n="ext" />
              </button>
            </div>
          </>
        )}
      </main>
    </div>
  )
}
