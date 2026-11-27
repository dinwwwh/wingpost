import { useQuery } from '@tanstack/react-query'
import { Dialog, DialogBackdrop, DialogContent, DialogTitle } from '@ui-sdk/react/dialog'
import * as React from 'react'

import { type Feature, FEATURES } from '../../app/platforms/types'
import { useApp } from '../ctx'
import { api, type Channel, errMsg, orpc, refresh, when } from '../lib'
import { act, CopyButton, Icon, StatusChip, Switch, Tile, toast, toastError } from '../ui'

/** The channel list + detail used by Setup and Settings › Channels. */
const connectedAs = (a: { name: string; handle?: string | null }) =>
  `Connected as ${a.name}${a.handle ? ` (${a.handle})` : ''}`

export function ChannelsPanel() {
  const { canFull, state } = useApp()
  const q = useQuery(orpc.channels.list.queryOptions())
  const params = new URLSearchParams(location.search)
  const [sel, setSel] = React.useState(params.get('ch'))
  const [adding, setAdding] = React.useState(false)
  React.useEffect(() => {
    if (params.get('connected'))
      toast(`${state.channels.find((c) => c.id === params.get('ch'))?.name ?? 'Channel'} connected`)
    if (params.get('error')) toastError(params.get('error'))
    if (params.get('ch')) history.replaceState(null, '', location.pathname)
  }, [])
  const list = q.data ?? []
  const cur = list.find((c) => c.id === sel) ?? list[0]
  const toggle = async (c: Channel, on: boolean) => {
    if (await act(api.channels.setEnabled({ id: c.id, enabled: on }))) setSel(c.id)
  }
  const added = (id: string) => {
    setAdding(false)
    setSel(id)
  }
  if (!q.data) return null
  if (!cur)
    return (
      <div className="chan">
        <div className="chan-detail">
          <AddAccount onAdded={added} first />
        </div>
      </div>
    )
  return (
    <div className="chan">
      <div className="chan-list">
        {list.map((c) => (
          <div key={c.id} className={c.id === cur.id ? 'prow prow-on' : 'prow'}>
            <button type="button" className="prow-main" onClick={() => setSel(c.id)}>
              <Tile id={c.platform} short={c.short} size="sm" />
              <span className="prow-name">
                {c.platformName}
                <span className="prow-sub">
                  {c.account?.handle ?? c.account?.name ?? 'Not connected'}
                </span>
              </span>
              <StatusChip st={c.status} />
            </button>
            <Switch
              on={c.enabled}
              onChange={(v) => toggle(c, v)}
              label={`Use ${c.name}`}
              disabled={!canFull}
            />
          </div>
        ))}
        {canFull && (
          <button type="button" className="btn sm ghost chan-add" onClick={() => setAdding(true)}>
            <Icon n="plus" /> Add account
          </button>
        )}
      </div>
      <Detail key={cur.id} c={cur} onToggle={(v) => toggle(cur, v)} />
      {adding && (
        <Dialog
          open
          onOpenChange={(o: boolean) => {
            if (!o) setAdding(false)
          }}
        >
          <DialogBackdrop className="cm-backdrop" />
          <DialogContent className="cm-dialog gd" aria-describedby={undefined}>
            <div className="gd-head">
              <div className="grow">
                <DialogTitle>Add an account</DialogTitle>
              </div>
              <button
                type="button"
                className="ghost icon"
                aria-label="Close"
                onClick={() => setAdding(false)}
              >
                <Icon n="x" />
              </button>
            </div>
            <div className="gd-body">
              <AddAccount onAdded={added} />
            </div>
          </DialogContent>
        </Dialog>
      )}
    </div>
  )
}

/**
 * Pick a platform, and on X or Facebook the app: one already set up (its accounts share the
 * keys) or a new one with its own keys.
 */
