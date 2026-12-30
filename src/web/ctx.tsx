import { useQuery } from '@tanstack/react-query'
import * as React from 'react'

import { BRAND } from '../brand'
import {
  accountName,
  api,
  BASE,
  canPost,
  initial,
  names,
  orpc,
  plural,
  pushStart,
  queryClient,
  type Scope,
  type State,
  turnOnPush,
  unreachable,
  url,
  whenInText,
} from './lib'
import type { ComposeInit } from './pages/Composer'
import {
  act,
  endsIn,
  fixWord,
  Icon,
  notConnected,
  STATUS_LABEL,
  Tile,
  toast,
  toastError,
} from './ui'

export const RouteCtx = React.createContext<{ path: string; go: (p: string) => void }>({
  path: '',
  go: () => {},
})
export const useRoute = () => React.useContext(RouteCtx)

/** A link to a page of the app: with Ctrl or the middle button it opens in a new tab, as any link. */
export function PageLink({
  to,
  on,
  className,
  children,
}: {
  to: string
  /** The page that is open. */
  on: boolean
  className: string
  children: React.ReactNode
}) {
  const { go } = useRoute()
  return (
    <a
      href={BASE + to}
      className={className}
      aria-current={on ? 'page' : undefined}
      draggable={false}
      onClick={(e) => {
        if (e.ctrlKey || e.metaKey || e.shiftKey || e.altKey) return
        e.preventDefault()
        go(to)
      }}
    >
      {children}
    </a>
  )
}

export type AppCtx = {
  state: State
  scope: Scope
  canDraft: boolean
  canWrite: boolean
  canFull: boolean
  tz: string
  compose: (init?: ComposeInit) => void
  /** What Calendar and Queue show: "all", "g:<group id>", "ch:<channel id>" or "l:<label>". */
  show: string
  /** The channels whose posts Calendar and Queue show, or null for all. */
  showChannels: string[] | null
  /** The label whose posts they show, or null for all. */
  showLabel: string | null
  setShow: (v: string) => void
}
export const Ctx = React.createContext<AppCtx>(null as any)
export const useApp = () => React.useContext(Ctx)

/** A warning strip at the top of Calendar and Queue, with one button that opens the fix. */
function Bar({ text, button, to }: { text: string; button: string; to: string | (() => void) }) {
  const { go } = useRoute()
  return (
    <div className="fail-bar" role="status">
      <Icon n="warn" />
      <span className="grow">{text}</span>
      <button
        type="button"
        className="btn sm"
        onClick={() => (typeof to === 'string' ? go(to) : to())}
      >
        {button}
      </button>
    </div>
  )
}

/**
 * Shown while something on screen could not be loaded because the server can't be reached, so
 * an empty list or a zero is not taken for the real thing.
 */
export function OfflineBar() {
  const cache = queryClient.getQueryCache()
  const was = React.useRef(false)
  const off = React.useSyncExternalStore(
    (f) => cache.subscribe(f),
    () =>
      (was.current = cache.getAll().some(
        (q) =>
          q.getObserversCount() > 0 &&
          // Paused: the browser knows it is offline, so it waits to ask.
          (q.state.fetchStatus === 'paused' ||
            (q.state.status === 'error' && unreachable(q.state.error)) ||
            // Kept while it asks again: a query with no data has no error during a retry.
            (was.current && q.state.status === 'pending' && q.state.errorUpdateCount > 0)),
      )),
  )
  // A sign-in page in front of the server (Cloudflare Access, Authelia) sends every request to
  // itself once its own session ends. Only a page load can show it.
  const [signIn, setSignIn] = React.useState(false)
  // A restart or an upgrade: what failed is asked again until the server answers, and the bar goes.
  React.useEffect(() => {
    if (!off) return
    const look = () =>
      fetch(BASE, { redirect: 'manual', cache: 'no-store' })
        .then((r) => setSignIn(r.type === 'opaqueredirect'))
        .catch(() => {})
    void look()
    const t = setInterval(() => {
      void look()
      void queryClient.refetchQueries(
        { type: 'active', predicate: (q) => !!q.state.error },
        // A slow answer on its way is left to finish, not asked again.
        { cancelRefetch: false },
      )
    }, 5000)
    return () => clearInterval(t)
  }, [off])
  if (!off) return null
  if (signIn)
    return (
      <Bar
        text={`The sign-in page in front of ${BRAND.name} asks you to sign in again.`}
        button="Sign in"
        to={() => location.reload()}
      />
    )
  return (
    <Bar
      text={`Can't reach ${BRAND.name}, so this page may be empty or out of date. Check your connection.`}
      button="Try again"
      to={() => void queryClient.refetchQueries({ type: 'active' })}
    />
  )
}

