import * as React from 'react'

import { type Scope, type State, when } from './lib'
import type { ComposeInit } from './pages/Composer'
import { Icon } from './ui'

export const RouteCtx = React.createContext<{ path: string; go: (p: string) => void }>({
  path: '',
  go: () => {},
})
export const useRoute = () => React.useContext(RouteCtx)

export type AppCtx = {
  state: State
  scope: Scope
  canDraft: boolean
  canWrite: boolean
  canFull: boolean
  tz: string
  compose: (init?: ComposeInit) => void
}
export const Ctx = React.createContext<AppCtx>(null as any)
export const useApp = () => React.useContext(Ctx)

export function FailBar() {
  const { state } = useApp()
  const { go } = useRoute()
  const n = state.counts.failed
  if (!n) return null
  return (
    <div className="fail-bar" role="status">
      <Icon n="warn" />
      <span className="grow">
        {n === 1 ? '1 post failed to publish.' : `${n} posts failed to publish.`} Open it to see why
        and try again.
      </span>
      <button type="button" className="btn sm" onClick={() => go('queue?filter=failed')}>
        Review
      </button>
    </div>
  )
}

/** Shown to Full sessions on Calendar and Queue, right after FailBar, while backups fail. */
export function BackupBar() {
  const { state, tz, canFull } = useApp()
  const { go } = useRoute()
  const f = state.backupFailing
  if (!f || !canFull) return null
  const last = f.lastAt
    ? `The last good one is from ${when(new Date(f.lastAt), tz).replace(/^(Today|Yesterday)/, (d) => d.toLowerCase())}.`
    : 'None has worked yet.'
  return (
    <div className="fail-bar" role="status">
      <Icon n="warn" />
      <span className="grow">Backups are failing. {last}</span>
      <button type="button" className="btn sm" onClick={() => go('settings/backup')}>
        Open Backups
      </button>
    </div>
  )
}