function AddAccount({ onAdded, first }: { onAdded: (id: string) => void; first?: boolean }) {
  const { canFull } = useApp()
  const q = useQuery(orpc.channels.platforms.queryOptions())
  const [pick, setPick] = React.useState<string | null>(null)
  const [app, setApp] = React.useState('')
  const p = q.data?.find((x) => x.id === pick)
  async function add(platform: string, app: string | null) {
    try {
      const ch = await api.channels.add({ platform, app })
      toast(`Added a new ${ch.platformName} account`)
      await refresh()
      onAdded(ch.id)
    } catch (e) {
      toastError(e)
    }
  }
  const choose = (x: NonNullable<typeof q.data>[number]) => {
    if (!x.apps?.length) return void add(x.id, null)
    setPick(x.id)
    setApp(x.apps[0].id)
  }
  return (
    <div className="add-acc">
      {first && <h3 className="cd-title">Add your first account</h3>}
      <p className="muted small">Pick a platform. You can add several accounts on each.</p>
      <div className="add-plats">
        {q.data?.map((x) => (
          <button
            key={x.id}
            type="button"
            className={x.id === pick ? 'prow-main prow-on' : 'prow-main'}
            aria-label={x.name}
            disabled={!canFull}
            onClick={() => choose(x)}
          >
            <Tile id={x.id} short={x.short} size="sm" />
            <span className="prow-name">{x.name}</span>
          </button>
        ))}
      </div>
      {p?.apps?.length ? (
        <div className="add-app">
          <label className="field">
            <span className="flabel">{p.name} app</span>
            <select className="input" value={app} onChange={(e) => setApp(e.target.value)}>
              {p.apps.map((a) => (
                <option key={a.id} value={a.id}>
                  Same app as {a.accounts.join(', ')}
                </option>
              ))}
              <option value="">A new app, with its own keys</option>
            </select>
          </label>
          <p className="muted small">
            Accounts on one app share its keys, so you paste them once. A new app suits another
            developer account or project.
          </p>
          <div>
            <button type="button" className="btn primary" onClick={() => add(p.id, app || null)}>
              Add {p.name} account
            </button>
          </div>
        </div>
      ) : null}
    </div>
  )
}

/** The form's values: secrets start empty (they are never sent back), other fields keep what was typed. */
const kept = (c: Channel, v: Record<string, string>) =>
  Object.fromEntries(c.fields.map((f) => [f.key, f.secret ? '' : (v[f.key] ?? f.value ?? '')]))
/** Off to the platform to approve; it sends the person back to Settings › Channels. */
async function goConnect(c: Channel) {
  location.href = (await api.channels.connect({ id: c.id })).url
}

