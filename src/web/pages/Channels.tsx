import { useQuery } from '@tanstack/react-query'
import { Dialog, DialogBackdrop, DialogContent, DialogTitle } from '@ui-sdk/react/dialog'
import * as React from 'react'

import { useApp } from '../ctx'
import { api, type Channel, errMsg, orpc, refresh } from '../lib'
import { CopyButton, Icon, StatusChip, Switch, Tile, toast, toastError } from '../ui'

/** The channel list + detail used by Setup and Settings › Channels. */
export function ChannelsPanel() {
  const { canFull } = useApp()
  const q = useQuery(orpc.channels.list.queryOptions())
  const params = new URLSearchParams(location.search)
  const [sel, setSel] = React.useState(params.get('ch') ?? 'x')
  React.useEffect(() => {
    if (params.get('connected'))
      toast(`${q.data?.find((c) => c.id === params.get('ch'))?.name ?? 'Channel'} connected`)
    if (params.get('error')) toastError(params.get('error'))
    if (params.get('ch')) history.replaceState(null, '', location.pathname)
  }, [])
  const list = q.data ?? []
  const cur = list.find((c) => c.id === sel) ?? list[0]
  const toggle = async (c: Channel, on: boolean) => {
    try {
      await api.channels.setEnabled({ id: c.id, enabled: on })
      setSel(c.id)
      await refresh()
    } catch (e) {
      toastError(e)
    }
  }
  if (!cur) return null
  return (
    <div className="chan">
      <div className="chan-list">
        {list.map((c) => (
          <div key={c.id} className={c.id === cur.id ? 'prow prow-on' : 'prow'}>
            <button type="button" className="prow-main" onClick={() => setSel(c.id)}>
              <Tile id={c.id} short={c.short} size="sm" />
              <span className="prow-name">{c.name}</span>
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
      </div>
      <Detail key={cur.id} c={cur} onToggle={(v) => toggle(cur, v)} />
    </div>
  )
}

function Detail({ c, onToggle }: { c: Channel; onToggle: (v: boolean) => void }) {
  const { canFull } = useApp()
  const [vals, setVals] = React.useState<Record<string, string>>(() =>
    Object.fromEntries(c.fields.map((f) => [f.key, f.secret ? '' : (f.value ?? '')])),
  )
  const [busy, setBusy] = React.useState(false)
  const [note, setNote] = React.useState<{ ok: boolean; text: string } | null>(
    c.status === 'ok' && c.account
      ? {
          ok: true,
          text: `Connected as ${c.account.name}${c.account.handle ? ` (${c.account.handle})` : ''}`,
        }
      : null,
  )
  // Changing a plain field clears saved secrets on the server, so they must be pasted again.
  const reenter = c.fields.some((f) => !f.secret && vals[f.key] !== (f.value ?? ''))
  const saved = (f: Channel['fields'][number]) => f.set && !(f.secret && reenter)
  const missing = c.fields.some((f) => !f.optional && !saved(f) && !vals[f.key]?.trim())
  const dirty = c.fields.some((f) => (f.secret ? !!vals[f.key] : vals[f.key] !== (f.value ?? '')))
  const needsOAuth = c.oauth && !c.connected

  async function save() {
    if (dirty) {
      await api.channels.saveKeys({ id: c.id, keys: vals })
      setVals((v) =>
        Object.fromEntries(
          Object.entries(v).map(([k, x]) => [
            k,
            c.fields.find((f) => f.key === k)?.secret ? '' : x,
          ]),
        ),
      )
    }
  }
  async function run() {
    setBusy(true)
    setNote(null)
    try {
      await save()
      if (needsOAuth) {
        const { url } = await api.channels.connect({ id: c.id })
        location.href = url
        return
      }
      const r = await api.channels.test({ id: c.id })
      setNote(
        r.ok
          ? {
              ok: true,
              text: `Connected as ${r.account.name}${r.account.handle ? ` (${r.account.handle})` : ''}`,
            }
          : { ok: false, text: (r as any).error ?? 'The test failed.' },
      )
    } catch (e) {
      setNote({ ok: false, text: errMsg(e) })
    }
    setBusy(false)
    void refresh()
  }
  async function reconnect() {
    try {
      const { url } = await api.channels.connect({ id: c.id })
      location.href = url
    } catch (e) {
      toastError(e)
    }
  }
  async function disconnect() {
    try {
      await api.channels.disconnect({ id: c.id })
      setNote(null)
      void refresh()
      toast(`${c.name} disconnected`)
    } catch (e) {
      toastError(e)
    }
  }

  const label = busy
    ? 'Testing…'
    : needsOAuth
      ? `Save and connect ${c.name}`
      : dirty
        ? 'Save and test'
        : 'Test connection'
  return (
    <div className="chan-detail">
      <div className="cd-head">
        <Tile id={c.id} short={c.short} />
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
              <div className="stp-t">
                {c.oauth || c.id === 'x' ? 'Create an app' : 'Get an app password'}
              </div>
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
              <div className="fields">
                {c.fields.map((f) => (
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
                {needsOAuth ? `Connect ${c.name}` : 'Test the connection'}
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
                {c.connected && c.oauth && canFull && (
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
    </div>
  )
}

/** Which of the login's accounts (Facebook Pages) posts go to. */
function PostAs({ c }: { c: Channel }) {
  const { canFull } = useApp()
  const [busy, setBusy] = React.useState(false)
  const set = async (accountId: string) => {
    setBusy(true)
    try {
      const ch = await api.channels.choose({ id: c.id, accountId })
      await refresh()
      toast(`${c.name} posts as ${ch.account?.name}`)
    } catch (e) {
      toastError(e)
    }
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
              <Tile id={c.id} short={c.short} />
              <div className="grow">
                <DialogTitle>Set up {c.name} for Wingpost</DialogTitle>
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
                      <li key={p.id} className="perm">
                        <span className={`ptag ptag-${TAG[p.need]}`}>{NEED[p.need]}</span>
                        <div className="perm-b">
                          <code>{p.label}</code>
                          <span className="muted small">
                            {p.feature ? `${FEATURE[p.feature]}. ` : ''}
                            {p.why}
                          </span>
                        </div>
                      </li>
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
const FEATURE = {
  inbox: 'Inbox: read and reply to comments',
  analytics: 'Analytics: reach and clicks',
} as const

/** What to allow on the platform's side: required for posting, optional per feature, and what to leave off. */
function Perms({ c, onReconnect }: { c: Channel; onReconnect: () => void }) {
  const { canFull } = useApp()
  if (!c.permissions.length) return null
  const setFeature = async (feature: 'inbox' | 'analytics', on: boolean) => {
    try {
      await api.channels.setFeature({ id: c.id, feature, on })
      await refresh()
      toast(
        `${on ? 'Turned on' : 'Turned off'} ${feature === 'inbox' ? 'the inbox' : 'analytics'} for ${c.name}`,
      )
    } catch (e) {
      toastError(e)
    }
  }
  const row = (p: Channel['permissions'][number]) => (
    <li key={p.id} className="perm">
      <span className={`ptag ptag-${TAG[p.need]}`}>{NEED[p.need]}</span>
      <div className="perm-b">
        <code>{p.label}</code>
        <span className="muted small">{p.why}</span>
        {p.granted === false && <span className="perm-miss">{c.name} did not grant this.</span>}
      </div>
    </li>
  )
  const features = Object.keys(c.features) as ('inbox' | 'analytics')[]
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
            <span className="grow">{FEATURE[f]}</span>
            <Switch
              on={!!c.features[f]}
              onChange={(v) => setFeature(f, v)}
              label={`Use ${FEATURE[f]}`}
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

const EVERY = [
  [0, 'Off'],
  [5, 'Every 5 minutes'],
  [15, 'Every 15 minutes'],
  [30, 'Every 30 minutes'],
  [60, 'Every hour'],
  [180, 'Every 3 hours'],
  [720, 'Every 12 hours'],
  [1440, 'Once a day'],
] as const

/** How often Wingpost looks for new replies on this channel. */
function InboxEvery({ c }: { c: Channel }) {
  const { canFull } = useApp()
  const set = async (minutes: number) => {
    try {
      await api.channels.setInboxEvery({ id: c.id, minutes })
      await refresh()
      toast(minutes ? 'Saved' : `Reply checks for ${c.name} are off`)
    } catch (e) {
      toastError(e)
    }
  }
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
          {EVERY.map(([m, t]) => (
            <option key={m} value={m}>
              {t}
            </option>
          ))}
        </select>
      </label>
      {c.inbox!.note && (
        <p className="muted small">{c.inbox!.note} You can always check now from the inbox.</p>
      )}
    </div>
  )
}