/** `review` replaces going to the Queue's Failed tab, for the Queue itself. */
function FailBar({ review }: { review?: () => void }) {
  const { state, show, setShow, canWrite } = useApp()
  const { go } = useRoute()
  const n = state.counts.failed
  if (!n) return null
  // Only Write access can try a post again.
  const why = canWrite ? 'See why and try again' : 'See why'
  return (
    <Bar
      text={`${plural(n, 'post')} failed to publish. ${why}.`}
      button="Review"
      to={() => {
        // The count is for every channel: show them all, or the failed post may not be listed.
        if (show !== 'all') setShow('all')
        if (review) review()
        else go('queue?filter=failed')
      }}
    />
  )
}

/** The posts that are due where only the person can post them, one at a time. */
function ForYouBar() {
  const { state, compose } = useApp()
  const [first, ...more] = state.waiting
  if (!first) return null
  return (
    <div className="ask-bar" role="status">
      <span className="grow">
        “{first.text}” is due on {first.name}, for you to post there.
        {more.length > 0 && ` ${plural(more.length, 'more post')} after it.`}
      </span>
      <button type="button" className="btn sm primary" onClick={() => compose({ id: first.id })}>
        Open
      </button>
    </div>
  )
}

/** Shown to Full sessions while a channel is signed out or was never connected, or in the last week before it will be. */
function ReconnectBar() {
  const { state, canFull } = useApp()
  const on = state.channels.filter((c) => c.enabled)
  // One that was connected may only have failed its test while the platform was down.
  const out = on.filter((x) => x.status === 'expired' || (!x.account && notConnected(x)))
  const c = out[0] ?? on.find(endsIn)
  if (!c || !canFull) return null
  const ends = endsIn(c)
  const them = out.length > 1 ? 'them' : 'it'
  return (
    <Bar
      text={
        ends
          ? `${c.name} signs ${BRAND.name} out ${ends}. Reconnect it before then, or posts there will fail.`
          : out.every((x) => fixWord(x) === 'Reconnect')
            ? `${names(out)} signed ${BRAND.name} out. Posts there will fail until you reconnect ${them}.`
            : `${names(out)} ${out.length > 1 ? 'are' : 'is'} not connected. Posts there will fail until you connect ${them}.`
      }
      button={ends ? 'Reconnect' : fixWord(c)}
      to={`settings/channels?ch=${c.id}`}
    />
  )
}

/** Shown to Full sessions right after FailBar, while backups fail. */
function BackupBar() {
  const { state, tz } = useApp()
  const f = state.backupFailing
  if (!f) return null
  const last = f.lastAt
    ? `The last good one is from ${whenInText(new Date(f.lastAt), tz)}.`
    : 'None has worked yet.'
  return <Bar text={`Backups are failing. ${last}`} button="Open Backups" to="settings/backup" />
}

/** The server cannot save anything, so it publishes nothing. */
function DiskFullBar() {
  if (!useApp().state.diskFull) return null
  return (
    <div className="qpaused" role="status">
      <Icon n="warn" />
      <span className="grow">
        The server’s disk is full. Nothing is published until there is room: free some space on it,
        and what is due goes out by itself.
      </span>
    </div>
  )
}

const MINUTE = 60_000

/**
 * The server's clock is not this device's: a Mac that slept with Docker running, or a Raspberry Pi
 * without a battery. Posts then go out early or late, and nothing else shows it.
 */
function ClockBar() {
  const { data: off = 0 } = useQuery({
    queryKey: orpc.clock.queryKey(),
    queryFn: async () => {
      const asked = Date.now()
      const { now } = await api.clock()
      // It said so somewhere between asking and hearing back.
      return Math.round((now < asked ? now - asked : Math.max(0, now - Date.now())) / MINUTE)
    },
    refetchInterval: 10 * MINUTE,
  })
  const by = Math.abs(off)
  if (by < 2) return null
  return (
    <div className="fail-bar" role="status">
      <Icon n="warn" />
      <span className="grow">
        The server’s clock is {by < 120 ? `${by} minutes` : `${Math.round(by / 60)} hours`}{' '}
        {off < 0 ? 'behind' : 'ahead of'} this device’s. Posts go out by the server’s clock: if it
        is wrong, set it, or restart Docker after the computer slept.
      </span>
    </div>
  )
}