function Detail({ c, onToggle }: { c: Channel; onToggle: (v: boolean) => void }) {
  const { canFull } = useApp()
  const [vals, setVals] = React.useState(() => kept(c, {}))
  const [busy, setBusy] = React.useState(false)
  const [note, setNote] = React.useState<{ ok: boolean; text: string } | null>(
    c.status === 'ok' && c.account ? { ok: true, text: connectedAs(c.account) } : null,
  )
  // Changing a plain field clears saved secrets on the server (of the app, or of the account),
  // so they must be pasted again.
  const reenter = (app: boolean) =>
    c.fields.some((f) => f.app === app && !f.secret && vals[f.key] !== (f.value ?? ''))
  const saved = (f: Channel['fields'][number]) => f.set && !(f.secret && reenter(f.app))
  const filled = (f: Channel['fields'][number]) => saved(f) || !!vals[f.key]?.trim()
  const missing = c.fields.some((f) => !f.optional && !filled(f))
  const dirty = c.fields.some((f) => (f.secret ? !!vals[f.key] : vals[f.key] !== (f.value ?? '')))
  const own = c.fields.filter((f) => !f.app)
  // X: the app owner pastes the access token; any other account signs in.
  const needsOAuth =
    !c.connected && (c.oauth === true || (c.oauth === 'optional' && !own.every(filled)))
  const appFields = c.fields.filter((f) => f.app)

  async function save() {
    if (dirty) {
      await api.channels.saveKeys({ id: c.id, keys: vals })
      setVals((v) => kept(c, v))
    }
  }
  async function run() {
    setBusy(true)
    setNote(null)
    try {
      await save()
      if (needsOAuth) return await goConnect(c)
      const r = await api.channels.test({ id: c.id })
      setNote(
        r.ok
          ? { ok: true, text: connectedAs(r.account) }
          : { ok: false, text: (r as any).error ?? 'The test failed.' },
      )
    } catch (e) {
      setNote({ ok: false, text: errMsg(e) })
    }
    setBusy(false)
    void refresh()
  }
  const reconnect = () => goConnect(c).catch(toastError)
  async function disconnect() {
    if (await act(api.channels.disconnect({ id: c.id }), `${c.name} disconnected`)) setNote(null)
  }

  const label = busy
    ? 'Testing…'
    : needsOAuth
      ? `Save and connect ${c.platformName}`
      : dirty
        ? 'Save and test'
        : 'Test connection'
  return (
    <div className="chan-detail">
      <div className="cd-head">
        <Tile id={c.platform} short={c.short} />
        <div className="grow">
          <h2 className="cd-title">{c.name}</h2>
          <p className="muted small">{c.about}</p>
        </div>
        <StatusChip st={c.status} />
      </div>
      {!c.enabled && (
        <div className="cd-off">
          <p className="muted">{c.name} is off.</p>
          {canFull && (
            <button type="button" className="btn primary" onClick={() => onToggle(true)}>
              Turn on {c.name}
            </button>
          )}
        </div>
      )}
      {c.status === 'expired' && (
        <div className="fail-box">
          <h3>
            <Icon n="warn" />
            <span>{c.name} needs to be reconnected</span>
          </h3>
          <p>The sign-in expired, so posts will fail. Your keys are fine.</p>
          {canFull && (
            <div className="fail-acts">
              <button type="button" className="btn primary sm" onClick={reconnect}>
                Reconnect {c.name}
              </button>
            </div>
          )}
        </div>
      )}
      {c.enabled && (
        <div className="steps">
          <div className="stp">
            <span className="stp-n">1</span>
            <div className="stp-b">
              <div className="stp-t">{c.guide[0].title}</div>
              <p className="muted small">{c.hint}</p>
              <Perms c={c} onReconnect={reconnect} />
              {c.callbackUrl && (
                <div className="field">
                  <span className="flabel">Callback URL</span>
                  <div className="cb-row">
                    <code>{c.callbackUrl}</code>
                    <CopyButton text={c.callbackUrl} />
                  </div>
                </div>
              )}
              <div className="cd-acts">
                <Guide c={c} />
                <a className="btn sm ghost" href={c.docs} target="_blank" rel="noreferrer">
                  Open developer docs <Icon n="ext" />
                </a>
              </div>
            </div>
          </div>
          <div className="stp">
            <span className="stp-n">2</span>
            <div className="stp-b">
              <div className="stp-t">Paste your keys</div>
              {appFields.length > 0 && (
                <p className="muted small">
                  {c.app?.shared.length
                    ? `The app keys are shared with ${c.app.shared.join(', ')}: a change here changes them there too.`
                    : 'The app keys are shared by every account you add on this app.'}
                </p>
              )}
              <div className="fields">
                {[...appFields, ...own].map((f) => (
                  <label key={f.key} className="field">
                    <span className="flabel">{f.label}</span>
                    <input
                      className="input mono"
                      type={f.secret ? 'password' : 'text'}
                      autoComplete="off"
                      spellCheck={false}
                      disabled={!canFull}
                      value={vals[f.key] ?? ''}
                      placeholder={
                        f.secret && saved(f)
                          ? 'Saved. Paste a new value to replace it'
                          : f.secret && f.set
                            ? 'Paste it again'
                            : f.placeholder
                      }
                      onChange={(e) => setVals((v) => ({ ...v, [f.key]: e.target.value }))}
                    />
                  </label>
                ))}
              </div>
              {c.oauth === 'optional' && (
                <p className="muted small">
                  The access token is only for the account that owns the app. For any other account,
                  leave it empty and connect {c.platformName}.
                </p>
              )}
              {c.keysUpdatedAt && (
                <p className="muted small">
                  Saved secrets can't be viewed again, only replaced. Last replaced{' '}
                  {c.keysUpdatedAt.toLocaleString()}.
                </p>
              )}
            </div>
          </div>
          <div className="stp">
            <span className="stp-n">3</span>
            <div className="stp-b">
              <div className="stp-t">
                {needsOAuth ? `Connect ${c.platformName}` : 'Test the connection'}
              </div>
              <div className="test-row">
                <button
                  type="button"
                  className={!missing && c.status !== 'ok' ? 'btn primary' : 'btn'}
                  disabled={!canFull || missing || busy}
                  aria-busy={busy}
                  onClick={run}
                >
                  {label}
                </button>
                {note && (
                  <span className={note.ok ? 'tnote tnote-ok' : 'tnote tnote-err'}>
                    {note.ok && <Icon n="check" />}
                    {note.text}
                  </span>
                )}
                {!note && c.lastError && <span className="tnote tnote-err">{c.lastError}</span>}
                {c.connected && canFull && (
                  <button type="button" className="ghost danger" onClick={disconnect}>
                    Disconnect
                  </button>
                )}
              </div>
            </div>
          </div>
        </div>
      )}
      {c.enabled && c.choices.length > 1 && <PostAs c={c} />}
      {c.enabled && c.inbox && <InboxEvery c={c} />}
      {canFull && <Remove c={c} />}
    </div>
  )
}

