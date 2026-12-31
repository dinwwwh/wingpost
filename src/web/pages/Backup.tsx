import { useQuery } from '@tanstack/react-query'
import * as React from 'react'

import { BRAND } from '../../brand'
import type { Schedule } from '../../core/backup'
import { useApp } from '../ctx'
import {
  ago,
  api,
  bytes,
  errMsg,
  orpc,
  shortDate,
  unreachable,
  url,
  when,
  whenInText,
  whole,
} from '../lib'
import { act, CmdLine, ConfirmButton, Icon, Switch, toastError, useOneAtATime } from '../ui'
import { BackupPassword, RestoreFile } from './RestoreFile'

const EVERY = [
  [6, 'Every 6 hours'],
  [12, 'Every 12 hours'],
  [24, 'Every day'],
  [168, 'Every week'],
  [0, 'Only when I click Back up now'],
] as const satisfies readonly (readonly [Schedule['every'], string])[]
const KEEP = [7, 14, 30]

type BackupState = Awaited<ReturnType<typeof api.backup.state>>

/** Settings › Backup: storage, schedule, stored backups and restore. */
export function Backup() {
  const { canFull, state, tz } = useApp()
  // Lists the whole bucket, so it is not refetched on every focus; a change still refreshes it.
  const q = useQuery({
    ...orpc.backup.state.queryOptions(),
    staleTime: 5 * 60_000,
    refetchOnWindowFocus: false,
  })
  const [open, setOpen] = React.useState('')
  // For the open one: null until the password saved here did not open it.
  const [password, setPassword] = React.useState<string | null>(null)
  const [restoring, setRestoring] = React.useState<'' | 'wait' | 'slow'>('')
  // The backup downloads and is checked before the restart: one at a time, and said meanwhile.
  const [fetching, fetch1] = useOneAtATime()
  const [backingUp, setBackingUp] = React.useState(false)
  React.useEffect(() => {
    if (!restoring) return
    // The server restarts with the backup in place: reload once the new one answers. The old one
    // keeps answering while running jobs finish, so it is told apart by its boot id.
    const was = state.boot
    let down = false
    const start = Date.now()
    const check = async () => {
      // Its boot id, null when it answers without one (signed out), or that it did not answer.
      const boot = await api.state().then(
        (s) => s.boot,
        (e) => (unreachable(e) ? 'down' : null),
      )
      if (boot === 'down') down = true
      else if (down || boot !== was) location.reload()
      if (Date.now() - start > 30_000) setRestoring('slow')
    }
    const t = setInterval(() => void check(), 1000)
    return () => clearInterval(t)
  }, [restoring])
  const b = q.data
  // It lists the bucket first, which can take a few seconds.
  if (!b) return <div className="empty">Loading backups…</div>
  const sched = (patch: Partial<BackupState['schedule']>) =>
    act(api.backup.saveSchedule(patch), 'Saved')
  const lastAt = b.last?.at
  const next = b.nextAt
  const nextText = !next
    ? 'Automatic backups are off.'
    : next > new Date()
      ? `Next: ${whenInText(next, tz)}.`
      : 'Next: within the hour.'
  const lastText = !b.storage
    ? 'Set up storage above to back up automatically.'
    : !lastAt
      ? 'No backups yet.'
      : `${b.error ? 'Last good backup' : 'Last backup'}: ${whenInText(lastAt, tz)}. ${nextText}`
  // Restore needs the server stopped, so it runs in a one-off container on the same volume. With
  // `;`, as Windows PowerShell does not know `&&`.
  const image = `${BRAND.image}:${state.version}`
  const newer = state.updates?.newer
  const restoreCmd = (name: string) =>
    `docker stop ${BRAND.bin}; docker run --rm -it -v ${BRAND.bin}:/data ${image} restore ${name}; docker start ${BRAND.bin}`
  return (
    <>
      <Storage b={b} />
      <section className="card">
        <div className="card-h">
          <h3>Backups</h3>
          <p>
            {lastText}
            {b.tried &&
              !b.tried.error &&
              ` Last tested ${whenInText(b.tried.at, tz)}: it can be restored.`}
          </p>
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
                The last backup failed {ago(b.error.at).toLowerCase()}:{' '}
                {b.error.message.replace(/[^.!?]$/, '$&.')} Check the storage above, then back up
                now.
              </span>
            </div>
          )}
          {b.tried?.error && (
            <div className="fail-bar bk-failbar" role="status">
              <Icon n="warn" />
              <span>
                The newest backup failed its test {ago(b.tried.at).toLowerCase()}: {b.tried.error}{' '}
                Back up now: it is tested again within a day.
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
                      aria-label={`Restore ${x.name}`}
                      onClick={() => {
                        setOpen(open === x.name ? '' : x.name)
                        setPassword(x.name.endsWith('.age') && !b.passwordUpdatedAt ? '' : null)
                      }}
                    >
                      Restore
                    </button>
                  )}
                  {open === x.name && (
                    <form
                      className="bk-restore"
                      onSubmit={(e) => {
                        e.preventDefault()
                        void fetch1(async () => {
                          try {
                            await whole((wait) =>
                              api.backup.restore({
                                name: x.name,
                                password: password || undefined,
                                wait,
                              }),
                            )
                            setOpen('')
                            setRestoring('wait')
                          } catch (e) {
                            toastError(e)
                            if (/password/.test(errMsg(e))) setPassword((p) => p ?? '')
                          }
                        })
                      }}
                    >
                      <span className="fhelp">
                        Replaces all data with this backup, then Wingpost restarts with the queue
                        paused. Posts due since the backup are looked for first, so none goes out
                        twice.
                      </span>
                      {password !== null && (
                        <BackupPassword value={password} onChange={setPassword} />
                      )}
                      <div className="row">
                        <button
                          type="submit"
                          className="btn sm bk-danger"
                          disabled={!!restoring || fetching}
                        >
                          {fetching ? 'Getting the backup…' : 'Restore this backup'}
                        </button>
                      </div>
                      <span className="fhelp">Or run it on the server:</span>
                      <CmdLine cmd={restoreCmd(x.name)} />
                    </form>
                  )}
                </div>
              ))}
            </div>
          )}
          {b.storage && !b.backups.length && !b.listError && (
            <p className="muted small">No backups in storage yet.</p>
          )}
          {b.storage && (
            <p className="fhelp">
              Photos and videos are stored once, in <code>media/</code> beside the backups, for as
              long as a backup needs them.
            </p>
          )}
          {canFull && (
            <p className="fhelp">
              Download holds everything in one file. Keep it safe, or restore it on another server.
            </p>
          )}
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
                await act(
                  whole((wait) => api.backup.now({ wait })),
                  'Backed up to S3',
                )
                setBackingUp(false)
              }}
            >
              {backingUp ? 'Backing up…' : 'Back up now'}
            </button>
            {!restoring && (
              <RestoreFile busy={fetching} one={fetch1} onRestart={() => setRestoring('wait')} />
            )}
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
          <div className="row">
            <h3 className="grow">Version</h3>
            {state.updates && (
              <>
                <span className="muted small">Look for new versions</span>
                <Switch
                  on={state.updates.checks}
                  label="Look for new versions"
                  onChange={(on) =>
                    act(
                      api.settings.checkUpdates({ on }),
                      on ? 'You will hear of new versions' : 'You will not hear of new versions',
                    )
                  }
                />
              </>
            )}
          </div>
          <p>
            You run Wingpost {state.version}.{' '}
            {newer && (
              <>
                <b>Wingpost {newer} is out.</b>{' '}
                <a
                  className="link"
                  href={`${BRAND.site}/releases/tag/v${newer}`}
                  target="_blank"
                  rel="noreferrer"
                >
                  See what is new
                </a>
              </>
            )}
            {!newer &&
              state.updates?.checks &&
              'It asks GitHub once a day for a newer one, and says nothing about you.'}
          </p>
          <p>
            It is free software under the AGPL 3.0:{' '}
            <a
              className="link"
              href={`${BRAND.site}/tree/v${state.version}`}
              target="_blank"
              rel="noreferrer"
            >
              its source
            </a>{' '}
            and{' '}
            <a className="link" href={url('licences.txt')} target="_blank" rel="noreferrer">
              the licences of what it is built with
            </a>
            .
          </p>
        </div>
        <div className="card-b">
          <CmdLine cmd="docker compose pull; docker compose up -d" />
          <span className="fhelp">
            With Compose: change the image tag in <code>compose.yaml</code>
            {newer && ` to ${newer}`}, then run this.
          </span>
          <CmdLine cmd={`docker stop ${BRAND.bin}; docker rm ${BRAND.bin}`} />
          <span className="fhelp">
            With <code>docker run</code>: run this, then your <code>docker run</code> command with
            the new tag{newer && ` (${newer})`}. Either way, Wingpost keeps a safety copy in{' '}
            <code>backups/</code> before it updates the database. To go back, see{' '}
            <a href={`${BRAND.docs}/server.md#roll-back`} target="_blank" rel="noreferrer">
              Roll back
            </a>
            .
          </span>
        </div>
      </section>
    </>
  )
}