/**
 * Pauses or resumes publishing. On resume, says what happens to the posts that came due: they go
 * out now, or `later`, at the next free posting times.
 */
export const setQueuePaused = (paused: boolean, held?: 'now' | 'later', done?: () => void) =>
  act(api.settings.setQueuePaused({ paused, held }), (r) => {
    done?.()
    if (r.paused) return 'Queue paused'
    if (r.moved)
      return `Queue resumed: ${plural(r.moved, 'post')} that came due ${r.moved === 1 ? 'has a new time' : 'have new times'}`
    return r.due
      ? `Queue resumed: ${plural(r.due, 'post')} that came due ${r.due === 1 ? 'goes' : 'go'} out now`
      : 'Queue resumed'
  })

/** Shown on Calendar and Queue while the queue is paused, so nobody waits for posts that won't go. */
function PausedBar() {
  const { state, canFull } = useApp()
  if (!state.queuePaused) return null
  const { held } = state
  const resume = (label: string, how?: 'now' | 'later') => (
    <button
      type="button"
      className="btn sm"
      // The bar goes away with the button: focus moves to the page title.
      onClick={() =>
        void setQueuePaused(false, how, () => document.getElementById('page-title')?.focus())
      }
    >
      {label}
    </button>
  )
  return (
    <div className={held ? 'qpaused qheld' : 'qpaused'} role="status">
      <Icon n="pause" />
      <span className="grow">
        {canFull
          ? 'The queue is paused. Nothing will be published until you resume it.'
          : 'The queue is paused. Nothing will be published until it is resumed.'}
        {held > 0 && ` ${plural(held, 'post')} came due meanwhile`}
        {held > 0 &&
          (canFull
            ? `: publish ${held === 1 ? 'it' : 'them'} now, or at the next free posting ${held === 1 ? 'time' : 'times'}.`
            : '.')}
      </span>
      {canFull && !held && resume('Resume')}
      {canFull && held > 0 && (
        <>
          {resume(`Resume with ${held === 1 ? 'a new time' : 'new times'}`, 'later')}
          {resume('Resume and publish now', 'now')}
        </>
      )}
    </div>
  )
}

const NO_PUSH = 'push:no-thanks'

/**
 * Once posts are scheduled and no device gets notifications: asks to turn them on here, or a
 * failed post waits unseen until the app is opened. Decided as the page opens, so it never
 * pushes the page down later.
 */
function NotifyBar() {
  const { state, canWrite } = useApp()
  const [ask, setAsk] = React.useState(() => {
    if (state.notified || !canWrite || !(state.counts.scheduled || state.counts.failed))
      return false
    try {
      // Asked before by the browser: this device has its answer.
      if (pushStart() !== 'off' || Notification.permission !== 'default') return false
      return !localStorage.getItem(NO_PUSH)
    } catch {
      return false
    }
  })
  if (!ask) return null
  async function turnOn() {
    try {
      const p = await turnOnPush()
      // Closing the browser's question is no answer: the bar stays.
      if (p !== 'default') setAsk(false)
      if (p === 'granted') toast('Notifications are on')
    } catch (e) {
      toastError(e)
    }
  }
  function no() {
    setAsk(false)
    try {
      localStorage.setItem(NO_PUSH, '1')
    } catch {}
  }
  return (
    <div className="ask-bar" role="status">
      <span className="grow">Get a notification on this device when a post fails?</span>
      <button type="button" className="btn sm" onClick={no}>
        No thanks
      </button>
      <button type="button" className="btn sm primary" onClick={() => void turnOn()}>
        Turn on
      </button>
    </div>
  )
}

/** With no account a post can go to: what to do first. */
function FirstBar() {
  const { state, canFull } = useApp()
  const { go } = useRoute()
  const on = state.channels.filter((c) => c.enabled)
  if (on.some(canPost)) return null
  // Added, and then left before it was connected.
  const [half] = on
  return (
    <div className="ask-bar">
      <span className="grow">
        {half
          ? `${on.length > 1 ? 'Your accounts are' : `${half.name} is`} not set up yet, so posts have nowhere to go.`
          : 'No account is on yet, so posts have nowhere to go.'}
      </span>
      {canFull && (
        <button
          type="button"
          className="btn sm primary"
          onClick={() => go(`settings/channels${half ? `?ch=${half.id}` : ''}`)}
        >
          {half ? 'Set up' : state.channels.length ? 'Turn one on' : 'Add your first account'}
        </button>
      )}
    </div>
  )
}

