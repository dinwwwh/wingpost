import { keepPreviousData, useInfiniteQuery, useQuery } from '@tanstack/react-query'
import * as React from 'react'
import { renderSVG } from 'uqr'

import { Chips, TickChannels, useApp, useRoute } from '../ctx'
import {
  ago,
  api,
  codeCmd,
  initial,
  NEW_POST,
  orpc,
  problemsOnly,
  pushAgain,
  pushStart,
  type Scope,
  SCOPE_HELP,
  SCOPE_LABEL,
  SCOPES,
  setProblemsOnly,
  shortDate,
  signInLink,
  signOut,
  type State,
  subscribe,
  turnOnPush,
  tzLabel,
  when,
} from '../lib'
import {
  act,
  CmdLine,
  ConfirmButton,
  CopyButton,
  Seg,
  Switch,
  toast,
  toastError,
  useOneAtATime,
  useSettled,
} from '../ui'
import { Backup } from './Backup'
import { ChannelsPanel } from './Channels'
import { Feeds } from './Feeds'
import { Mcp } from './Mcp'
import { PublicUrl } from './Setup'

const TABS = [
  ['general', 'General', General],
  ['channels', 'Channels', Channels],
  ['mcp', 'MCP', Mcp],
  ['access', 'Access', Access],
  ['activity', 'Activity', Activity],
  ['backup', 'Backup', Backup],
] as const

export function Settings() {
  const { path, go } = useRoute()
  // An unknown tab, such as one from an old link, opens General.
  const [tab, , Body] = TABS.find(([id]) => id === path.split('/')[1]) ?? TABS[0]
  // On a phone the tabs scroll sideways: the open one is brought into view, only sideways (the
  // page itself stays where it is), and only when another tab opens.
  const nav = React.useRef<HTMLElement>(null)
  React.useEffect(() => {
    const n = nav.current
    const on = n?.querySelector('.snav-on')
    if (!n || !on) return
    const a = on.getBoundingClientRect()
    const b = n.getBoundingClientRect()
    n.scrollLeft += a.left - b.left - (b.width - a.width) / 2
  }, [tab])
  return (
    <div className="set">
      <nav className="set-nav" aria-label="Settings" ref={nav}>
        {TABS.map(([id, l]) => (
          <button
            key={id}
            type="button"
            className={tab === id ? 'snav snav-on' : 'snav'}
            aria-current={tab === id ? 'page' : undefined}
            onClick={() => go(`settings/${id}`)}
          >
            {l}
          </button>
        ))}
      </nav>
      <div className="set-body">
        <Body />
      </div>
    </div>
  )
}

// Chrome's list leaves out UTC, so it is put first.
const ZONES: string[] = (() => {
  try {
    return ['UTC', ...Intl.supportedValuesOf('timeZone').filter((z) => z !== 'UTC')]
  } catch {
    return ['UTC']
  }
})()
const ZONE_OPTIONS = ZONES.map((z) => (
  <option key={z} value={z}>
    {tzLabel(z)}
  </option>
))

