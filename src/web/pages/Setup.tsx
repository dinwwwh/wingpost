import * as React from 'react'

import { useApp } from '../ctx'
import { api, BASE, refresh } from '../lib'
import { Brand, Icon, toast, toastError } from '../ui'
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
          <p className="muted">Add the accounts you post from.</p>
        </div>
        <PublicUrl setup className="e-url" />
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

/**
 * The public URL, used for callback URLs and links. On Setup it is prefilled from the address in
 * the browser and saved as you type (shown, never guessed by the server); in Settings it has Save.
 */
export function PublicUrl({
  setup = false,
  className = '',
}: {
  setup?: boolean
  className?: string
}) {
  const { state, canFull } = useApp()
  const unsaved = state.urlSource === 'default'
  const locked = state.urlSource === 'fixed' || !canFull
  const [v, setV] = React.useState(() => (unsaved ? location.origin + BASE : state.baseUrl))
  const [busy, setBusy] = React.useState(false)
  const save = React.useCallback(async (url: string, quiet: boolean) => {
    setBusy(true)
    try {
      await api.settings.savePublicUrl({ url })
      if (!quiet) toast('Public URL saved')
      await refresh()
    } catch (err) {
      if (!quiet) toastError(err)
    } finally {
      setBusy(false)
    }
  }, [])
  // On Setup, save a moment after typing stops (and the prefilled value right away).
  React.useEffect(() => {
    if (!setup || locked || v.trim() === state.baseUrl || !URL.canParse(v.trim())) return
    const t = setTimeout(() => void save(v, true), unsaved ? 0 : 500)
    return () => clearTimeout(t)
  }, [setup, locked, v, state.baseUrl, unsaved, save])
  const help =
    state.urlSource === 'fixed'
      ? 'Set by the server.'
      : !canFull
        ? 'Only a Full session can change it.'
        : setup
          ? 'Callback URLs and links use this. Check it is the address people use to reach Wingpost.'
          : 'Changing it breaks callback URLs already set up on X and Facebook. Update them there too.'
  return (
    <form
      className={`field ${className}`}
      onSubmit={(e) => {
        e.preventDefault()
        void save(v, false)
      }}
    >
      <label className="flabel" htmlFor="public-url">
        Public URL of this server
      </label>
      {locked ? (
        <div className="ro">{state.baseUrl}</div>
      ) : (
        <div className="url-row">
          <input
            id="public-url"
            className="input mono"
            value={v}
            spellCheck={false}
            onChange={(e) => setV(e.target.value)}
          />
          {!setup && v.trim() !== state.baseUrl && (
            <button type="submit" className="btn" disabled={busy}>
              Save
            </button>
          )}
        </div>
      )}
      <span className="fhelp">{help}</span>
    </form>
  )
}