/** "Show posts for": every channel, a group, one channel, or a label. */
export function ShowFor() {
  const { state, show, setShow } = useApp()
  // With one channel and no label there is nothing to pick.
  if (state.channels.length < 2 && !state.labels.length && show === 'all') return null
  return (
    <label className="showfor">
      <span className="small muted">Show posts for</span>
      <select className="input" value={show} onChange={(e) => setShow(e.target.value)}>
        <option value="all">All channels</option>
        {state.groups.map((g) => (
          <option key={g.id} value={`g:${g.id}`}>
            {g.name}
          </option>
        ))}
        {state.channels.map((c) => (
          <option key={c.id} value={`ch:${c.id}`}>
            {c.name}
          </option>
        ))}
        {state.labels.length > 0 && (
          <optgroup label="Labels">
            {state.labels.map((l) => (
              <option key={l} value={`l:${l}`}>
                {l}
              </option>
            ))}
          </optgroup>
        )}
      </select>
    </label>
  )
}

/** Whether these are too many for a button each: a list to pick from takes their place. */
export const tooMany = (...all: unknown[][]) => all.flat().length > 12

/** One of these groups and channels, or all of them (undefined), picked from a list. */
export function PickOne({
  groups,
  channels,
  value,
  onChange,
  count,
}: {
  groups: State['groups']
  channels: State['channels']
  value: string | undefined
  onChange: (id?: string) => void
  /** How many there are of what is looked for, on these channels. */
  count?: (ids: string[]) => number
}) {
  const option = (id: string, name: string, ids: string[]) => {
    const n = count?.(ids)
    return (
      <option key={id} value={id}>
        {n ? `${name} (${n})` : name}
      </option>
    )
  }
  return (
    <select
      className="input pick-one"
      aria-label="Channels"
      value={value ?? ''}
      onChange={(e) => onChange(e.target.value || undefined)}
    >
      <option value="">All channels</option>
      {groups.map((g) => option(g.id, g.name, g.channels))}
      {channels.map((c) => option(c.id, c.name, [c.id]))}
    </select>
  )
}

/** The channels a "Show posts for" value stands for, or null when it is all or gone. */
export function channelsFor(s: State, show: string): string[] | null {
  const [kind, id] = show.split(/:(.*)/)
  if (kind === 'g') return s.groups.find((g) => g.id === id)?.channels ?? null
  if (kind === 'ch') return s.channels.some((c) => c.id === id) ? [id] : null
  return null
}

/** The label a "Show posts for" value stands for, or null when it is something else or gone. */
export const labelFor = (s: State, show: string) =>
  show.startsWith('l:') && s.labels.includes(show.slice(2)) ? show.slice(2) : null

/** Two groups that these channels are in, when they have none in common: two clients, say. */
export function twoGroups(all: State['groups'], ids: string[]) {
  const grouped = ids
    .map((id) => all.filter((g) => g.channels.includes(id)))
    .filter((gs) => gs.length)
  const other = grouped.find((gs) => !gs.some((g) => grouped[0].includes(g)))
  return other && [grouped[0][0], other[0]]
}

