import * as React from 'react'

import type { Scope, State } from './lib'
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

export function BackupBar() {
  const { state } = useApp()
  const { go, path } = useRoute()
  if (!state.backupError || path.startsWith('settings/backup')) return null
  return (
    <div className="fail-bar" role="status">
      <Icon n="warn" />
      <span className="grow">The last backup failed: {state.backupError}</span>
      <button type="button" className="btn sm" onClick={() => go('settings/backup')}>
        Open
      </button>
    </div>
  )
}