function General() {
  const { state, canDraft, canFull } = useApp()
  // Only what was changed here is saved: a field changed meanwhile in another tab or on another
  // device is not put back. The rest shows as saved now, a name trimmed or the default for an empty one.
  const [edits, setEdits] = React.useState<Partial<typeof state.general>>({})
  const g = { ...state.general, ...edits }
  const setG = (next: typeof g) =>
    setEdits(
      Object.fromEntries(
        Object.entries(next).filter(([k, v]) => v !== state.general[k as keyof typeof g]),
      ),
    )
  // Kept until the saved values are on screen, so the old ones never show in between.
  const save = async () => {
    if (await act(api.settings.saveGeneral(edits), 'Settings saved'))
      // What was typed while it was on its way stays, to save next.
      setEdits((now) => (now === edits ? {} : now))
  }
  return (
    <>
      <section className="card">
        <div className="card-h">
          <h3>Workspace</h3>
        </div>
        <div className="card-b">
          <div className="fields">
            <label className="field">
              <span className="flabel">Workspace name</span>
              <input
                className="input"
                value={g.workspaceName}
                maxLength={80}
                disabled={!canFull}
                form="general"
                onChange={(e) => setG({ ...g, workspaceName: e.target.value })}
              />
            </label>
            <PublicUrl />
            <label className="field">
              <span className="flabel">Time zone</span>
              <select
                className="input"
                value={g.timezone}
                disabled={!canFull}
                onChange={(e) => setG({ ...g, timezone: e.target.value })}
              >
                {!ZONES.includes(g.timezone) && (
                  <option value={g.timezone}>{tzLabel(g.timezone)}</option>
                )}
                {ZONE_OPTIONS}
              </select>
              <span className="muted small">
                Posts already scheduled still go out at the same moment, so their times may show
                differently.
              </span>
            </label>
            <label className="field">
              <span className="flabel">Default posting time</span>
              <input
                className="input"
                type="time"
                value={g.defaultTime}
                disabled={!canFull}
                form="general"
                onChange={(e) => setG({ ...g, defaultTime: e.target.value })}
              />
            </label>
          </div>
        </div>
        {canFull && (
          // The fields sit around the Public URL's own form, so they join this one by id: Enter saves.
          <form
            id="general"
            className="card-f"
            onSubmit={(e) => {
              e.preventDefault()
              void save()
            }}
          >
            <button type="submit" className="btn primary sm">
              Save changes
            </button>
          </form>
        )}
      </section>
      <Notifications />
      {canFull && <ProblemHook />}
      {canDraft && <AnyPage />}
      {canFull && <Feeds />}
    </>
  )
}

// Runs on the page it is clicked on: the words selected there, else its title, and its address.
const BOOKMARK = `javascript:void open('${NEW_POST}'+encodeURIComponent((String(getSelection()).trim()||document.title)+'\\n\\n'+location.href))`

/** React leaves out addresses that are scripts, so this is set by hand. A click here only says how. */
function asBookmark(a: HTMLAnchorElement | null) {
  if (!a) return
  a.href = BOOKMARK
  a.addEventListener('click', (e) => {
    e.preventDefault()
    toast('Drag it to your bookmarks bar')
  })
}

/** Ways to start a post from a page being read: a bookmark, or the share sheet on an iPhone. */
function AnyPage() {
  const [touch] = React.useState(() => matchMedia('(pointer: coarse)').matches)
  return (
    <section className="card">
      <div className="card-h">
        <h3>Post from any page</h3>
        <p>
          {touch
            ? 'On iPhone and iPad, a shortcut can open New post from the Share button. In Shortcuts, make one that is shown in the share sheet and takes URLs. Give it the action Open URLs, with this address and Shortcut Input right after it.'
            : 'Drag this button to your bookmarks bar. Click it on a page you are reading: New post opens with the words you selected there, or its title, and its link.'}
        </p>
      </div>
      <div className={touch ? 'card-b' : 'card-f'}>
        {touch ? (
          <div className="cb-row">
            <code>{NEW_POST}</code>
            <CopyButton text={NEW_POST} />
          </div>
        ) : (
          <a href={NEW_POST} ref={asBookmark} className="btn sm">
            Post with Wingpost
          </a>
        )}
      </div>
    </section>
  )
}

