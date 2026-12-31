import { useQuery } from '@tanstack/react-query'
import * as React from 'react'

import type { From } from '../../app/services/client-brand'
import { andList } from '../../core/words'
import { api, type Channel, errMsg, orpc, queryClient, url } from '../lib'
import { Brand, Icon, Tile, useOneAtATime, Waiting } from '../ui'
import { KeyPage } from './KeyPage'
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

/** The same for all accounts of a group that are not connected yet. */
export function SignInLinks({ group }: { group: string }) {
  const its = orpc.groups.link.queryOptions({ input: { id: group } })
  const { data } = useQuery({ ...its, staleTime: 0 })
  if (!data?.link && !data?.names.length) return null
  return (
    <LinkToSend
      label="Let someone else sign in"
      link={data.link}
      put={async (on) =>
        queryClient.setQueryData(its.queryKey, await api.groups.setLink({ id: group, on }))
      }
      about={`${data.first ? `${data.first} ` : ''}Send this link to the person whose accounts these are. They sign in on each one themselves, and you never see their passwords. It works for a day, and opens nothing else here.${data.names.length ? ` Not connected yet: ${andList(data.names)}.` : ''}${data.needApp.length ? ` Not in it, as you have to fill in their keys or server first: ${andList(data.needApp)}.` : ''}`}
    />
  )
}

/** Where the list of a group's accounts is, for the way back from one of them. */
const LIST = 'connect:list'

/** The page behind the link of a group. */
export function SignInForAll({ link }: { link: string }) {
  const q = useQuery(orpc.channels.invitedAll.queryOptions({ input: { link } }))
  React.useEffect(() => {
    document.title = 'Connect your accounts · Wingpost'
    try {
      sessionStorage.setItem(LIST, link)
    } catch {}
  }, [link])
  const gone = (q.error as { code?: string } | null)?.code === 'NOT_FOUND'
  if (q.isError && !gone) return <Unreachable retry={() => q.refetch()} />
  if (q.isLoading) return <Waiting />
  const a = q.data
  if (!a?.accounts.length) return <Gone />
  const left = a.accounts.some((x) => x.link)
  return (
    <Page by={a.by} title={left ? 'Connect your accounts' : 'Your accounts are connected'}>
      <p className="muted e-lead">
        {left
          ? `${a.asker} asks to post for you with Wingpost. You connect each account yourself, so nobody here sees your passwords. You can take it back in the settings of each at any time.`
          : 'Thank you. You can close this page.'}
      </p>
      <ul className="guest-list">
        {a.accounts.map((x, i) => (
          <li key={i}>
            <Tile id={x.platform} short={x.short} />
            <span className="grow">
              {x.platformName}
              {x.account && <span className="muted small"> {x.account}</span>}
            </span>
            {x.link ? (
              <a
                className="btn sm"
                href={url(`c/${x.link}`)}
                aria-label={`Connect ${x.platformName}`}
              >
                Connect
              </a>
            ) : (
              <span className="tnote tnote-ok">
                <Icon n="check" /> Connected
              </span>
            )}
          </li>
        ))}
      </ul>
    </Page>
  )
}

export const Page = ({
  title,
  by,
  children,
}: {
  by?: From
  title: React.ReactNode
  children: React.ReactNode
}) => (
  <div className="e-login">
    <header className="e-lhead">
      <Brand by={by} />
    </header>
    <main className="e-lmain">
      <h1 className="serif e-h1">{title}</h1>
      {children}
    </main>
  </div>
)

export const Gone = ({ from = 'the person who sent it' }) => (
  <Page title="Nothing to see here">
    <p className="muted e-lead">{`This link does not work any more. Ask ${from} for a new one.`}</p>
  </Page>
)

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
  if (done) return <Done />
  if (!a) return <Gone />
  return (
    <Page
      by={a.by}
      title={
        <>
          <Tile id={a.platform} short={a.short} /> Connect your {a.platformName} account
        </>
      }
    >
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
        <KeyPage fields={a.fields} typed={keys} />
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
    </Page>
  )
}

function Done() {
  const [list] = React.useState(() => {
    try {
      return sessionStorage.getItem(LIST)
    } catch {
      return null
    }
  })
  return (
    <Page title="Your account is connected">
      {list ? (
        <a className="btn primary lg guest-next" href={url(`c/${list}`)}>
          Go on with the others
        </a>
      ) : (
        <p className="muted e-lead">Thank you. You can close this page.</p>
      )}
    </Page>
  )
}
