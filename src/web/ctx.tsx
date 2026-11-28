import * as React from 'react'

import { plural, type Scope, type State, when } from './lib'
import type { ComposeInit } from './pages/Composer'
import { Icon, Tile } from './ui'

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
  /** The group Calendar and Queue show, or null for every channel. */
  group: State['groups'][number] | null
  setGroup: (id: string | null) => void
}
export const Ctx = React.createContext<AppCtx>(null as any)
export const useApp = () => React.useContext(Ctx)

/** A warning strip at the top of Calendar and Queue, with one button that opens the fix. */
function Bar({ text, button, to }: { text: string; button: string; to: string }) {
  const { go } = useRoute()
  return (
    <div className="fail-bar" role="status">
      <Icon n="warn" />
      <span className="grow">{text}</span>
      <button type="button" className="btn sm" onClick={() => go(to)}>
        {button}
      </button>
    </div>
  )
}

export function FailBar() {
  const n = useApp().state.counts.failed
  if (!n) return null
  return (
    <Bar
      text={`${plural(n, 'post')} failed to publish. Open it to see why and try again.`}
      button="Review"
      to="queue?filter=failed"
    />
  )
}

/** Shown to Full sessions right after FailBar, while backups fail. */
export function BackupBar() {
  const { state, tz } = useApp()
  const f = state.backupFailing
  if (!f) return null
  const last = f.lastAt
    ? `The last good one is from ${when(new Date(f.lastAt), tz).replace(/^(Today|Yesterday)/, (d) => d.toLowerCase())}.`
    : 'None has worked yet.'
  return <Bar text={`Backups are failing. ${last}`} button="Open Backups" to="settings/backup" />
}

/** Picks the group Calendar and Queue show. Only there while groups exist. */
export function GroupPick() {
  const { state, group, setGroup } = useApp()
  if (!state.groups.length) return null
  return (
    <select
      className="input grp-pick"
      aria-label="Show posts for"
      value={group?.id ?? ''}
      onChange={(e) => setGroup(e.target.value || null)}
    >
      <option value="">All channels</option>
      {state.groups.map((g) => (
        <option key={g.id} value={g.id}>
          {g.name}
        </option>
      ))}
    </select>
  )
}

/** The channel tiles of a post. */
export function Chips({ ids }: { ids: string[] }) {
  const { state } = useApp()
  return (
    <>
      {ids.map((id) => {
        const c = state.channels.find((x) => x.id === id)
        return c ? <Tile key={id} id={c.platform} short={c.short} size="xs" title={c.name} /> : null
      })}
    </>
  )
}
