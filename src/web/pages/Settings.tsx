import { useQuery } from '@tanstack/react-query'
import * as React from 'react'

import { useApp, useRoute } from '../ctx'
import {
  ago,
  allows,
  api,
  bytes,
  codeCmd,
  IMAGE,
  orpc,
  refresh,
  type Runtime,
  runtime,
  RUNTIME_LABEL,
  RUNTIMES,
  type Scope,
  SCOPE_CLS,
  SCOPE_HELP,
  SCOPE_LABEL,
  SCOPES,
  setRuntime,
  url,
  when,
} from '../lib'
import { CopyButton, Icon, Seg, Switch, toast, toastError } from '../ui'
import { ChannelsPanel } from './Channels'
import { PublicUrl } from './Setup'

const TABS = [
  ['general', 'General'],
  ['channels', 'Channels'],
  ['mcp', 'MCP'],
  ['access', 'Access'],
  ['activity', 'Activity'],
  ['backup', 'Backup'],
] as const

export function Settings() {
  const { path, go } = useRoute()
  const tab = path.split('/')[1] || 'general'
  return (
    <div className="set">
      <nav className="set-nav" aria-label="Settings">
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
        {tab === 'general' && <General />}
        {tab === 'channels' && <Channels />}
        {tab === 'mcp' && <Mcp />}
        {tab === 'access' && <Access />}
        {tab === 'activity' && <Activity />}
        {tab === 'backup' && <Backup />}
      </div>
    </div>
  )
}

const ZONES: string[] = (() => {
  try {
    return (Intl as any).supportedValuesOf('timeZone')
  } catch {
    return ['UTC']
  }
})()