/** Picks the channels of a post among `from`: groups in one click, then a tile each. */
export function PickChannels({
  from,
  sel,
  onChange,
  disabled,
}: {
  from: State['channels']
  sel: string[]
  onChange: (ids: string[]) => void
  disabled?: boolean
}) {
  const { state } = useApp()
  // Two accounts on one platform look alike: those show the account's picture, with the platform's.
  const shared = (platform: string) => from.filter((c) => c.platform === platform).length > 1
  const two = twoGroups(state.groups, sel)
  // On a phone the groups are one line: the one it starts with is not left out of view.
  const row = React.useRef<HTMLDivElement>(null)
  React.useEffect(() => {
    const on = row.current?.querySelector<HTMLElement>('[aria-pressed=true]')
    if (on) row.current!.scrollLeft = on.offsetLeft - row.current!.offsetLeft
  }, [])
  return (
    <>
      {!disabled && state.groups.length > 0 && (
        <div ref={row} className="grp-row" role="group" aria-label="Groups">
          {state.groups.map((g) => {
            const ids = from.filter((c) => canPost(c) && g.channels.includes(c.id)).map((c) => c.id)
            // A group none of whose channels can post is never chosen, even with nothing picked.
            const on =
              ids.length > 0 && ids.length === sel.length && ids.every((id) => sel.includes(id))
            return (
              <button
                key={g.id}
                type="button"
                className={on ? 'grp-btn grp-on' : 'grp-btn'}
                aria-pressed={on}
                title={ids.length ? `Post to ${g.name}` : `No channel in ${g.name} can post yet`}
                disabled={!ids.length}
                onClick={() => onChange(ids)}
              >
                <Icon n="grid" size={14} />
                <span className="one-line">{g.name}</span>
              </button>
            )
          })}
        </div>
      )}
      <div className="chps">
        {from.map((c) => {
          const on = sel.includes(c.id)
          return (
            <button
              key={c.id}
              type="button"
              className={on ? 'chp chp-on' : 'chp'}
              aria-pressed={on}
              aria-label={c.name}
              title={
                !c.enabled
                  ? `${accountName(c)} (turned off)`
                  : c.status === 'ok'
                    ? accountName(c)
                    : `${accountName(c)} (${STATUS_LABEL[c.status]})`
              }
              disabled={disabled}
              onClick={() => onChange(on ? sel.filter((x) => x !== c.id) : [...sel, c.id])}
            >
              {shared(c.platform) ? (
                <span className="chp-acc">
                  {c.picture ? <img src={url(c.picture)} alt="" /> : initial(accountName(c))}
                  <Tile id={c.platform} short={c.short} size="xs" />
                </span>
              ) : (
                <Tile id={c.platform} short={c.short} />
              )}
              <span className="chp-check">
                <Icon n="check" />
              </span>
            </button>
          )
        })}
      </div>
      {!disabled && two && (
        <p className="chps-groups muted small">Goes to different groups: {names(two)}.</p>
      )}
    </>
  )
}

/** The channel tiles of a post: at most `max` tiles, then "+N" for the rest. */
export function Chips({ ids, max = Infinity }: { ids: string[]; max?: number }) {
  const { state } = useApp()
  const shown = ids.slice(0, max)
  return (
    <>
      {shown.map((id) => {
        const c = state.channels.find((x) => x.id === id)
        return c ? <Tile key={id} id={c.platform} short={c.short} size="xs" title={c.name} /> : null
      })}
      {shown.length < ids.length && <span className="ch-more">+{ids.length - shown.length}</span>}
    </>
  )
}

/** Every channel with a box to tick. */
export function TickChannels({
  sel,
  onPick,
  without,
}: {
  sel: string[]
  onPick: (ids: string[]) => void
  /** One that cannot be picked. */
  without?: string
}) {
  const { state } = useApp()
  return (
    <div className="grp-chs">
      {state.channels
        .filter((c) => c.id !== without)
        .map((c) => (
          <label key={c.id} className="grp-ch">
            <input
              type="checkbox"
              aria-label={c.name}
              checked={sel.includes(c.id)}
              onChange={(e) =>
                onPick(e.target.checked ? [...sel, c.id] : sel.filter((x) => x !== c.id))
              }
            />
            <Tile id={c.platform} short={c.short} size="xs" title={c.name} />
            <span className="one-line" title={accountName(c)}>
              {accountName(c)}
            </span>
          </label>
        ))}
    </div>
  )
}

/**
 * What needs a look, above the Calendar and the Queue: what stops every post comes first. `review`
 * opens the failed posts on the Queue itself; there, `failed` is false once they are shown.
 */
export function Bars({ failed = true, review }: { failed?: boolean; review?: () => void }) {
  return (
    <div className="needs-look">
      <DiskFullBar />
      <ClockBar />
      {failed && <FailBar review={review} />}
      <ForYouBar />
      <ReconnectBar />
      <BackupBar />
      <PausedBar />
      <FirstBar />
      <NotifyBar />
    </div>
  )
}

/** Where the public URL leads, as the server sees it. */
export const useLeads = (enabled: boolean) =>
  useQuery({ ...orpc.settings.reach.queryOptions(), enabled }).data
export const inside = (l: { host: string; inside: string | null }) =>
  `${l.host} leads to ${l.inside}, which only your own network can open.`