/** Removes the account, after saying what goes with it. */
function Remove({ c }: { c: Channel }) {
  const [open, setOpen] = React.useState(false)
  return (
    <div className="cd-remove">
      {open ? (
        <div className="bk-restore">
          <span className="fhelp">
            Removes {c.name} with its keys, replies and stats. Posts not out yet stop going there;
            published ones stay in your history.
          </span>
          <div className="row">
            <button
              type="button"
              className="btn sm bk-danger"
              onClick={() => act(api.channels.remove({ id: c.id }), `Removed ${c.name}`)}
            >
              Remove {c.name}
            </button>
            <button type="button" className="btn sm ghost" onClick={() => setOpen(false)}>
              Cancel
            </button>
          </div>
        </div>
      ) : (
        <button type="button" className="ghost danger" onClick={() => setOpen(true)}>
          Remove account
        </button>
      )}
    </div>
  )
}

/** Which of the login's accounts (Facebook Pages) posts go to. */
function PostAs({ c }: { c: Channel }) {
  const { canFull } = useApp()
  const [busy, setBusy] = React.useState(false)
  const set = async (accountId: string) => {
    setBusy(true)
    await act(
      api.channels.choose({ id: c.id, accountId }),
      (ch) => `${c.name} posts as ${ch.account?.name}`,
    )
    setBusy(false)
  }
  return (
    <div className="cd-inbox">
      <label className="field">
        <span className="flabel">Post as</span>
        <select
          className="input"
          value={c.accountId ?? ''}
          disabled={!canFull || busy}
          onChange={(e) => set(e.target.value)}
        >
          {c.choices.map((a) => (
            <option key={a.id} value={a.id}>
              {a.name}
            </option>
          ))}
        </select>
      </label>
    </div>
  )
}

/** Step-by-step popup, one step at a time, with this server's callback URL and scopes filled in. */
function Guide({ c }: { c: Channel }) {
  const [i, setI] = React.useState<number | null>(null)
  const steps = c.guide
  const g = i === null ? null : steps[i]
  const last = i === steps.length - 1
  return (
    <>
      <button type="button" className="btn sm" onClick={() => setI(0)}>
        Step-by-step guide
      </button>
      {g && (
        <Dialog
          open
          onOpenChange={(o: boolean) => {
            if (!o) setI(null)
          }}
        >
          <DialogBackdrop className="cm-backdrop" />
          <DialogContent className="cm-dialog gd" aria-describedby={undefined}>
            <div className="gd-head">
              <Tile id={c.platform} short={c.short} />
              <div className="grow">
                <DialogTitle>Set up {c.platformName} for Wingpost</DialogTitle>
                <p className="muted small">
                  Step {i! + 1} of {steps.length}
                </p>
              </div>
              <button
                type="button"
                className="ghost icon"
                aria-label="Close guide"
                onClick={() => setI(null)}
              >
                <Icon n="x" />
              </button>
            </div>
            <div className="gd-bar" aria-hidden="true">
              {steps.map((_, k) => (
                <span key={k} className={k <= i! ? 'gd-dot gd-dot-on' : 'gd-dot'} />
              ))}
            </div>
            <div className="gd-body">
              <h3 className="gd-t">{g.title}</h3>
              <p className="gd-b">{g.text}</p>
              {g.link && (
                <a className="btn sm gd-link" href={g.link.href} target="_blank" rel="noreferrer">
                  {g.link.label} <Icon n="ext" />
                </a>
              )}
              {g.copy && (
                <div className="field">
                  <span className="flabel">{g.copy.label}</span>
                  <div className="cb-row">
                    <code>{g.copy.value}</code>
                    <CopyButton text={g.copy.value} />
                  </div>
                </div>
              )}
              {g.perms && (
                <ul className="perms">
                  {c.permissions
                    .filter((p) => p.need !== 'optional' || !p.feature || c.features[p.feature])
                    .map((p) => (
                      <PermRow
                        key={p.id}
                        p={p}
                        why={p.feature ? `${FEATURES[p.feature].label}. ${p.why}` : p.why}
                      />
                    ))}
                </ul>
              )}
            </div>
            <div className="gd-foot">
              {i! > 0 && (
                <button type="button" className="btn" onClick={() => setI(i! - 1)}>
                  Back
                </button>
              )}
              <span className="grow" />
              <button
                type="button"
                className="btn primary"
                onClick={() => setI(last ? null : i! + 1)}
              >
                {last ? 'Done' : 'Next'}
              </button>
            </div>
          </DialogContent>
        </Dialog>
      )}
    </>
  )
}

