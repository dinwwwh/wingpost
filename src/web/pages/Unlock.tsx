import * as React from 'react'

import {
  api,
  codeCmd,
  codeFrom,
  errMsg,
  inIosBrowser,
  queryClient,
  refresh,
  type Scope,
  SCOPE_HELP,
  SCOPE_LABEL,
  SCOPES,
} from '../lib'
import { Brand, CopyButton, Icon, Seg, wait } from '../ui'

const asCode = (s: string) =>
  s
    .normalize('NFKC')
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '')
    .slice(0, 6)

/** Also shown where someone is signed in already, when they open it with a code. */
export function Unlock({ signedIn, close }: { signedIn: boolean; close: () => void }) {
  const [scope, setScope] = React.useState<Scope>('full')
  // As typed while a keyboard still puts its letters together (Japanese): changing them would stop it.
  const [typed, setTyped] = React.useState('')
  const code = asCode(typed)
  // Brought by a QR code: how to get one is only said if it turns out not to work.
  const [scanned, setScanned] = React.useState(false)
  const [focus, setFocus] = React.useState(false)
  const [err, setErr] = React.useState('')
  const [busy, setBusy] = React.useState(false)
  const cmd = `${codeCmd} --scope ${scope}`
  React.useEffect(() => {
    document.title = 'Sign in · Wingpost'
    // From a QR code, also one scanned with this page already open.
    const scan = () => {
      const c = asCode(codeFrom(location.hash))
      if (!c) return
      setTyped(c)
      setErr('')
      setScanned(true)
      // It works once, so it need not stay in the address.
      history.replaceState(history.state, '', location.pathname + location.search)
    }
    scan()
    addEventListener('hashchange', scan)
    return () => removeEventListener('hashchange', scan)
  }, [])

  async function submit(e: React.FormEvent) {
    e.preventDefault()
    if (code.length < 6) {
      setErr('Enter all 6 characters of the code.')
      return
    }
    setBusy(true)
    setErr('')
    try {
      await api.auth.redeem({ code })
      const me = await api.auth.me().catch(() => null)
      if (me && !me.signedIn)
        throw new Error(
          'The code is right, but your browser did not keep the sign-in. Allow cookies for this site, then use a new code.',
        )
      // Nothing the last session saw is shown to this one, which may have less access.
      queryClient.removeQueries({ type: 'inactive' })
      close()
      await refresh()
    } catch (x) {
      setErr(errMsg(x))
      setScanned(false)
      setBusy(false)
      // The button was disabled while checking, which drops focus: back to the code.
      document.getElementById('code-in')?.focus()
    }
  }

  return (
    <div className="e-login">
      <header className="e-lhead">
        <Brand />
        <span className="e-host mono">{location.host}</span>
      </header>
      <main className="e-lmain">
        <h1 className="serif e-h1">Sign in to Wingpost</h1>
        <p className="muted e-lead">
          {scanned
            ? signedIn
              ? 'This device is signed in already. The code signs it in again, with the access it was made for.'
              : 'Your one-time code is filled in.'
            : 'No passwords. Get a one-time code from your server.'}
        </p>
        {scanned && inIosBrowser() && (
          // The Home Screen app has a sign-in of its own, and the code works once.
          <p className="muted small e-or">
            Want Wingpost on your Home Screen, with notifications? Add it first (Share › Add to Home
            Screen), and enter this code there.
          </p>
        )}
        {!scanned && (
          <>
            <div className="e-step">
              <div className="e-step-h">
                <span className="e-n">01</span>Choose what this session can do
              </div>
              <div className="scope-pick">
                <Seg
                  label="Session access"
                  value={scope}
                  onChange={setScope}
                  options={SCOPES.map((s) => [s, SCOPE_LABEL[s]])}
                />
                <p className="muted small">{SCOPE_HELP[scope]}</p>
              </div>
            </div>
            <div className="e-step">
              <div className="e-step-h">
                <span className="e-n">02</span>Run this on your server
              </div>
              <div className="term">
                <div className="term-top">
                  <div className="ttabs">
                    <span className="ttab ttab-on">Docker</span>
                  </div>
                  <CopyButton text={cmd} className="tcopy" />
                </div>
                <div className="term-body">
                  <span className="prompt">$</span>
                  {/* Wraps between words only, never after a hyphen in --scope. */}
                  <code>
                    {cmd.split(' ').map((w, i) => (
                      <React.Fragment key={i}>
                        {i > 0 && ' '}
                        <span className="nowrap">{w}</span>
                      </React.Fragment>
                    ))}
                  </code>
                </div>
                <div className="term-out">
                  Prints a 6-character code. It works once, for 10 minutes.
                </div>
              </div>
              <p className="muted small e-or">
                Or get the code on a device that is signed in with Full access: Settings › Access.
              </p>
            </div>
          </>
        )}
        <div className="e-step">
          <div className="e-step-h">
            {!scanned && <span className="e-n">03</span>}Enter the code
          </div>
          <form className="codeform" onSubmit={submit}>
            <label className="flabel" htmlFor="code-in">
              Access code
            </label>
            <div className="cboxes">
              {Array.from({ length: 6 }, (_, i) => (
                <span
                  key={i}
                  className={
                    'cbox' +
                    (code[i] ? ' cbox-fill' : '') +
                    (focus && i === Math.min(code.length, 5) ? ' cbox-on' : '')
                  }
                  aria-hidden="true"
                >
                  {code[i] ?? ''}
                </span>
              )).flatMap((box, i) =>
                i === 3 ? [<span key="gap" aria-hidden="true" />, box] : [box],
              )}
              <input
                id="code-in"
                autoFocus
                className="cinput"
                value={typed}
                autoComplete="one-time-code"
                spellCheck={false}
                autoCapitalize="characters"
                inputMode="text"
                onChange={(e) => {
                  setErr('')
                  const { value } = e.target
                  setTyped((e.nativeEvent as InputEvent).isComposing ? value : asCode(value))
                }}
                onCompositionEnd={(e) => setTyped(asCode(e.currentTarget.value))}
                onFocus={() => setFocus(true)}
                onBlur={() => setFocus(false)}
              />
            </div>
            {err && (
              <div className="err" role="alert">
                {err}
              </div>
            )}
            <button className="btn primary lg full" type="submit" disabled={busy} aria-busy={busy}>
              Unlock workspace <Icon n="arrow" />
            </button>
            {signedIn && (
              <button className="btn lg full" type="button" disabled={busy} onClick={close}>
                Stay signed in as now
              </button>
            )}
          </form>
        </div>
      </main>
    </div>
  )
}

/** The server did not answer (offline, down, away from home): signing in again would not help. */
export function Unreachable({ retry }: { retry: () => Promise<unknown> }) {
  return (
    <div className="e-login">
      <header className="e-lhead">
        <Brand />
        <span className="e-host mono">{location.host}</span>
      </header>
      <main className="e-lmain">
        <h1 className="serif e-h1">Can’t reach Wingpost</h1>
        <p className="muted e-lead">
          Check your connection, or that the server is running. This page tries again by itself.
        </p>
        <button type="button" className="btn primary" onClick={() => void wait(retry())}>
          Try again
        </button>
      </main>
    </div>
  )
}
