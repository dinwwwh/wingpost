import { useQuery } from '@tanstack/react-query'
import * as React from 'react'

import { useApp } from '../ctx'
import {
  api,
  orpc,
  problemsOnly,
  pushAgain,
  pushStart,
  setProblemsOnly,
  shortDate,
  subscribe,
  turnOnPush,
} from '../lib'
import { act, ConfirmButton, Switch, toast, toastError, useOneAtATime } from '../ui'

/** Problems also go to ntfy, Discord or Slack: for a server without https, or a team's chat. */
export function ProblemHook() {
  const { tz } = useApp()
  const q = useQuery(orpc.push.hook.queryOptions())
  const [url, setUrl] = React.useState('')
  const [edit, setEdit] = React.useState(false)
  const [saving, one] = useOneAtATime()
  const { updatedAt, error } = q.data ?? {}
  return (
    <section className="card">
      <div className="card-h">
        <h3>Problems in ntfy, Discord or Slack</h3>
        <p>
          Also sends what goes wrong, such as a failed post, to an ntfy topic or a Discord or Slack
          webhook. Works without https too.
        </p>
      </div>
      <div className="card-b">
        {/* The card keeps its place while it loads. */}
        {!q.data ? (
          <p className="muted small">
            {q.isError ? 'Could not load this. Try again in a moment.' : 'Loading…'}
          </p>
        ) : updatedAt && !edit ? (
          <div className="sec">
            <span className="sec-st">Saved</span>
            <span className="muted small">Updated {shortDate(updatedAt, tz)}</span>
            <span className="grow" />
            <ConfirmButton
              className="ghost sm"
              again="Click again to remove"
              label="Remove the address"
              onConfirm={() => void act(api.push.removeHook(), 'Address removed')}
            >
              Remove
            </ConfirmButton>
            <button
              type="button"
              className="ghost sm"
              aria-label="Replace the address"
              onClick={() => setEdit(true)}
            >
              Replace
            </button>
          </div>
        ) : (
          <form
            className="row"
            onSubmit={(e) => {
              e.preventDefault()
              void one(async () => {
                if (
                  !(await act(api.push.saveHook({ url }), 'Connected. A first message is there.'))
                )
                  return
                setUrl('')
                setEdit(false)
              })
            }}
          >
            <input
              className="input"
              type="url"
              autoComplete="off"
              aria-label="Address of the topic or webhook"
              placeholder="https://ntfy.sh/your-topic"
              value={url}
              maxLength={2000}
              onChange={(e) => setUrl(e.target.value)}
            />
            <button type="submit" className="btn sm" disabled={saving || !url.trim()}>
              Connect
            </button>
          </form>
        )}
        {error && updatedAt && !edit && (
          <div className="err small">The last one did not get there. {error}</div>
        )}
      </div>
    </section>
  )
}

/** Web Push opt-in: works in Safari 16.4+ once the app is added to the Home Screen, and in other browsers. */
export function Notifications() {
  const { state } = useApp()
  const [status, setStatus] = React.useState(pushStart)
  const [only, setOnly] = React.useState(problemsOnly)
  React.useEffect(() => {
    if (status !== 'off') return
    ;(async () => {
      await pushAgain(state.actor.id)
      const reg = await navigator.serviceWorker.getRegistration()
      if (Notification.permission === 'granted' && (await reg?.pushManager.getSubscription()))
        setStatus('on')
    })().catch(() => {})
  }, [])
  async function turnOn() {
    try {
      // Closing the browser's question blocks nothing: the switch stays.
      const p = await turnOnPush()
      if (p !== 'granted') return setStatus(p === 'denied' ? 'denied' : 'off')
      setStatus('on')
      toast('Notifications are on')
    } catch (e) {
      toastError(e)
    }
  }
  async function change(v: boolean) {
    setOnly(v)
    try {
      await subscribe(await navigator.serviceWorker.ready, v)
      setProblemsOnly(v)
    } catch (e) {
      setOnly(!v)
      toastError(e)
    }
  }
  async function turnOff() {
    try {
      const reg = await navigator.serviceWorker.getRegistration()
      const sub = await reg?.pushManager.getSubscription()
      if (sub) {
        await api.push.unsubscribe({ endpoint: sub.endpoint }).catch(() => {})
        await sub.unsubscribe()
      }
      setStatus('off')
    } catch (e) {
      toastError(e)
    }
  }
  return (
    <section className="card">
      <div className="card-h">
        <div className="row">
          <h3 className="grow">Notifications on this device</h3>
          {(status === 'on' || status === 'off') && (
            <Switch
              on={status === 'on'}
              onChange={(v) => (v ? turnOn() : turnOff())}
              label="Notifications on this device"
            />
          )}
        </div>
        <p>
          {
            {
              'insecure': 'Notifications need this server’s https address.',
              'unsupported': 'This browser cannot show notifications from Wingpost.',
              'needs-install':
                'On iPhone and iPad, add Wingpost to your Home Screen first (Share › Add to Home Screen), then open it from there, sign in with a new code, and turn on notifications.',
              'off':
                'Get a notification when someone replies, a post fails to publish, your queue is empty, or an AI assistant wrote something for you to look over. The app icon shows how many replies are unread.',
              'on': only
                ? 'This device gets a notification only when something goes wrong, such as a failed post or a channel that signed you out.'
                : 'This device gets a notification for new replies, failed posts, an empty queue, and what AI assistants write for you to look over.',
              'denied':
                'Notifications are blocked for this site. Allow them in your browser settings to turn them on.',
            }[status]
          }
        </p>
        {status === 'on' && (
          <div className="row push-only">
            <span className="grow">Only when something goes wrong</span>
            <Switch on={only} onChange={change} label="Only when something goes wrong" />
          </div>
        )}
      </div>
      {status === 'on' && (
        <div className="card-f">
          <button
            type="button"
            className="btn sm"
            onClick={() => act(api.push.test(), 'Test sent')}
          >
            Send a test
          </button>
        </div>
      )}
    </section>
  )
}
