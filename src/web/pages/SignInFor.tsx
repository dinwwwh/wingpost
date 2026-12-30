import { useQuery } from '@tanstack/react-query'
import * as React from 'react'

import { api, type Channel, errMsg, orpc, queryClient } from '../lib'
import { Brand, Icon, Tile, useOneAtATime, Waiting } from '../ui'
import { LinkToSend } from './Shared'
import { Unreachable } from './Unlock'

/** For a channel to connect: a link for the person whose account it is. */
export function SignInLink({ c }: { c: Channel }) {
  const its = orpc.channels.link.queryOptions({ input: { id: c.id } })
  // Asked each time one looks: it may have been used, or stopped on another device.
  const { data } = useQuery({ ...its, staleTime: 0 })
  if (!data) return null
  return (
    <LinkToSend
      label="Let someone else sign in"
      link={data.link}
      put={async (on) =>
        queryClient.setQueryData(its.queryKey, await api.channels.setLink({ id: c.id, on }))
      }
      about={`${data.first ? `${data.first} ` : ''}Send this link to the person whose account it is. ${c.oauth ? `They sign in on ${c.platformName}` : `They make an app password on ${c.platformName} and paste it there`}, and you never see their password. It works once, for a day, and opens nothing else here.`}
    />
  )
}

/** The page behind such a link. */
export function SignInFor({ link }: { link: string }) {
  const [came] = React.useState(() => new URLSearchParams(location.search))
  const [done, setDone] = React.useState(came.has('connected'))
  const [keys, setKeys] = React.useState<Record<string, string>>({})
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
      setErr(null)
      try {
        if (!a?.fields.length)
          return location.assign((await api.channels.connectInvited({ link })).url)
        await api.channels.pasteInvited({ link, keys })
        setDone(true)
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
              {a.asker} asks to post{' '}
              {a.account ? (
                <>
                  as <strong>{a.account}</strong>
                </>
              ) : (
                'for you'
              )}{' '}
              with Wingpost.{' '}
              {a.fields.length > 0
                ? 'You make a password only for this, so nobody here sees your own.'
                : `You sign in on ${a.platformName} itself, so nobody here sees your password.`}{' '}
              You can take it back in your {a.platformName} settings at any time.
            </p>
            {a.first && <p>{a.first}</p>}
            {a.at && (
              <p>
                <a className="link" href={a.at.href} target="_blank" rel="noreferrer">
                  {a.at.label} <Icon n="ext" />
                </a>
              </p>
            )}
            {err && (
              <div className="err" role="alert">
                {err}
              </div>
            )}
            <form
              className="fields guest-keys"
              onSubmit={(e) => {
                e.preventDefault()
                void go()
              }}
            >
              {a.fields.map((f) => (
                <label key={f.key} className="field">
                  <span className="flabel">{f.label}</span>
                  <input
                    // Not a password field, as in Settings: no browser should save it for this site.
                    className={f.secret ? 'input mono dots' : 'input mono'}
                    autoComplete="off"
                    autoCapitalize="off"
                    autoCorrect="off"
                    spellCheck={false}
                    required
                    value={keys[f.key] ?? ''}
                    placeholder={f.placeholder}
                    onChange={(e) => setKeys((v) => ({ ...v, [f.key]: e.target.value }))}
                  />
                </label>
              ))}
              <button type="submit" className="btn primary lg" disabled={busy} aria-busy={busy}>
                {a.fields.length ? (
                  'Connect'
                ) : (
                  <>
                    Go to {a.platformName} <Icon n="ext" />
                  </>
                )}
              </button>
            </form>
          </>
        )}
      </main>
    </div>
  )
}
