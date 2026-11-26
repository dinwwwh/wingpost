import * as React from 'react'

import { api, errMsg, refresh, type Scope, SCOPE_HELP, SCOPE_LABEL } from '../lib'
import { Brand, CopyButton, Icon, Seg } from '../ui'

const CMDS = {
  docker: 'docker exec -it wingpost wingpost access-code',
  cli: 'wingpost access-code',
}

export function Unlock() {
  const [scope, setScope] = React.useState<Scope>('full')
  const [tab, setTab] = React.useState<'docker' | 'cli'>('docker')
  const [code, setCode] = React.useState('')
  const [focus, setFocus] = React.useState(false)
  const [err, setErr] = React.useState('')
  const [busy, setBusy] = React.useState(false)
  const cmd = `${CMDS[tab]} --scope ${scope}`
  const ref = React.useRef<HTMLInputElement>(null)
  React.useEffect(() => {
    document.title = 'Sign in · Wingpost'
    ref.current?.focus()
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
      await refresh()
    } catch (x) {
      setErr(errMsg(x))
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
        <h1 className="serif e-h1">Sign in to Wingpost</h1>
        <p className="muted e-lead">No passwords. Get a one-time code from your server.</p>
        <div className="e-step">
          <div className="e-step-h">
            <span className="e-n">01</span>Choose what this session can do
          </div>
          <div className="scope-pick">
            <Seg
              label="Session access"
              value={scope}
              onChange={setScope}
              options={(['read', 'draft', 'full'] as Scope[]).map((s) => [s, SCOPE_LABEL[s]])}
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
                <button
                  type="button"
                  className={tab === 'docker' ? 'ttab ttab-on' : 'ttab'}
                  aria-pressed={tab === 'docker'}
                  onClick={() => setTab('docker')}
                >
                  Docker
                </button>
                <button
                  type="button"
                  className={tab === 'cli' ? 'ttab ttab-on' : 'ttab'}
                  aria-pressed={tab === 'cli'}
                  onClick={() => setTab('cli')}
                >
                  Binary
                </button>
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
              Prints a 6-character code. It works once, for 10 minutes, and signs in one session
              with this access: {SCOPE_LABEL[scope]}.
            </div>
          </div>
        </div>
        <div className="e-step">
          <div className="e-step-h">
            <span className="e-n">03</span>Enter the code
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
                ref={ref}
                className="cinput"
                value={code}
                maxLength={8}
                autoComplete="one-time-code"
                spellCheck={false}
                autoCapitalize="characters"
                inputMode="text"
                onChange={(e) => {
                  setErr('')
                  setCode(
                    e.target.value
                      .toUpperCase()
                      .replace(/[^A-Z0-9]/g, '')
                      .slice(0, 6),
                  )
                }}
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
          </form>
        </div>
      </main>
    </div>
  )
}