const NEED = { required: 'Required', optional: 'Optional', no: 'Leave off' } as const
const TAG = { required: 'required', optional: 'optional', no: 'off' } as const

function PermRow({
  p,
  why = p.why,
  miss,
}: {
  p: Channel['permissions'][number]
  why?: string
  miss?: string
}) {
  return (
    <li className="perm">
      <span className={`ptag ptag-${TAG[p.need]}`}>{NEED[p.need]}</span>
      <div className="perm-b">
        <code>{p.label}</code>
        <span className="muted small">{why}</span>
        {miss && <span className="perm-miss">{miss}</span>}
      </div>
    </li>
  )
}

/** What to allow on the platform's side: required for posting, optional per feature, and what to leave off. */
function Perms({ c, onReconnect }: { c: Channel; onReconnect: () => void }) {
  const { canFull } = useApp()
  if (!c.permissions.length) return null
  const setFeature = (feature: Feature, on: boolean) =>
    act(
      api.channels.setFeature({ id: c.id, feature, on }),
      `${on ? 'Turned on' : 'Turned off'} ${FEATURES[feature].name} for ${c.name}`,
    )
  const row = (p: Channel['permissions'][number]) => (
    <PermRow
      key={p.id}
      p={p}
      miss={p.granted === false ? `${c.platformName} did not grant this.` : undefined}
    />
  )
  const features = Object.keys(c.features) as Feature[]
  const missing =
    c.connected &&
    c.oauth &&
    c.permissions.some(
      (p) => p.granted === false && (p.need === 'required' || (p.feature && c.features[p.feature])),
    )
  return (
    <div className="perms">
      <ul className="perm-list">{c.permissions.filter((p) => p.need === 'required').map(row)}</ul>
      {features.map((f) => (
        <div key={f} className={c.features[f] ? 'perm-group' : 'perm-group perm-group-off'}>
          <div className="perm-feat">
            <span className="grow">{FEATURES[f].label}</span>
            <Switch
              on={!!c.features[f]}
              onChange={(v) => setFeature(f, v)}
              label={`Use ${FEATURES[f].label}`}
              disabled={!canFull}
            />
          </div>
          <ul className="perm-list">{c.permissions.filter((p) => p.feature === f).map(row)}</ul>
          {!c.features[f] && (
            <p className="muted small perm-offn">Off. Wingpost won't ask for these.</p>
          )}
        </div>
      ))}
      {c.permissions.some((p) => p.need === 'no') && (
        <ul className="perm-list">{c.permissions.filter((p) => p.need === 'no').map(row)}</ul>
      )}
      {missing && canFull && (
        <div className="perm-acts">
          <span className="muted small">Reconnect and allow the missing permissions.</span>
          <button type="button" className="btn sm" onClick={onReconnect}>
            Reconnect {c.name}
          </button>
        </div>
      )}
    </div>
  )
}

/** How often Wingpost looks for new replies on this channel. */
function InboxEvery({ c }: { c: Channel }) {
  const { canFull, tz } = useApp()
  const set = (minutes: number) =>
    act(
      api.channels.setInboxEvery({ id: c.id, minutes }),
      minutes ? 'Saved' : `Reply checks for ${c.name} are off`,
    )
  return (
    <div className="cd-inbox">
      <label className="field">
        <span className="flabel">Check for replies</span>
        <select
          className="input"
          value={c.inbox!.every}
          disabled={!canFull}
          onChange={(e) => set(Number(e.target.value))}
        >
          {c.inbox!.choices.map((x) => (
            <option key={x.minutes} value={x.minutes}>
              {x.label}
            </option>
          ))}
        </select>
      </label>
      {c.inbox!.note && (
        <p className="muted small">{c.inbox!.note} You can always check now from the inbox.</p>
      )}
      {c.inbox!.nextAt && <p className="muted small">Next check: {when(c.inbox!.nextAt, tz)}</p>}
    </div>
  )
}