/** Problems also go to ntfy, Discord or Slack: for a server without https, or a team's chat. */
function ProblemHook() {
  const { tz } = useApp()
  const q = useQuery(orpc.push.hook.queryOptions())
  const [url, setUrl] = React.useState('')
  const [edit, setEdit] = React.useState(false)
  const [saving, one] = useOneAtATime()
  if (!q.data) return null
  const { updatedAt, error } = q.data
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
        {updatedAt && !edit ? (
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
function Notifications() {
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

function Channels() {
  const { state } = useApp()
  const list = useQuery(orpc.channels.list.queryOptions())
  const on = state.channels.filter((c) => c.enabled)
  return (
    <>
      <div className="set-intro">
        <h3>Channels</h3>
        <p className="muted small">
          {on.filter((c) => c.status === 'ok').length} of {on.length} on and connected. Keys stay in
          your data folder. Once saved, they can be replaced but never shown again.
        </p>
      </div>
      <ChannelsPanel />
      {/* With the accounts above it, not before: they would push it away. */}
      {list.data && <Groups />}
    </>
  )
}

type Group = State['groups'][number]

/** Named sets of channels: the composer picks one in a click, Calendar and Queue show one. */
function Groups() {
  const { state, canFull } = useApp()
  // The group being edited, or "new" for one not saved yet.
  const [open, setOpen] = React.useState<string | null>(null)
  const rows: Group[] =
    open === 'new' ? [...state.groups, { id: 'new', name: '', channels: [] }] : state.groups
  return (
    <section className="card grp-card">
      <div className="card-h">
        <div className="row">
          <h3 className="grow">Groups</h3>
          {canFull && (
            <button type="button" className="btn sm" onClick={() => setOpen('new')}>
              New group
            </button>
          )}
        </div>
        <p>
          Pick several channels at once in the composer, and show only their posts in Calendar and
          Queue.
        </p>
      </div>
      <div className="card-b">
        <div className="dtable">
          {rows.map((g) => (
            <GroupRow
              key={`${g.id}:${open === g.id}`}
              g={g}
              open={open === g.id}
              onToggle={() => setOpen(open === g.id ? null : g.id)}
              onClose={() => setOpen(null)}
            />
          ))}
        </div>
        {!rows.length && <p className="muted small">No groups yet.</p>}
      </div>
    </section>
  )
}

function GroupRow({
  g,
  open,
  onToggle,
  onClose,
}: {
  g: Group
  open: boolean
  onToggle: () => void
  onClose: () => void
}) {
  const { state, canFull } = useApp()
  const fresh = g.id === 'new'
  // The group as the form opened, so only what was changed here is sent.
  const [opened] = React.useState(g)
  const [name, setName] = React.useState(g.name)
  const [picked, setSel] = React.useState(g.channels)
  // A channel removed meanwhile drops out, so saving still works.
  const sel = picked.filter((id) => state.channels.some((c) => c.id === id))
  const [saving, one] = useOneAtATime()
  async function done(e: React.FormEvent) {
    e.preventDefault()
    // Only what was changed here, so a change made elsewhere meanwhile stays.
    const had = opened.channels.filter((id) => state.channels.some((c) => c.id === id))
    const input = fresh
      ? { name, channels: sel }
      : {
          id: g.id,
          name: name !== opened.name ? name : undefined,
          channels: sel.join() !== had.join() ? sel : undefined,
        }
    await one(async () => {
      if (await act(api.groups.save(input), `Saved ${name.trim()}`)) onClose()
    })
  }
  async function del() {
    if (
      await act(
        api.groups.remove({ id: g.id }),
        'Group deleted. Channels and posts are not changed.',
      )
    )
      onClose()
  }
  return (
    <div className="drow">
      <strong className="grow">{fresh ? 'New group' : g.name}</strong>
      <span className="grp-tiles">
        <Chips ids={g.channels} />
      </span>
      {canFull && !fresh && (
        <button type="button" className="ghost" aria-expanded={open} onClick={onToggle}>
          Edit
        </button>
      )}
      {open && (
        <form className="grp-edit" onSubmit={done}>
          <label className="field">
            <span className="flabel">Name</span>
            <input
              className="input"
              value={name}
              maxLength={40}
              onChange={(e) => setName(e.target.value)}
              autoFocus
            />
          </label>
          <div className="field">
            <span className="flabel">Channels</span>
            <TickChannels sel={sel} onPick={setSel} />
          </div>
          <div className="row">
            {fresh ? (
              <button type="button" className="lnk danger" onClick={onClose}>
                Cancel
              </button>
            ) : (
              <ConfirmButton className="lnk danger" onConfirm={() => void del()}>
                Delete group
              </ConfirmButton>
            )}
            <span className="grow"></span>
            <button type="submit" className="btn primary sm" disabled={saving}>
              Done
            </button>
          </div>
        </form>
      )}
    </div>
  )
}

/** " and ended the 2 MCP tokens they made", when signing out ended any. */
const ended = (n: number, who: 'it' | 'they') =>
  n ? ` and ended the ${n} MCP token${n === 1 ? '' : 's'} ${who} made` : ''

/** Makes a sign-in code for another device, to type there or to scan with its camera. */
function NewCode({
  scope,
  sessions,
  onCode,
}: {
  scope: Scope
  sessions: { createdAt: Date; name: string }[]
  onCode: (until: number) => void
}) {
  const { state } = useApp()
  const [made, setMade] = React.useState<{ code: string; scope: Scope; createdAt: Date }>()
  const [busy, setBusy] = React.useState(false)
  async function make() {
    setBusy(true)
    try {
      const r = await api.access.newCode({ scope })
      setMade({ ...r, scope })
      onCode(+r.expiresAt)
    } catch (e) {
      toastError(e)
    }
    setBusy(false)
  }
  const joined = made && sessions.find((s) => s.createdAt >= made.createdAt)
  const base = new URL(state.baseUrl)
  const link = made && signInLink(state.baseUrl, made.code)
  // This computer's own address opens nothing on another device.
  const near = /^(localhost|127\.|\[::1\])/.test(base.hostname)
  return (
    <>
      {made && !joined && (
        <div className="new-code">
          {!near && (
            <div
              className="qr"
              role="img"
              aria-label="QR code that opens the sign-in page with this code"
              dangerouslySetInnerHTML={{ __html: renderSVG(link!, { border: 2 }) }}
            />
          )}
          <div role="status">
            <div className="mono new-code-n">
              {made.code.slice(0, 3)} {made.code.slice(3)}
            </div>
            <p className="muted small">
              {near ? (
                'Open this server on the device and enter the code.'
              ) : (
                <>
                  Scan this with the device’s camera, or open{' '}
                  <span className="mono">{state.baseUrl}</span> there and enter the code.
                </>
              )}{' '}
              It gives {SCOPE_LABEL[made.scope]} access and works once, for 10 minutes.
            </p>
          </div>
        </div>
      )}
      {joined && (
        <p role="status" className="small">
          <strong>{joined.name}</strong> signed in.
        </p>
      )}
      <div>
        <button type="button" className="btn" disabled={busy} onClick={() => void make()}>
          {made ? 'Make another code' : 'Make a code'}
        </button>
      </div>
    </>
  )
}

function Access() {
  const { canFull, scope: myScope, tz } = useApp()
  // While a code waits to be used, its device shows as soon as it signs in.
  const [until, setUntil] = React.useState(0)
  const q = useQuery({
    ...orpc.access.sessions.queryOptions(),
    refetchInterval: () => Date.now() < until && 3000,
  })
  const [scope, setScope] = React.useState<Scope>('draft')
  const cmd = `${codeCmd} --scope ${scope} --name "Phone"`
  // A revoked row goes away with the button pressed: focus moves to the list's heading first.
  const heading = React.useRef<HTMLHeadingElement>(null)
  return (
    <>
      <section className="card">
        {!canFull && (
          <div className="card-b">
            <div className="scope-note">
              This session has {SCOPE_LABEL[myScope]} access. Only a Full session can revoke other
              sessions.
            </div>
          </div>
        )}
        <div className="card-h">
          <h3>Sign in on another device</h3>
          <p>
            {canFull
              ? 'Choose the access, make a code, enter it on the device.'
              : 'Choose the access, run the command on your server, enter the code on the device.'}
          </p>
        </div>
        <div className="card-b dev-form">
          <Seg
            label="Access for the new session"
            value={scope}
            onChange={setScope}
            options={SCOPES.map((s) => [s, SCOPE_LABEL[s]])}
          />
          <p className="muted small">{SCOPE_HELP[scope]}</p>
          {canFull ? (
            <NewCode scope={scope} sessions={q.data ?? []} onCode={setUntil} />
          ) : (
            <CmdLine cmd={cmd} />
          )}
        </div>
      </section>
      <section className="card">
        <div className="card-h">
          <h3 ref={heading} tabIndex={-1}>
            Sessions
          </h3>
          <p>Every device signed in to this server, and what each one can do.</p>
        </div>
        <div className="card-b">
          <div className="sess-list">
            {(q.data ?? []).map((x) => (
              <div key={x.id} className="sess-row">
                <span className="av">{initial(x.name)}</span>
                <div className="grow">
                  <div className="th-author">{x.name}</div>
                  <div className="muted small">
                    Signed in {shortDate(x.createdAt, tz)} · last used{' '}
                    {ago(x.lastSeenAt).toLowerCase()}
                  </div>
                </div>
                <span className={x.scope === 'full' ? 'sess-scope sess-scope-full' : 'sess-scope'}>
                  {SCOPE_LABEL[x.scope]}
                </span>
                {x.current ? (
                  <span className="ps ps-published">This browser</span>
                ) : (
                  canFull && (
                    <ConfirmButton
                      className="btn sm"
                      again="Click again to sign it out and end its MCP tokens"
                      label={`Revoke ${x.name}`}
                      onConfirm={() =>
                        void act(api.access.revoke({ id: x.id }), (r) => {
                          heading.current?.focus()
                          return `Signed out ${x.name}${ended(r.tokens, 'it')}`
                        })
                      }
                    >
                      Revoke
                    </ConfirmButton>
                  )
                )}
              </div>
            ))}
          </div>
        </div>
        {/* Not before the list, which would push them away from under a click. */}
        {!q.isPending && (
          <div className="card-f">
            {canFull && (
              <ConfirmButton
                className="btn sm"
                again="Click again to sign them out and end their MCP tokens"
                onConfirm={() =>
                  void act(api.access.revokeOthers(), (r) =>
                    r.sessions || r.tokens
                      ? `Signed out every other device${ended(r.tokens, 'they')}`
                      : 'No other device was signed in.',
                  )
                }
              >
                Sign out other devices
              </ConfirmButton>
            )}
            <button
              type="button"
              className="btn sm"
              onClick={() => void signOut().catch(toastError)}
            >
              Sign out here
            </button>
          </div>
        )}
      </section>
    </>
  )
}

const ACTIONS: [string, string][] = [
  ['', 'Everything'],
  ['post.*', 'Posts'],
  ['inbox.*', 'Replies'],
  ['channel.*', 'Channels'],
  ['group.*', 'Groups'],
  ['session.*', 'Sign-ins'],
  ['token.*', 'MCP tokens'],
  ['mcp.*', 'MCP settings'],
  ['settings.*', 'Settings'],
  ['backup.*', 'Backups'],
  ['media.*', 'Media'],
  ['queue.*', 'Queue'],
  ['data.*', 'Exports'],
]

const PAGE = 50

/** The audit log: who did what, kept for 90 days. */
function Activity() {
  const { tz } = useApp()
  const heading = React.useRef<HTMLHeadingElement>(null)
  const [action, setAction] = React.useState('')
  const [qs, setQs] = React.useState('')
  const search = useSettled(qs)
  // The last results stay while a new search loads, so the list does not blank on each word.
  const q = useInfiniteQuery({
    ...orpc.audit.list.infiniteOptions({
      input: (before: number | undefined) => ({
        action: action || undefined,
        q: search || undefined,
        limit: PAGE,
        before,
      }),
      initialPageParam: undefined,
      getNextPageParam: (page) => (page.length === PAGE ? page.at(-1)!.id : undefined),
    }),
    placeholderData: keepPreviousData,
  })
  const rows = q.data?.pages.flat() ?? []
  return (
    <>
      <div className="set-intro">
        <h3 ref={heading} tabIndex={-1}>
          Activity
        </h3>
        <p className="muted small">
          Who did what, and when. Kept for 90 days. Secret values are never logged.
        </p>
      </div>
      <div className="row log-filters">
        <select
          className="input"
          value={action}
          onChange={(e) => setAction(e.target.value)}
          aria-label="Kind of activity"
        >
          {ACTIONS.map(([v, l]) => (
            <option key={v} value={v}>
              {l}
            </option>
          ))}
        </select>
        <input
          className="input grow"
          value={qs}
          onChange={(e) => setQs(e.target.value)}
          maxLength={100}
          placeholder="Search by name or words, like “Laptop” or “Bluesky”"
          aria-label="Search activity"
        />
      </div>
      <section className="card">
        <div className="card-b">
          <div className="dtable">
            {rows.map((e) => (
              <div key={e.id} className="drow">
                <span className="small log-when">{when(e.at, tz)}</span>
                <span className="small grow log-what">
                  <strong>{e.actor}</strong> · {e.summary}
                </span>
              </div>
            ))}
            {q.data && !rows.length && (
              <div className="empty">{action || search ? 'Nothing matches.' : 'Nothing yet.'}</div>
            )}
          </div>
        </div>
        {q.hasNextPage && (
          <div className="card-f">
            <button
              type="button"
              className="btn sm"
              disabled={q.isFetchingNextPage}
              // The last page takes the button away: focus moves to the log's heading.
              onClick={() =>
                void q.fetchNextPage().then((r) => !r.hasNextPage && heading.current?.focus())
              }
            >
              Show older
            </button>
          </div>
        )}
      </section>
    </>
  )
}