function General() {
  const { state, canFull } = useApp()
  const [g, setG] = React.useState(state.general)
  const save = async () => {
    try {
      await api.settings.saveGeneral(g)
      toast('Settings saved')
      void refresh()
    } catch (e) {
      toastError(e)
    }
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
                disabled={!canFull}
                onChange={(e) => setG({ ...g, workspaceName: e.target.value })}
              />
            </label>
            <PublicUrl />
            <label className="field">
              <span className="flabel">Timezone</span>
              <select
                className="input"
                value={g.timezone}
                disabled={!canFull}
                onChange={(e) => setG({ ...g, timezone: e.target.value })}
              >
                {(ZONES.includes(g.timezone) ? ZONES : [g.timezone, ...ZONES]).map((z) => (
                  <option key={z} value={z}>
                    {z.replace(/_/g, ' ')}
                  </option>
                ))}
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

/** Web Push opt-in: works in Safari 16.4+ once the app is added to the Home Screen, and in other browsers. */
function Notifications() {
  const [status, setStatus] = React.useState<
    'unsupported' | 'needs-install' | 'off' | 'on' | 'denied'
  >('off')
  const supported =
    'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window
  const standalone =
    matchMedia('(display-mode: standalone)').matches || (navigator as any).standalone
  const ios = /iPhone|iPad/.test(navigator.userAgent)
  React.useEffect(() => {
    ;(async () => {
      if (!supported) return setStatus(ios && !standalone ? 'needs-install' : 'unsupported')
      if (Notification.permission === 'denied') return setStatus('denied')
      const reg = await navigator.serviceWorker.getRegistration()
      setStatus((await reg?.pushManager.getSubscription()) ? 'on' : 'off')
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
    const reg = await navigator.serviceWorker.getRegistration()
    const sub = await reg?.pushManager.getSubscription()
    if (sub) {
      await api.push.unsubscribe({ endpoint: sub.endpoint }).catch(() => {})
      await sub.unsubscribe()
    }
    setStatus('off')
  }
  return (
    <section className="card">
      <div className="card-h">
        <div className="row" style={{ width: '100%' }}>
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
            onClick={() =>
              api.push
                .test()
                .then(() => toast('Test sent'))
                .catch(toastError)
            }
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
          {on.filter((c) => c.status === 'ok').length} of {on.length} on and connected. Keys are
          encrypted and stay in your data folder. Once saved, they can be replaced but never shown
          again.
        </p>
      </div>
      <ChannelsPanel />
    </>
  )
}

function Mcp() {
  const { canFull, scope: my } = useApp()
  const canDraft = allows(my, 'draft')
  const st = useQuery(orpc.mcp.state.queryOptions())
  const toks = useQuery(orpc.tokens.list.queryOptions())
  const [name, setName] = React.useState('')
  const [scope, setScope] = React.useState<Scope>('draft')
  const [fresh, setFresh] = React.useState<{ name: string; token: string } | null>(null)
  const [client, setClient] = React.useState('claude-code')
  const s = st.data
  if (!s) return null
  const tok = fresh?.token ?? '<your-token>'
  const CLIENTS: [string, string, string, string][] = [
    [
      'claude-code',
      'Claude Code',
      'Run in your terminal',
      `claude mcp add --transport http wingpost ${s.url} \\\n  --header "Authorization: Bearer ${tok}"`,
    ],
    [
      'claude-desktop',
      'Claude Desktop',
      'claude_desktop_config.json',
      JSON.stringify(
        {
          mcpServers: {
            wingpost: {
              command: 'npx',
              args: ['-y', 'mcp-remote', s.url, '--header', `Authorization: Bearer ${tok}`],
            },
          },
        },
        null,
        2,
      ),
    ],
    [
      'cursor',
      'Cursor',
      '~/.cursor/mcp.json',
      JSON.stringify(
        { mcpServers: { wingpost: { url: s.url, headers: { Authorization: `Bearer ${tok}` } } } },
        null,
        2,
      ),
    ],
    [
      'other',
      'Other',
      'Any client that supports remote MCP servers',
      `URL        ${s.url}\nTransport  Streamable HTTP\nHeader     Authorization: Bearer ${tok}`,
    ],
  ]
  const cl = CLIENTS.find((c) => c[0] === client)!
  const act = async (fn: () => Promise<unknown>, msg?: string) => {
    try {
      await fn()
      if (msg) toast(msg)
      void refresh()
    } catch (e) {
      toastError(e)
    }
  }
  async function create(e: React.FormEvent) {
    e.preventDefault()
    if (!name.trim()) return toastError('Give the token a name, like the app it is for.')
    try {
      const r = await api.tokens.create({ name: name.trim(), scope })
      setFresh({ name: r.row.name, token: r.token })
      setName('')
      void refresh()
    } catch (x) {
      toastError(x)
    }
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
                () => api.mcp.setEnabled({ enabled: v }),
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
                    {SCOPES.map((s) => (
                      <option key={s} value={s} disabled={!allows(my, s)}>
                        {SCOPE_LABEL[s]}
                        {allows(my, s) ? '' : ' (locked)'}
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
                  <span className={SCOPE_CLS[k.scope as Scope]}>
                    {SCOPE_LABEL[k.scope as Scope]}
                  </span>
                </span>
                <span className="muted">{k.createdAt.toLocaleDateString()}</span>
                <span className="muted">{ago(k.lastUsedAt)}</span>
                {canDraft && allows(my, k.scope as Scope) ? (
                  <button
                    type="button"
                    className="ghost danger"
                    onClick={() => act(() => api.tokens.revoke({ id: k.id }), `Revoked ${k.name}`)}
                  >
                    Revoke
                  </button>
                ) : (
                  <span
                    className="muted small"
                    title={
                      canDraft ? `Needs a ${SCOPE_LABEL[k.scope as Scope]} session` : undefined
                    }
                  >
                    {canDraft ? 'Locked' : 'View only'}
                  </span>
                )}
              </div>
            ))}
            {!toks.data?.length && <div className="empty">No tokens yet.</div>}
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
            <Seg value={client} onChange={setClient} options={CLIENTS.map((c) => [c[0], c[1]])} />
          </div>
          <div className="snip">
            <div className="snip-top">
              <span className="mono small">{cl[2]}</span>
              <CopyButton text={cl[3]} className="tcopy" />
            </div>
            <pre className="snip-code">{cl[3]}</pre>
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
                <span className={SCOPE_CLS[t.scope as Scope]}>
                  Needs {SCOPE_LABEL[t.scope as Scope].toLowerCase()}
                </span>
                <Switch
                  on={t.on}
                  onChange={(v) => act(() => api.mcp.setTool({ id: t.id, on: v }))}
                  label={`Allow ${t.id}`}
                  disabled={!canDraft || !allows(my, t.scope as Scope)}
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

/** Docker | Podman, remembered on this browser and shared with the sign-in page. */
function useRuntime() {
  const [rt, pick] = React.useState<Runtime>(runtime)
  const tabs = (
    <div className="rt-tabs" role="group" aria-label="Runs with">
      {RUNTIMES.map((r) => (
        <button
          key={r}
          type="button"
          className={r === rt ? 'rt-tab rt-on' : 'rt-tab'}
          aria-pressed={r === rt}
          onClick={() => {
            pick(r)
            setRuntime(r)
          }}
        >
          {RUNTIME_LABEL[r]}
        </button>
      ))}
    </div>
  )
  return [rt, tabs] as const
}

function Access() {
  const { canFull, scope: myScope } = useApp()
  const q = useQuery(orpc.access.sessions.queryOptions())
  const [scope, setScope] = React.useState<Scope>('draft')
  const [rt, rtTabs] = useRuntime()
  const cmd = `${codeCmd(rt)} --scope ${scope} --name "Phone"`
  const act = async (fn: () => Promise<unknown>, msg: string) => {
    try {
      await fn()
      toast(msg)
      void refresh()
    } catch (e) {
      toastError(e)
    }
  }
  const signOut = async () => {
    await api.auth.signOut().catch(() => {})
    location.href = url('./')
  }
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
          {rtTabs}
          <div className="cmdline">
            <span className="prompt">$</span>
            <code>{cmd}</code>
            <CopyButton text={cmd} className="tcopy" />
          </div>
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
                <span className="av">{x.name[0]}</span>
                <div className="grow">
                  <div className="th-author">{x.name}</div>
                  <div className="muted small">
                    Signed in {x.createdAt.toLocaleDateString()} · last used{' '}
                    {ago(x.lastSeenAt).toLowerCase()}
                  </div>
                </div>
                <span className={x.scope === 'full' ? 'sess-scope sess-scope-full' : 'sess-scope'}>
                  {x.scopeLabel}
                </span>
                {x.current ? (
                  <span className="ps ps-published">This browser</span>
                ) : (
                  canFull && (
                    <button
                      type="button"
                      className="btn sm"
                      onClick={() =>
                        act(() => api.access.revoke({ id: x.id }), `Signed out ${x.name}`)
                      }
                    >
                      Revoke
                    </button>
                  )
                )}
              </div>
            ))}
          </div>
        </div>
        <div className="card-f">
          {canFull && (
            <button
              type="button"
              className="btn sm"
              onClick={() => act(() => api.access.revokeOthers(), 'Signed out every other device')}
            >
              Sign out other devices
            </button>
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
  ['session.*', 'Sign-ins'],
  ['token.*', 'MCP tokens'],
  ['mcp.*', 'MCP settings'],
  ['settings.*', 'Settings'],
  ['backup.*', 'Backups'],
  ['media.*', 'Media'],
]

/** The audit log: who did what, kept for 90 days. */
function Activity() {
  const { tz } = useApp()
  const [action, setAction] = React.useState('')
  const [qs, setQs] = React.useState('')
  const [pages, setPages] = React.useState<number[]>([])
  const q = useQuery(
    orpc.audit.list.queryOptions({
      input: { action: action || undefined, q: qs || undefined, limit: 50 },
    }),
  )
  const more = useQuery({
    ...orpc.audit.list.queryOptions({
      input: {
        action: action || undefined,
        q: qs || undefined,
        limit: 100,
        before: pages[pages.length - 1],
      },
    }),
    enabled: pages.length > 0,
  })
  const rows = [...(q.data ?? []), ...(pages.length ? (more.data ?? []) : [])]
  return (
    <>
      <div className="set-intro">
        <h3>Activity</h3>
        <p className="muted small">
          Who did what, and when. Kept for 90 days. Secret values are never logged.
        </p>
      </div>
      <div className="row" style={{ gap: 10, flexWrap: 'wrap', marginBottom: 12 }}>
        <select
          className="input"
          style={{ width: 'auto' }}
          value={action}
          onChange={(e) => {
            setAction(e.target.value)
            setPages([])
          }}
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
          style={{ minWidth: 200 }}
          value={qs}
          onChange={(e) => {
            setQs(e.target.value)
            setPages([])
          }}
          placeholder="Search by name or words, like “Laptop” or “Bluesky”"
          aria-label="Search activity"
        />
      </div>
      <section className="card">
        <div className="card-b">
          <div className="dtable">
            {rows.map((e) => (
              <div key={e.id} className="drow">
                <span className="small" style={{ minWidth: 170 }}>
                  {when(e.at, tz)}
                </span>
                <span className="small grow" style={{ minWidth: 0 }}>
                  <strong>{e.actor}</strong> · {e.summary}
                </span>
              </div>
            ))}
            {!rows.length && <div className="empty">Nothing yet.</div>}
          </div>
        </div>
        {rows.length >= 50 && q.data?.length === 50 && (
          <div className="card-f">
            <button
              type="button"
              className="btn sm"
              onClick={() => setPages([...pages, rows[rows.length - 1].id])}
            >
              Show older
            </button>
          </div>
        )}
      </section>
    </>
  )
}

function Backup() {
  const { canFull, state } = useApp()
  const q = useQuery(orpc.backup.state.queryOptions())
  const [rt, rtTabs] = useRuntime()
  const b = q.data
  if (!b) return null
  const latest = b.backups[0]?.name ?? 'wingpost-<date>.tar'
  const act = async (fn: () => Promise<unknown>, msg: string) => {
    try {
      await fn()
      toast(msg)
      void refresh()
    } catch (e) {
      toastError(e)
    }
  }
  // Restore needs the server stopped, so it runs in a one-off container on the same volume.
  const restore = `${rt} stop wingpost && ${rt} run --rm -v wingpost:/data ${IMAGE} restore ${b.dataDir}/backups/${latest} && ${rt} start wingpost`
  return (
    <>
      <section className="card">
        <div className="card-h">
          <h3>Data folder</h3>
          <p>
            Everything Wingpost keeps lives in one folder, set with <code>--data</code> or{' '}
            <code>WINGPOST_DATA</code>. Copy this folder and you have copied Wingpost.
          </p>
        </div>
        <div className="card-b">
          <div className="ro">{b.dataDir}</div>
          <div className="dtable">
            {b.parts.map((d) => (
              <div key={d.path} className="drow">
                <code className="grow">{d.path}</code>
                <span className="muted small grow">{d.what}</span>
                <span className="small" style={{ fontVariantNumeric: 'tabular-nums' }}>
                  {bytes(d.size)}
                </span>
              </div>
            ))}
          </div>
        </div>
      </section>
      <section className="card">
        <div className="card-h">
          <div className="row" style={{ width: '100%' }}>
            <h3 className="grow">Backups</h3>
            <Switch
              on={b.auto}
              disabled={!canFull}
              onChange={(v) =>
                act(
                  () => api.backup.setAuto({ auto: v }),
                  v ? 'Nightly backups on' : 'Nightly backups off',
                )
              }
              label="Back up every night"
            />
          </div>
          <p>
            {b.auto
              ? 'Wingpost backs up every night at 3 AM and keeps the last 14.'
              : 'Nightly backups are off. Make one now, or turn them back on.'}
          </p>
        </div>
        <div className="card-b">
          <div className="dtable">
            {b.backups.map((x) => (
              <div key={x.name} className="drow">
                <code className="grow">{x.name}</code>
                <span className="muted small">
                  {x.kind === 'auto' ? 'Nightly' : 'Manual'} · {ago(x.createdAt)}
                </span>
                <span className="small">{bytes(x.size)}</span>
                {canFull && (
                  <a className="ghost" href={url(`api/backups/${x.name}`)} download>
                    <Icon n="download" /> Download
                  </a>
                )}
              </div>
            ))}
            {!b.backups.length && <div className="empty">No backups yet.</div>}
          </div>
          {rtTabs}
          <div className="cmdline">
            <span className="prompt">$</span>
            <code>{restore}</code>
            <CopyButton text={restore} className="tcopy" />
          </div>
          <span className="fhelp">
            Run this on the server. It stops Wingpost, replaces the data folder with the backup and
            starts Wingpost again. Downloaded backups leave out secret.key, so after restoring one
            on another server, paste your channel keys again.
          </span>
        </div>
        {canFull && (
          <div className="card-f">
            <button
              type="button"
              className="btn primary sm"
              onClick={() => act(() => api.backup.now(), 'Backup made')}
            >
              Back up now
            </button>
          </div>
        )}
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
          <div className="row" style={{ width: '100%' }}>
            <h3 className="grow">Version</h3>
          </div>
          <p>
            You run Wingpost {state.version}. Wingpost makes a backup before it migrates the
            database on first start of a new version.
          </p>
        </div>
      </section>
    </>
  )
}
