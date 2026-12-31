import { useQuery } from '@tanstack/react-query'
import * as React from 'react'

import { useApp } from '../ctx'
import { allows, api, errMsg, orpc, type Scope, SCOPE_LABEL, SCOPES } from '../lib'
import { Brand, Seg } from '../ui'
import { PickGroup, TOKEN_HELP } from './Mcp'

/** An app (Claude, ChatGPT) sent the person here to be let in to MCP: oauth/authorize. */
export function Connect() {
  const { scope: my, canDraft } = useApp()
  const [query] = React.useState(() => Object.fromEntries(new URLSearchParams(location.search)))
  const [scope, setScope] = React.useState<Scope>('draft')
  const [group, setGroup] = React.useState<string>()
  const [err, setErr] = React.useState('')
  const [busy, setBusy] = React.useState(false)
  /** The address of an app on this device: opening it leaves this page where it is. */
  const [opens, setOpens] = React.useState('')
  const app = useQuery(orpc.mcp.asking.queryOptions({ input: { query } }))
  React.useEffect(() => {
    document.title = 'Connect an app · Wingpost'
  }, [])
  const a = app.data
  if (!a && !app.error) return null

  async function allow() {
    setBusy(true)
    setErr('')
    try {
      const { url } = await api.mcp.allow({ query, scope, group })
      if (!/^https?:/.test(url)) setOpens(url)
      // The page is left: Back does not come here again.
      location.replace(url)
    } catch (e) {
      setErr(errMsg(e))
      setBusy(false)
    }
  }

  return (
    <div className="e-login">
      <header className="e-lhead">
        <Brand />
        <span className="e-host mono">{location.host}</span>
      </header>
      <main className="e-lmain">
        {!a ? (
          <>
            <h1 className="serif e-h1">Can’t connect this app</h1>
            <p className="muted e-lead">{errMsg(app.error)}</p>
          </>
        ) : opens ? (
          <>
            <h1 className="serif e-h1">Go back to {a.name}</h1>
            <p className="muted e-lead">Allowed. If it did not open by itself, open it here.</p>
            <div className="row">
              <a className="btn primary lg" href={opens}>
                Open {a.name}
              </a>
            </div>
          </>
        ) : (
          <>
            <h1 className="serif e-h1">Let {a.name} use Wingpost?</h1>
            <p className="muted e-lead">
              Allow it only if you just asked for this{' '}
              {a.host ? (
                <>
                  on <strong>{a.host}</strong>
                </>
              ) : (
                'in an app on this device'
              )}
              . You can take it back in Settings › MCP.
            </p>
            {canDraft ? (
              <div className="e-step">
                <div className="e-step-h">What it can do</div>
                <div className="scope-pick">
                  <Seg
                    label="Access"
                    value={scope}
                    onChange={setScope}
                    options={SCOPES.filter((s) => allows(my, s)).map((s) => [s, SCOPE_LABEL[s]])}
                  />
                  <p className="muted small">{TOKEN_HELP[scope]}</p>
                  <PickGroup label="Channels it sees" value={group} onChange={setGroup} />
                </div>
              </div>
            ) : (
              <div className="nochs">
                This device has Read access. Connecting an app needs Draft or more.
              </div>
            )}
            {err && (
              <div className="err" role="alert">
                {err}
              </div>
            )}
            <div className="row">
              {canDraft && (
                <button
                  type="button"
                  className="btn primary lg"
                  onClick={allow}
                  disabled={busy}
                  aria-busy={busy}
                >
                  Allow
                </button>
              )}
              <a className="btn lg" href={a.cancel}>
                Cancel
              </a>
            </div>
          </>
        )}
      </main>
    </div>
  )
}
