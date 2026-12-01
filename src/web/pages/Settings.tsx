import { keepPreviousData, useInfiniteQuery, useQuery } from '@tanstack/react-query'
import * as React from 'react'

import { BRAND } from '../../brand'
import type { Schedule } from '../../core/backup'
import { Chips, useApp, useRoute } from '../ctx'
import {
  accountName,
  ago,
  allows,
  api,
  bytes,
  codeCmd,
  errMsg,
  initial,
  orpc,
  type Scope,
  SCOPE_CLS,
  SCOPE_HELP,
  SCOPE_LABEL,
  SCOPES,
  shortDate,
  signOut,
  type State,
  tzLabel,
  url,
  when,
} from '../lib'
import {
  act,
  CmdLine,
  ConfirmButton,
  CopyButton,
  Icon,
  Seg,
  Switch,
  Tile,
  toast,
  toastError,
} from '../ui'
import { ChannelsPanel } from './Channels'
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
  return (
    <div className="set">
      <nav className="set-nav" aria-label="Settings">
        {TABS.map(([id, l]) => (
          <button
            key={id}
            type="button"
            className={tab === id ? 'snav snav-on' : 'snav'}
            aria-current={tab === id ? 'page' : undefined}
            // On a phone the tabs scroll sideways: keep the open one in view.
            ref={
              tab === id
                ? (el) => el?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
                : undefined
            }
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

const ZONES: string[] = (() => {
  try {
    return Intl.supportedValuesOf('timeZone')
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
  const { state, canFull } = useApp()
  const [g, setG] = React.useState(state.general)
  const save = () => act(api.settings.saveGeneral(g), 'Settings saved')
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
            </label>
            <label className="field">
              <span className="flabel">Default posting time</span>
              <input
                className="input"
                type="time"
                value={g.defaultTime}
                disabled={!canFull}
                onChange={(e) => setG({ ...g, defaultTime: e.target.value })}
              />
            </label>
          </div>
        </div>
        {canFull && (
          <div className="card-f">
            <button type="button" className="btn primary sm" onClick={save}>
              Save changes
            </button>
          </div>
        )}
      </section>
      <Notifications />
    </>
  )
}

type PushStatus = 'unsupported' | 'needs-install' | 'off' | 'on' | 'denied'

/** What the browser allows, known before asking it about a subscription. */
function pushStart(): PushStatus {
  if (!('serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window)) {
    const standalone =
      matchMedia('(display-mode: standalone)').matches || (navigator as any).standalone
    return /iPhone|iPad/.test(navigator.userAgent) && !standalone ? 'needs-install' : 'unsupported'
  }
  return Notification.permission === 'denied' ? 'denied' : 'off'
}

/** Web Push opt-in: works in Safari 16.4+ once the app is added to the Home Screen, and in other browsers. */
function Notifications() {
  const [status, setStatus] = React.useState(pushStart)
  React.useEffect(() => {
    if (status !== 'off') return
    ;(async () => {
      const reg = await navigator.serviceWorker.getRegistration()
      if (await reg?.pushManager.getSubscription()) setStatus('on')
    })().catch(() => {})
  }, [])
  async function turnOn() {
    try {
      if ((await Notification.requestPermission()) !== 'granted') return setStatus('denied')
      const reg = await navigator.serviceWorker.ready
      const { key } = await api.push.publicKey()
      const raw = Uint8Array.from(atob(key.replace(/-/g, '+').replace(/_/g, '/')), (c) =>
        c.charCodeAt(0),
      )
      const sub = await reg.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: raw,
      })
      const j = sub.toJSON() as any
      await api.push.subscribe({ endpoint: j.endpoint, keys: j.keys })
      setStatus('on')
      toast('Notifications are on')
    } catch (e) {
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
              'unsupported': 'This browser cannot show notifications from Wingpost.',
              'needs-install':
                'On iPhone and iPad, add Wingpost to your Home Screen first (Share › Add to Home Screen), then open it from there to turn on notifications.',
              'off':
                'Get a notification when someone replies or a post fails to publish. The app icon shows how many replies are unread.',
              'on': 'This device gets a notification for new replies and failed posts.',
              'denied':
                'Notifications are blocked for this site. Allow them in your browser settings to turn them on.',
            }[status]
          }
        </p>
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
      <Groups />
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
  const [name, setName] = React.useState(g.name)
  const [sel, setSel] = React.useState(g.channels)
  async function done(e: React.FormEvent) {
    e.preventDefault()
    const input = { id: fresh ? undefined : g.id, name, channels: sel }
    if (await act(api.groups.save(input), `Saved ${name.trim()}`)) onClose()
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
            <div className="grp-chs">
              {state.channels.map((c) => (
                <label key={c.id} className="grp-ch">
                  <input
                    type="checkbox"
                    aria-label={c.name}
                    checked={sel.includes(c.id)}
                    onChange={(e) =>
                      setSel(e.target.checked ? [...sel, c.id] : sel.filter((x) => x !== c.id))
                    }
                  />
                  <Tile id={c.platform} short={c.short} size="xs" />
                  <span className="one-line" title={accountName(c)}>
                    {accountName(c)}
                  </span>
                </label>
              ))}
            </div>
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
            <button type="submit" className="btn primary sm">
              Done
            </button>
          </div>
        </form>
      )}
    </div>
  )
}

function Mcp() {
  const { canFull, canDraft, scope: my, tz } = useApp()
  const st = useQuery(orpc.mcp.state.queryOptions())
  const toks = useQuery(orpc.tokens.list.queryOptions())
  const [name, setName] = React.useState('')
  const [scope, setScope] = React.useState<Scope>('draft')
  const [fresh, setFresh] = React.useState<{ name: string; token: string } | null>(null)
  const [client, setClient] = React.useState('claude-code')
  const s = st.data
  if (!s) return null
  const tok = fresh?.token ?? '<your-token>'
  const CLIENTS = [
    {
      id: 'claude-code',
      label: 'Claude Code',
      where: 'Run in your terminal',
      code: `claude mcp add --transport http ${BRAND.bin} ${s.url} \\\n  --header "Authorization: Bearer ${tok}"`,
    },
    {
      id: 'claude-desktop',
      label: 'Claude Desktop',
      where: 'claude_desktop_config.json',
      code: JSON.stringify(
        {
          mcpServers: {
            [BRAND.bin]: {
              command: 'npx',
              args: ['-y', 'mcp-remote', s.url, '--header', `Authorization: Bearer ${tok}`],
            },
          },
        },
        null,
        2,
      ),
    },
    {
      id: 'cursor',
      label: 'Cursor',
      where: '~/.cursor/mcp.json',
      code: JSON.stringify(
        {
          mcpServers: { [BRAND.bin]: { url: s.url, headers: { Authorization: `Bearer ${tok}` } } },
        },
        null,
        2,
      ),
    },
    {
      id: 'other',
      label: 'Other',
      where: 'Any client that supports remote MCP servers',
      code: `URL        ${s.url}\nTransport  Streamable HTTP\nHeader     Authorization: Bearer ${tok}`,
    },
  ]
  const cl = CLIENTS.find((c) => c.id === client)!
  async function create(e: React.FormEvent) {
    e.preventDefault()
    if (!name.trim()) return toastError('Give the token a name, like the app it is for.')
    await act(api.tokens.create({ name: name.trim(), scope }), (r) => {
      setFresh({ name: r.row.name, token: r.token })
      setName('')
    })
  }
  return (
    <div className="mcp">
      {!canFull && (
        <div className="scope-note">
          <Icon n="lock" />
          {canDraft
            ? `${SCOPE_LABEL[my]} session: you can manage tokens up to ${SCOPE_LABEL[my]}. Locked items need more access.`
            : 'Read session: you can look but not change anything.'}
        </div>
      )}
      <section className="card">
        <div className="card-h mcp-h">
          <div className="grow">
            <div className="row">
              <h3>MCP server</h3>
              <span className={s.enabled ? 'st st-ok' : 'st st-off'}>
                {s.enabled ? 'Running' : 'Off'}
              </span>
            </div>
            <p>Let AI assistants use Wingpost. Each one gets only what its token allows.</p>
          </div>
          <Switch
            on={s.enabled}
            onChange={(v) =>
              act(
                api.mcp.setEnabled({ enabled: v }),
                v ? 'MCP server turned on' : 'MCP server turned off',
              )
            }
            label="Turn on the MCP server"
            disabled={!canFull}
          />
        </div>
        <div className="card-b">
          {!s.enabled && (
            <div className="nochs">
              The MCP server is off. Clients cannot connect until you turn it on.
            </div>
          )}
          <div className="field">
            <span className="flabel">Server URL</span>
            <div className="cb-row">
              <code>{s.url}</code>
              <CopyButton text={s.url} />
            </div>
            <span className="fhelp">
              Streamable HTTP. Clients send a token in the Authorization header.
            </span>
          </div>
        </div>
      </section>
      <section className="card">
        <div className="card-h">
          <h3>Access tokens</h3>
          <p>Make one token per app, so you can revoke them one at a time.</p>
        </div>
        <div className="card-b">
          {canDraft && (
            <>
              <form className="tokform" onSubmit={create}>
                <label className="field grow">
                  <span className="flabel">Token name</span>
                  <input
                    className="input"
                    value={name}
                    onChange={(e) => setName(e.target.value)}
                    placeholder="For example: Claude Desktop"
                  />
                </label>
                <label className="field tok-scope">
                  <span className="flabel">Access</span>
                  <select
                    className="input"
                    value={scope}
                    onChange={(e) => setScope(e.target.value as Scope)}
                  >
                    {SCOPES.map((x) => (
                      <option key={x} value={x} disabled={!allows(my, x)}>
                        {SCOPE_LABEL[x]}
                        {allows(my, x) ? '' : ' (locked)'}
                      </option>
                    ))}
                  </select>
                </label>
                <button className="btn primary" type="submit">
                  <Icon n="plus" /> Create token
                </button>
              </form>
              <p className="muted small">{SCOPE_HELP[scope]}</p>
            </>
          )}
          {fresh && (
            <div className="newtok">
              <div className="small">
                <strong>Copy the token for {fresh.name} now.</strong> You will not see it again.
              </div>
              <div className="cb-row">
                <code>{fresh.token}</code>
                <CopyButton text={fresh.token} />
              </div>
              <div>
                <button type="button" className="btn sm" onClick={() => setFresh(null)}>
                  Done
                </button>
              </div>
            </div>
          )}
          <div className="toks">
            <div className="tok tok-head">
              <span>Name</span>
              <span>Access</span>
              <span>Created</span>
              <span>Last used</span>
              <span></span>
            </div>
            {(toks.data ?? []).map((k) => (
              <div key={k.id} className="tok">
                <span className="tok-name">
                  <Icon n="key" /> {k.name}
                </span>
                <span>
                  <span className={SCOPE_CLS[k.scope]}>{SCOPE_LABEL[k.scope]}</span>
                </span>
                <span className="muted">{shortDate(k.createdAt, tz)}</span>
                <span className="muted">{ago(k.lastUsedAt)}</span>
                {canDraft && allows(my, k.scope) ? (
                  <ConfirmButton
                    className="ghost danger"
                    again="Click again to revoke"
                    onConfirm={() => void act(api.tokens.revoke({ id: k.id }), `Revoked ${k.name}`)}
                  >
                    Revoke
                  </ConfirmButton>
                ) : (
                  <span
                    className="muted small"
                    title={canDraft ? `Needs a ${SCOPE_LABEL[k.scope]} session` : undefined}
                  >
                    {canDraft ? 'Locked' : 'View only'}
                  </span>
                )}
              </div>
            ))}
            {toks.data?.length === 0 && <div className="empty">No tokens yet.</div>}
          </div>
        </div>
      </section>
      <section className="card">
        <div className="card-h">
          <h3>Connect a client</h3>
          <p>Pick your app and paste this. A new token fills in here.</p>
        </div>
        <div className="card-b">
          <div>
            <Seg
              value={client}
              onChange={setClient}
              options={CLIENTS.map((c) => [c.id, c.label])}
            />
          </div>
          <div className="snip">
            <div className="snip-top">
              <span className="mono small">{cl.where}</span>
              <CopyButton text={cl.code} className="tcopy" />
            </div>
            <pre className="snip-code">{cl.code}</pre>
          </div>
        </div>
      </section>
      <section className="card">
        <div className="card-h">
          <h3>Tools</h3>
          <p>Turn off any tool you don't want assistants to use.</p>
        </div>
        <div className="card-b">
          <div className="tools">
            {s.tools.map((t) => (
              <div key={t.id} className="tool">
                <code className="tool-name">{t.id}</code>
                <span className="grow muted small">{t.desc}</span>
                <span className={SCOPE_CLS[t.scope]}>
                  Needs {SCOPE_LABEL[t.scope].toLowerCase()}
                </span>
                <Switch
                  on={t.on}
                  onChange={(v) => act(api.mcp.setTool({ id: t.id, on: v }))}
                  label={`Allow ${t.id}`}
                  disabled={!canDraft || !allows(my, t.scope)}
                />
              </div>
            ))}
          </div>
          {!canFull && <p className="muted small">Locked tools need more access.</p>}
        </div>
      </section>
      <section className="card">
        <div className="card-h">
          <h3>Recent activity</h3>
          <p>Each call an assistant makes. Changes also show in Activity.</p>
        </div>
        <div className="card-b">
          <div className="acts">
            {s.activity.map((a, i) => (
              <div key={i} className="act">
                <span className={a.ok ? 'adot adot-ok' : 'adot adot-bad'}></span>
                <code className="tool-name">{a.tool}</code>
                <span className="grow small">{a.note}</span>
                <span className="muted small">{a.tokenName}</span>
                <span className="muted small">{ago(a.at)}</span>
              </div>
            ))}
            {!s.activity.length && <div className="empty">No calls yet.</div>}
          </div>
        </div>
      </section>
    </div>
  )
}

function Access() {
  const { canFull, scope: myScope, tz } = useApp()
  const q = useQuery(orpc.access.sessions.queryOptions())
  const [scope, setScope] = React.useState<Scope>('draft')
  const cmd = `${codeCmd} --scope ${scope} --name "Phone"`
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
          <p>Choose the access, run the command on your server, enter the code on the device.</p>
        </div>
        <div className="card-b dev-form">
          <Seg
            label="Access for the new session"
            value={scope}
            onChange={setScope}
            options={SCOPES.map((s) => [s, SCOPE_LABEL[s]])}
          />
          <p className="muted small">{SCOPE_HELP[scope]}</p>
          <CmdLine cmd={cmd} />
        </div>
      </section>
      <section className="card">
        <div className="card-h">
          <h3>Sessions</h3>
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
                      again="Click again to sign it out"
                      onConfirm={() =>
                        void act(api.access.revoke({ id: x.id }), `Signed out ${x.name}`)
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
        <div className="card-f">
          {canFull && (
            <ConfirmButton
              className="btn sm"
              again="Click again to sign them out"
              onConfirm={() => void act(api.access.revokeOthers(), 'Signed out every other device')}
            >
              Sign out other devices
            </ConfirmButton>
          )}
          <button type="button" className="btn sm" onClick={signOut}>
            Sign out here
          </button>
        </div>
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
  const [action, setAction] = React.useState('')
  const [qs, setQs] = React.useState('')
  // Search once typing pauses, not on every key.
  const [search, setSearch] = React.useState('')
  React.useEffect(() => {
    const t = setTimeout(() => setSearch(qs), 300)
    return () => clearTimeout(t)
  }, [qs])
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
        <h3>Activity</h3>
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
            {q.data && !rows.length && <div className="empty">Nothing yet.</div>}
          </div>
        </div>
        {q.hasNextPage && (
          <div className="card-f">
            <button
              type="button"
              className="btn sm"
              disabled={q.isFetchingNextPage}
              onClick={() => void q.fetchNextPage()}
            >
              Show older
            </button>
          </div>
        )}
      </section>
    </>
  )
}

const EVERY = [
  [6, 'Every 6 hours'],
  [12, 'Every 12 hours'],
  [24, 'Every day'],
  [168, 'Every week'],
  [0, 'Only when I click Back up now'],
] as const satisfies readonly (readonly [Schedule['every'], string])[]
const KEEP = [7, 14, 30]

type BackupState = Awaited<ReturnType<typeof api.backup.state>>

function Backup() {
  const { canFull, state, tz } = useApp()
  // Lists the whole bucket, so it is not refetched on every focus; a change still refreshes it.
  const q = useQuery({
    ...orpc.backup.state.queryOptions(),
    staleTime: 5 * 60_000,
    refetchOnWindowFocus: false,
  })
  const [open, setOpen] = React.useState('')
  const [restoring, setRestoring] = React.useState<'' | 'wait' | 'slow'>('')
  const [backingUp, setBackingUp] = React.useState(false)
  React.useEffect(() => {
    if (!restoring) return
    // The server restarts with the backup in place: reload once it answers again.
    let down = false
    const start = Date.now()
    const check = async () => {
      const ok = await fetch(url('healthz'), { cache: 'no-store' }).then(
        (r) => r.ok,
        () => false,
      )
      if (!ok) down = true
      // Back up after going down (or a quick restart that was never seen down).
      else if (down || Date.now() - start > 15_000) location.reload()
      if (Date.now() - start > 30_000) setRestoring('slow')
    }
    const t = setInterval(() => void check(), 1000)
    return () => clearInterval(t)
  }, [restoring])
  const b = q.data
  // It lists the bucket first, which can take a few seconds.
  if (!b) return <div className="empty">Loading backups…</div>
  const sched = (patch: Partial<BackupState['schedule']>) =>
    act(api.backup.saveSchedule({ ...b.schedule, ...patch }), 'Saved')
  const lastAt = b.last?.at
  const next = b.nextAt
  const nextText = !next
    ? 'Automatic backups are off.'
    : next > new Date()
      ? `Next ${when(next, tz)}.`
      : 'Next within the hour.'
  const lastText = !b.storage
    ? 'Set up storage above to back up automatically.'
    : !lastAt
      ? 'No backups yet.'
      : `${b.error ? 'Last good backup' : 'Last backup'}: ${when(lastAt, tz)}. ${nextText}`
  // Restore needs the server stopped, so it runs in a one-off container on the same volume.
  const image = `${BRAND.image}:${state.version}`
  const restoreCmd = (name: string) =>
    `docker stop ${BRAND.bin} && docker run --rm -it -v ${BRAND.bin}:/data ${image} restore ${name} && docker start ${BRAND.bin}`
  return (
    <>
      <Storage b={b} />
      <section className="card">
        <div className="card-h">
          <h3>Backups</h3>
          <p>{lastText}</p>
        </div>
        <div className="card-b">
          {restoring && (
            <p className="tnote bk-status" role="status">
              {restoring === 'wait'
                ? `Restoring… ${BRAND.name} is restarting. This page reloads when it is back.`
                : `Still restarting. If ${BRAND.name} runs without a restart policy, start it again: docker start ${BRAND.bin}`}
            </p>
          )}
          {b.storage && b.error && (
            <div className="fail-bar bk-failbar" role="status">
              <Icon n="warn" />
              <span>
                The last backup failed {ago(b.error.at).toLowerCase()}: {b.error.message} Check the
                storage above, then back up now.
              </span>
            </div>
          )}
          {b.listError && (
            <div className="fail-bar bk-failbar" role="status">
              <Icon n="warn" />
              <span>Could not list the backups: {b.listError}</span>
            </div>
          )}
          <div className="fields">
            <label className="field">
              <span className="flabel">Back up</span>
              <select
                className="input"
                value={b.schedule.every}
                disabled={!canFull || !b.storage}
                onChange={(e) => void sched({ every: Number(e.target.value) as Schedule['every'] })}
              >
                {EVERY.map(([n, label]) => (
                  <option key={n} value={n}>
                    {label}
                  </option>
                ))}
              </select>
            </label>
            <label className="field">
              <span className="flabel">Keep</span>
              <select
                className="input"
                value={b.schedule.keep}
                disabled={!canFull || !b.storage}
                onChange={(e) => void sched({ keep: Number(e.target.value) })}
              >
                {(KEEP.includes(b.schedule.keep) ? KEEP : [...KEEP, b.schedule.keep]).map((n) => (
                  <option key={n} value={n}>
                    The last {n}
                  </option>
                ))}
              </select>
            </label>
          </div>
          {b.backups.length > 0 && (
            <div className="dtable bk-list">
              {b.backups.map((x) => (
                <div key={x.name} className="drow">
                  <code className="grow">{x.name}</code>
                  <span className="muted small">{when(x.createdAt, tz)}</span>
                  <span className="small">{bytes(x.size)}</span>
                  {canFull && (
                    <button
                      type="button"
                      className="ghost"
                      aria-expanded={open === x.name}
                      onClick={() => setOpen(open === x.name ? '' : x.name)}
                    >
                      Restore
                    </button>
                  )}
                  {open === x.name && (
                    <div className="bk-restore">
                      <span className="fhelp">
                        Replaces all data with this backup, then Wingpost restarts. Sessions signed
                        in after it was made are signed out.
                      </span>
                      <div className="row">
                        <button
                          type="button"
                          className="btn sm bk-danger"
                          disabled={!!restoring}
                          onClick={async () => {
                            try {
                              await api.backup.restore({ name: x.name })
                              setOpen('')
                              setRestoring('wait')
                            } catch (e) {
                              toastError(e)
                            }
                          }}
                        >
                          Restore this backup
                        </button>
                      </div>
                      <span className="fhelp">Or run it on the server:</span>
                      <CmdLine cmd={restoreCmd(x.name)} />
                    </div>
                  )}
                </div>
              ))}
            </div>
          )}
          {b.storage && !b.backups.length && !b.listError && (
            <p className="muted small">No backups in storage yet.</p>
          )}
          <p className="fhelp">Download works without storage.</p>
        </div>
        {canFull && (
          <div className="card-f">
            <a className="btn sm" href={url('api/backup')} download>
              <Icon n="download" /> Download backup
            </a>
            <button
              type="button"
              className="btn primary sm"
              disabled={!b.storage || backingUp}
              onClick={async () => {
                setBackingUp(true)
                await act(api.backup.now(), 'Backed up to S3')
                setBackingUp(false)
              }}
            >
              {backingUp ? 'Backing up…' : 'Back up now'}
            </button>
          </div>
        )}
      </section>
      <section className="card">
        <div className="card-h">
          <h3>Data folder</h3>
          <p>
            Everything Wingpost keeps lives in one folder, the <code>/data</code> volume. Copy this
            folder and you have copied Wingpost.
          </p>
        </div>
        <div className="card-b">
          <div className="ro">{b.dataDir}</div>
          <div className="dtable">
            {b.parts.map((d) => (
              <div key={d.path} className="drow">
                <code className="grow">{d.path}</code>
                <span className="muted small grow">{d.what}</span>
                <span className="small dsize">{bytes(d.size)}</span>
              </div>
            ))}
          </div>
        </div>
      </section>
      {canFull && (
        <section className="card">
          <div className="card-h">
            <h3>Export</h3>
            <p>
              Posts, replies, analytics and media in one tar file. Keys and tokens are never
              included.
            </p>
          </div>
          <div className="card-f export-f">
            <a className="btn sm" href={url('api/export')} download>
              <Icon n="download" /> Export everything
            </a>
          </div>
        </section>
      )}
      <section className="card">
        <div className="card-h">
          <h3>Version</h3>
          <p>You run Wingpost {state.version}.</p>
        </div>
        <div className="card-b">
          <CmdLine cmd="docker compose pull && docker compose up -d" />
          <span className="fhelp">
            With Compose: change the image tag in <code>compose.yaml</code>, then run this.
          </span>
          <CmdLine
            cmd={`docker pull ${BRAND.image}:<new> && docker stop ${BRAND.bin} && docker rm ${BRAND.bin}`}
          />
          <span className="fhelp">
            With <code>docker run</code>: run this, then your <code>docker run</code> command with
            the new tag. Either way, Wingpost keeps a safety copy in <code>backups/</code> before it
            updates the database. To go back, see Roll back in the README.
          </span>
        </div>
      </section>
    </>
  )
}

const S3_FIELDS = [
  ['endpoint', 'Endpoint', 'https://…', false],
  ['bucket', 'Bucket', 'my-backups', false],
  ['region', 'Region', 'auto', true],
  ['prefix', 'Folder', 'wingpost/', true],
  ['accessKeyId', 'Access key ID', '', false],
] as const

function Storage({ b }: { b: BackupState }) {
  const { tz, canFull } = useApp()
  const blank = { endpoint: '', bucket: '', region: '', prefix: '', accessKeyId: '' }
  const [v, setV] = React.useState({ ...blank, ...b.storage })
  const [sec, setSec] = React.useState({ secretAccessKey: '', password: '' })
  const [edit, setEdit] = React.useState({ secretAccessKey: false, password: false })
  const [test, setTest] = React.useState<{ ok: boolean; note: string } | 'busy' | null>(null)
  const secrets = [
    ['secretAccessKey', 'Secret access key', 'Paste the secret key', '', b.secretUpdatedAt],
    [
      'password',
      'Backup password (optional)',
      'Leave empty to keep backups unencrypted',
      b.passwordUpdatedAt
        ? 'Keep it somewhere safe. Without it, backups can’t be restored.'
        : 'Without one, backups rely on your storage provider’s encryption.',
      b.passwordUpdatedAt,
    ],
  ] as const
  const save = async () => {
    const saved = api.backup.saveStorage({
      ...v,
      secretAccessKey: sec.secretAccessKey || undefined,
      password: sec.password || undefined,
    })
    if (!(await act(saved, 'Backup storage saved'))) return
    setSec({ secretAccessKey: '', password: '' })
    setEdit({ secretAccessKey: false, password: false })
    setTest(null)
  }
  const runTest = async () => {
    setTest('busy')
    try {
      await api.backup.test()
      setTest({ ok: true, note: 'Connected. Wingpost can write to this bucket.' })
    } catch (e) {
      setTest({ ok: false, note: errMsg(e) })
    }
  }
  const remove = async () => {
    if (
      !(await act(
        api.backup.removeStorage(),
        'Storage removed. Backups already in the bucket stay there.',
      ))
    )
      return
    setV(blank)
    setTest(null)
  }
  const [cls, label] = !b.storage
    ? ['st st-off', 'Not set up']
    : b.error
      ? ['st st-need', 'Failing']
      : ['st st-ok', 'Connected']
  return (
    <section className="card">
      <div className="card-h">
        <div className="row">
          <h3 className="grow">Backup storage</h3>
          <span className={cls}>{label}</span>
        </div>
        <p>
          Backups go to S3-compatible storage: AWS S3, Cloudflare R2, Backblaze B2, MinIO. Backups
          include account tokens. Set a password to encrypt them.
        </p>
        {!canFull && (
          <p className="lock-p">
            <Icon n="lock" /> Only a Full session can change backups.
          </p>
        )}
      </div>
      <div className="card-b">
        <div className="fields">
          {S3_FIELDS.map(([k, name, ph, opt]) => (
            <label key={k} className="field">
              <span className="flabel">
                {name}
                {opt && <span className="muted"> (optional)</span>}
              </span>
              <input
                className="input mono"
                value={v[k]}
                placeholder={ph}
                autoComplete="off"
                spellCheck={false}
                disabled={!canFull}
                onChange={(e) => setV({ ...v, [k]: e.target.value })}
              />
            </label>
          ))}
          {secrets.map(([k, name, ph, help, at]) => (
            <div key={k} className="field">
              <span className="flabel" id={`s3-${k}`}>
                {name}
              </span>
              {at && !edit[k] ? (
                <div className="sec">
                  <span className="sec-st">Saved</span>
                  <span className="muted small">Updated {shortDate(at, tz)}</span>
                  <span className="grow" />
                  {canFull && k === 'password' && (
                    <button
                      type="button"
                      className="ghost sm"
                      aria-label="Remove the backup password"
                      onClick={() =>
                        void act(
                          api.backup.removePassword(),
                          'Backup password removed. New backups are unencrypted.',
                        )
                      }
                    >
                      Remove
                    </button>
                  )}
                  {canFull && (
                    <button
                      type="button"
                      className="ghost sm"
                      aria-label={`Replace ${name}`}
                      onClick={() => setEdit({ ...edit, [k]: true })}
                    >
                      Replace
                    </button>
                  )}
                </div>
              ) : (
                <input
                  className="input mono"
                  type="password"
                  value={sec[k]}
                  placeholder={ph}
                  aria-labelledby={`s3-${k}`}
                  autoComplete="new-password"
                  disabled={!canFull}
                  onChange={(e) => setSec({ ...sec, [k]: e.target.value })}
                />
              )}
              {help && <span className="fhelp">{help}</span>}
            </div>
          ))}
        </div>
        {test && test !== 'busy' && (
          <p className={test.ok ? 'tnote tnote-ok' : 'tnote danger'}>{test.note}</p>
        )}
      </div>
      {canFull && (
        <div className="card-f">
          {b.storage && (
            <ConfirmButton
              className="lnk danger"
              again="Click again to remove"
              onConfirm={() => void remove()}
            >
              Remove storage
            </ConfirmButton>
          )}
          <span className="grow" />
          {b.storage && (
            <button
              type="button"
              className="btn sm"
              disabled={test === 'busy'}
              onClick={() => void runTest()}
            >
              {test === 'busy' ? 'Testing…' : 'Test connection'}
            </button>
          )}
          <button type="button" className="btn primary sm" onClick={() => void save()}>
            Save
          </button>
        </div>
      )}
    </section>
  )
}