const S3_FIELDS = [
  ['endpoint', 'Endpoint', 'https://…', false],
  ['bucket', 'Bucket', 'my-backups', false],
  ['region', 'Region', 'From the endpoint', true],
  ['prefix', 'Folder', 'wingpost/', true],
  ['accessKeyId', 'Access key ID', '', false],
] as const

function Storage({ b }: { b: BackupState }) {
  const { tz, canFull } = useApp()
  // Set up already as this opened: its backups matter more than its keys, which fold away.
  const [settled] = React.useState(!!b.storage)
  const [unfolded, setUnfolded] = React.useState(false)
  const blank = { endpoint: '', bucket: '', region: '', prefix: '', accessKeyId: '' }
  // As opened: only the fields changed here are sent, so a change made elsewhere meanwhile stays.
  const [was, setWas] = React.useState({ ...blank, ...b.storage })
  const [v, setV] = React.useState(was)
  const [sec, setSec] = React.useState({ secretAccessKey: '', password: '' })
  const [edit, setEdit] = React.useState({ secretAccessKey: false, password: false })
  const [test, setTest] = React.useState<{ ok?: boolean; note?: string } | null>(null)
  const testing = !!test && !test.note
  const secrets = [
    ['secretAccessKey', 'Secret access key', 'Paste the secret key', '', b.secretUpdatedAt],
    [
      'password',
      'Backup password (optional)',
      'Pick a password',
      b.passwordUpdatedAt
        ? 'Keep it somewhere safe. Without it, backups can’t be restored.'
        : 'Without one, backups rely on your storage provider’s encryption.',
      b.passwordUpdatedAt,
    ],
  ] as const
  // What is typed; an empty secret keeps the saved one.
  const input = () => ({
    ...Object.fromEntries(Object.entries(v).filter(([k, x]) => x !== was[k as keyof typeof was])),
    secretAccessKey: sec.secretAccessKey || undefined,
    password: sec.password || undefined,
  })
  // Once: a double-click would save twice, and say the password was changed.
  const [saving, one] = useOneAtATime()
  const save = () =>
    one(async () => {
      if (!(await act(api.backup.saveStorage(input()), 'Backup storage saved'))) return
      setWas(v)
      setSec({ secretAccessKey: '', password: '' })
      setEdit({ secretAccessKey: false, password: false })
    })
  const runTest = async () => {
    const mine = {}
    setTest(mine)
    const got = await api.backup.test(input()).then(
      () => ({ ok: true, note: 'Connected. Wingpost can write to this bucket.' }),
      (e) => ({ ok: false, note: errMsg(e) }),
    )
    // A field changed meanwhile: the answer is about what was there before.
    setTest((t) => (t === mine ? got : t))
  }
  const remove = async () => {
    if (
      !(await act(
        api.backup.removeStorage(),
        b.passwordUpdatedAt
          ? 'Storage and its backup password removed. Backups already in the bucket stay there.'
          : 'Storage removed. Backups already in the bucket stay there.',
      ))
    )
      return
    setV(blank)
    setWas(blank)
    setTest(null)
  }
  const [cls, label] = !b.storage
    ? ['st st-off', 'Not set up']
    : b.error
      ? ['st st-need', 'Failing']
      : ['st st-ok', 'Connected']
  const setup = (
    <>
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
                autoCapitalize="off"
                autoCorrect="off"
                spellCheck={false}
                disabled={!canFull}
                form="s3"
                onChange={(e) => {
                  setV({ ...v, [k]: e.target.value })
                  setTest(null)
                }}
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
                    <ConfirmButton
                      className="ghost sm"
                      label="Remove the backup password"
                      again="Click again to remove"
                      onConfirm={() =>
                        void act(
                          api.backup.removePassword(),
                          'Backup password removed. New backups are unencrypted.',
                        )
                      }
                    >
                      Remove
                    </ConfirmButton>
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
                  // Worth keeping in the browser: the password. The key is not.
                  {...(k === 'password'
                    ? { type: 'password', className: 'input mono', autoComplete: 'new-password' }
                    : { className: 'input mono dots', autoComplete: 'off', spellCheck: false })}
                  autoCapitalize="off"
                  autoCorrect="off"
                  value={sec[k]}
                  placeholder={ph}
                  aria-labelledby={`s3-${k}`}
                  disabled={!canFull}
                  form="s3"
                  // Replace pressed: typing goes here, not to the top of the page.
                  autoFocus={edit[k]}
                  onChange={(e) => {
                    setSec({ ...sec, [k]: e.target.value })
                    setTest(null)
                  }}
                />
              )}
              {help && <span className="fhelp">{help}</span>}
            </div>
          ))}
        </div>
        {test?.note && (
          <p className={test.ok ? 'tnote tnote-ok' : 'tnote danger'} role="status">
            {test.note}
          </p>
        )}
      </div>
      {canFull && (
        // The fields join this form by id: Enter in any of them saves.
        <form
          id="s3"
          className="card-f"
          onSubmit={(e) => {
            e.preventDefault()
            void save()
          }}
        >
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
          <button
            type="button"
            className="btn sm"
            disabled={testing}
            onClick={() => void runTest()}
          >
            {testing ? 'Testing…' : 'Test connection'}
          </button>
          <button type="submit" className="btn primary sm" disabled={saving}>
            {saving ? 'Saving…' : 'Save'}
          </button>
        </form>
      )}
    </>
  )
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
        <p>
          If this server has no public address, Instagram and Threads download your photos and
          videos from here too.
        </p>
        {!canFull && (
          <p className="lock-p">
            <Icon n="lock" /> Only a Full session can change backups.
          </p>
        )}
      </div>
      {settled ? (
        <details
          className="cd-setup"
          // Something is wrong with it, or it was removed: the way on is in there.
          open={unfolded || !b.storage || !!b.error}
          onToggle={(e) => setUnfolded(e.currentTarget.open)}
        >
          <summary>
            Setup{' '}
            {b.storage && (
              <span className="muted small">
                {b.storage.bucket} at {b.storage.endpoint.replace(/^https?:\/\//, '')}
              </span>
            )}
          </summary>
          {setup}
        </details>
      ) : (
        setup
      )}
    </section>
  )
}
