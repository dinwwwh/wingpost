import * as React from 'react'

import { OfflineBar, useApp, useRoute } from '../ctx'
import { api, betterUrl, refresh, signOut, url } from '../lib'
import { act, Brand, Icon, toast, toastError } from '../ui'
import { ChannelsPanel } from './Channels'

export function Setup() {
  const { state } = useApp()
  const { go } = useRoute()
  const on = state.channels.filter((c) => c.enabled)
  const ok = on.filter((c) => c.status === 'ok')
  React.useEffect(() => {
    document.title = 'Set up · Wingpost'
  }, [])
  // The browser's time zone, so posts are not scheduled in the server's (often UTC).
  // Then the calendar, also when a channel's sign-in brought the browser back to Settings.
  const finish = async (to = '') => {
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone
    if (await act(api.settings.finishSetup({ timezone: tz }))) go(to)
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
          <p className="muted small">
            Moving from another server?{' '}
            <button
              type="button"
              className="lnk"
              onClick={() => void finish('settings/backup?restore')}
            >
              Restore a backup
            </button>
          </p>
        </div>
        <PublicUrl setup className="e-url" />
        <OfflineBar />
        <ChannelsPanel />
        <div className="e-actions">
          <button type="button" className="btn" onClick={() => void signOut().catch(toastError)}>
            <Icon n="back" /> Sign out
          </button>
          <span className="grow"></span>
          <span className="muted small">
            {on.length ? `${ok.length} of ${on.length} on and connected` : 'No channels on yet'}
          </span>
          <button type="button" className="btn primary" onClick={() => void finish()}>
            {ok.length ? 'Open the calendar' : 'Skip for now'} <Icon n="arrow" />
          </button>
        </div>
      </main>
    </div>
  )
}

/**
 * The public URL, used for callback URLs and links. On Setup it is prefilled from the address in
 * the browser and saved when you leave the field (shown, never guessed by the server); in Settings it
 * has Save.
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
  // What the person typed; until then the saved URL, or the browser's address before one is saved.
  const [typed, setTyped] = React.useState<string | null>(null)
  const v = typed ?? (unsaved ? url('./') : state.baseUrl)
  // What this field saved last. A URL saved elsewhere (another device, the command line) replaces
  // what was typed here, so it is not saved back over.
  const mine = React.useRef<string | null>(null)
  React.useEffect(() => {
    if (state.baseUrl !== mine.current) setTyped(null)
  }, [state.baseUrl])
  // The server saves it with a trailing slash, so compare the same way. The default address is
  // only assumed until someone saves it.
  const changed = unsaved || asSaved(v) !== state.baseUrl
  // The app is served under the saved URL's path, so this page is only reached under the same path.
  const samePath = URL.parse(asSaved(v))?.pathname === new URL(url('./')).pathname
  const here = !locked && betterUrl(state.baseUrl)
  const [busy, setBusy] = React.useState(false)
  // A save that did not get through: Save shows, and on Setup it is tried again once back online.
  const [failed, setFailed] = React.useState(false)
  async function save(value: string, quiet: boolean) {
    setBusy(true)
    setFailed(false)
    try {
      mine.current = asSaved(value)
      await api.settings.savePublicUrl({ url: value })
      // Another path: this page is gone from where it is, so go where the app now is.
      if (!samePath) return location.assign(asSaved(value))
      if (!quiet) toast('Public URL saved')
      await refresh()
    } catch (err) {
      setFailed(true)
      if (!quiet) toastError(err)
    } finally {
      setBusy(false)
    }
  }
  // On Setup, the prefilled value is saved right away, and a typed one when you leave the field
  // (a pause may be half way through it). Another path waits for Save.
  React.useEffect(() => {
    if (!setup || locked || !unsaved || typed !== null || !samePath) return
    const t = setTimeout(() => void save(v, true), 0)
    return () => clearTimeout(t)
  }, [setup, locked, v, typed, unsaved, samePath])
  const saveOnLeave = (e: React.FocusEvent) => {
    const toSave = (e.relatedTarget as HTMLElement | null)?.matches('[type=submit]')
    if (setup && changed && samePath && !toSave && URL.canParse(v.trim())) void save(v, true)
  }
  React.useEffect(() => {
    // As the quiet save above: never another path without Save.
    if (!failed || !setup || locked || !samePath) return
    const again = () => void save(v, true)
    addEventListener('online', again)
    return () => removeEventListener('online', again)
  }, [failed, setup, locked, samePath, v])
  const help =
    state.urlSource === 'fixed'
      ? 'Set by the server.'
      : !canFull
        ? 'Only a Full session can change it.'
        : setup
          ? 'Callback URLs and links use this. Check it is the address people use to reach Wingpost.'
          : samePath
            ? 'Changing it breaks callback URLs already set up on platforms you sign in to. Update them there too.'
            : 'Changing it breaks callback URLs already set up on platforms you sign in to. Update them there too. At another path, your other devices sign in again.'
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
            autoCapitalize="off"
            autoCorrect="off"
            spellCheck={false}
            onChange={(e) => setTyped(e.target.value)}
            onBlur={saveOnLeave}
          />
          {(!setup || typed !== null || failed) && changed && (
            <button
              type="submit"
              className="btn"
              disabled={busy}
              // Safari does not say that the field was left for this button: stay in it.
              onMouseDown={(e) => e.preventDefault()}
            >
              Save
            </button>
          )}
        </div>
      )}
      {here && asSaved(v) !== here && (
        <span className="fhelp">
          You opened this page at {here}.{' '}
          <button type="button" className="link" onClick={() => setTyped(here)}>
            Use that
          </button>
        </span>
      )}
      <span className="fhelp">{help}</span>
    </form>
  )
}

/** A typed URL as the server keeps it: a path ending in /, no query or fragment. */
function asSaved(raw: string) {
  const u = URL.parse(raw.trim())
  if (!u) return raw.trim()
  if (!u.pathname.endsWith('/')) u.pathname += '/'
  u.search = ''
  u.hash = ''
  return u.href
}
