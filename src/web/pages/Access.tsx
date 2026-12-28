import { useQuery } from '@tanstack/react-query'
import * as React from 'react'
import { renderSVG } from 'uqr'

import { useApp } from '../ctx'
import {
  ago,
  api,
  betterUrl,
  codeCmd,
  initial,
  onlyHere,
  orpc,
  type Scope,
  SCOPE_HELP,
  SCOPE_LABEL,
  SCOPES,
  shortDate,
  signInLink,
  signOut,
} from '../lib'
import { act, CmdLine, ConfirmButton, Seg, toastError, wait } from '../ui'

/** " and ended the 2 MCP tokens they made", when signing out ended any. */
const ended = (n: number, who: 'it' | 'they') =>
  n ? ` and ended the ${n} MCP token${n === 1 ? '' : 's'} ${who} made` : ''

/** Makes a sign-in code for another device, to type there or to scan with its camera. */
function NewCode({
  scope,
  sessions,
  onCode,
}: {
  scope: Scope
  sessions: { createdAt: Date; name: string }[]
  onCode: (until: number) => void
}) {
  const { state } = useApp()
  const [made, setMade] = React.useState<{ code: string; scope: Scope; createdAt: Date }>()
  const [busy, setBusy] = React.useState(false)
  async function make() {
    setBusy(true)
    try {
      const r = await api.access.newCode({ scope })
      setMade({ ...r, scope })
      onCode(+r.expiresAt)
    } catch (e) {
      toastError(e)
    }
    setBusy(false)
  }
  const joined = made && sessions.find((s) => s.createdAt >= made.createdAt)
  // This computer's own address opens nothing on another device: where this page is open may.
  const at = betterUrl(state.baseUrl) ?? state.baseUrl
  const near = onlyHere(at)
  const link = made && signInLink(at, made.code)
  return (
    <>
      {made && !joined && (
        <div className="new-code">
          {!near && (
            <div
              className="qr"
              role="img"
              aria-label="QR code that opens the sign-in page with this code"
              dangerouslySetInnerHTML={{ __html: renderSVG(link!, { border: 2 }) }}
            />
          )}
          <div role="status">
            <div className="mono new-code-n">
              {made.code.slice(0, 3)} {made.code.slice(3)}
            </div>
            <p className="muted small">
              {near ? (
                <>
                  On the device, open this computer’s address in your network, such as{' '}
                  <span className="mono">
                    {at.replace(/localhost|127[.\d]+|\[::1\]/, '192.168.1.5')}
                  </span>
                  , and enter the code.
                </>
              ) : (
                <>
                  Scan this with the device’s camera, or open <span className="mono">{at}</span>{' '}
                  there and enter the code.
                </>
              )}{' '}
              It gives {SCOPE_LABEL[made.scope]} access and works once, for 10 minutes.
            </p>
          </div>
        </div>
      )}
      {joined && (
        <p role="status" className="small">
          <strong>{joined.name}</strong> signed in.
        </p>
      )}
      <div>
        <button type="button" className="btn" disabled={busy} onClick={() => void make()}>
          {made ? 'Make another code' : 'Make a code'}
        </button>
      </div>
    </>
  )
}

export function Access() {
  const { canFull, scope: myScope, tz } = useApp()
  // While a code waits to be used, its device shows as soon as it signs in.
  const [until, setUntil] = React.useState(0)
  const q = useQuery({
    ...orpc.access.sessions.queryOptions(),
    refetchInterval: () => Date.now() < until && 3000,
  })
  const [scope, setScope] = React.useState<Scope>('draft')
  const cmd = `${codeCmd} --scope ${scope} --name "Phone"`
  // A revoked row goes away with the button pressed: focus moves to the list's heading first.
  const heading = React.useRef<HTMLHeadingElement>(null)
  return (
    <>
      <section className="card">
        {!canFull && (
          <div className="card-b">
            <div className="scope-note">
              This session has {SCOPE_LABEL[myScope]} access. Only a Full session can revoke other
              sessions.
            </div>
          </div>
        )}
        <div className="card-h">
          <h3>Sign in on another device</h3>
          <p>
            {canFull
              ? 'Choose the access, make a code, enter it on the device.'
              : 'Choose the access, run the command on your server, enter the code on the device.'}
          </p>
        </div>
        <div className="card-b dev-form">
          <div>
            <Seg
              label="Access for the new session"
              value={scope}
              onChange={setScope}
              options={SCOPES.map((s) => [s, SCOPE_LABEL[s]])}
            />
          </div>
          <p className="muted small">{SCOPE_HELP[scope]}</p>
          {canFull ? (
            <NewCode scope={scope} sessions={q.data ?? []} onCode={setUntil} />
          ) : (
            <CmdLine cmd={cmd} />
          )}
        </div>
      </section>
      <section className="card">
        <div className="card-h">
          <h3 ref={heading} tabIndex={-1}>
            Sessions
          </h3>
          <p>Every device signed in to this server, and what each one can do.</p>
        </div>
        <div className="card-b">
          <div className="sess-list">
            {(q.data ?? []).map((x) => (
              <div key={x.id} className="sess-row">
                <span className="av" aria-hidden="true">
                  {initial(x.name)}
                </span>
                <div className="grow">
                  <div className="th-author">{x.name}</div>
                  <div className="muted small">
                    Signed in {shortDate(x.createdAt, tz)} · last used{' '}
                    {ago(x.lastSeenAt).toLowerCase()}
                  </div>
                </div>
                <span className={x.scope === 'full' ? 'sess-scope sess-scope-full' : 'sess-scope'}>
                  {SCOPE_LABEL[x.scope]}
                </span>
                {x.current ? (
                  <span className="ps ps-published">This browser</span>
                ) : (
                  canFull && (
                    <ConfirmButton
                      className="btn sm"
                      again="Click again to sign it out and end its MCP tokens"
                      label={`Revoke ${x.name}`}
                      onConfirm={() =>
                        void act(api.access.revoke({ id: x.id }), (r) => {
                          heading.current?.focus()
                          return `Signed out ${x.name}${ended(r.tokens, 'it')}`
                        })
                      }
                    >
                      Revoke
                    </ConfirmButton>
                  )
                )}
              </div>
            ))}
          </div>
        </div>
        {/* Not before the list, which would push them away from under a click. */}
        {!q.isPending && (
          <div className="card-f">
            {canFull && (
              <ConfirmButton
                className="btn sm"
                again="Click again to sign them out and end their MCP tokens"
                onConfirm={() =>
                  void act(api.access.revokeOthers(), (r) =>
                    r.sessions || r.tokens
                      ? `Signed out every other device${ended(r.tokens, 'they')}`
                      : 'No other device was signed in.',
                  )
                }
              >
                Sign out other devices
              </ConfirmButton>
            )}
            <button
              type="button"
              className="btn sm"
              onClick={() => void wait(signOut()).catch(toastError)}
            >
              Sign out here
            </button>
          </div>
        )}
      </section>
    </>
  )
}
