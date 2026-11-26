import * as React from 'react'

import { useApp } from '../ctx'
import { api, refresh } from '../lib'
import { Brand, Icon, toastError } from '../ui'
import { ChannelsPanel } from './Channels'

export function Setup() {
  const { state } = useApp()
  const on = state.channels.filter((c) => c.enabled)
  const ok = on.filter((c) => c.status === 'ok')
  React.useEffect(() => {
    document.title = 'Set up · Wingpost'
  }, [])
  async function finish() {
    try {
      await api.settings.finishSetup()
      await refresh()
    } catch (e) {
      toastError(e)
    }
  }
  async function signOut() {
    await api.auth.signOut().catch(() => {})
    await refresh()
  }
  return (
    <div className="e-page">
      <header className="e-top">
        <div className="e-top-in">
          <Brand />
          <span className="grow"></span>
          <span className="e-prog mono">Step 2 of 2 · Channels</span>
        </div>
      </header>
      <main className="e-wrap">
        <div className="e-head">
          <h1 className="serif e-h1">Where do you post?</h1>
          <p className="muted">
            Turn on any platform you use. Every one is optional, and you can add more later.
          </p>
        </div>
        <div className="field e-url">
          <span className="flabel">Public URL of this server</span>
          <div className="ro">{state.baseUrl}</div>
          <span className="fhelp">
            From <code>--url</code> (or <code>WINGPOST_URL</code>) on the server. Callback URLs
            below are built from it. To change it, restart Wingpost with a new <code>--url</code>.
          </span>
        </div>
        <ChannelsPanel />
        <div className="e-actions">
          <button type="button" className="btn" onClick={signOut}>
            <Icon n="back" /> Sign out
          </button>
          <span className="grow"></span>
          <span className="muted small">
            {on.length ? `${ok.length} of ${on.length} on and connected` : 'No channels on yet'}
          </span>
          <button type="button" className="btn primary" onClick={finish}>
            {ok.length ? 'Open the calendar' : 'Skip for now'} <Icon n="arrow" />
          </button>
        </div>
      </main>
    </div>
  )
}
