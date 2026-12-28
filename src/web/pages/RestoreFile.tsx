import * as React from 'react'

import { MAX_UPLOAD } from '../../app/platforms/count'
import { api, errMsg, whole } from '../lib'
import { Icon, toastError } from '../ui'
import { sendPieces } from '../uploads'

/** For a backup that the password saved here does not open. */
export const BackupPassword = (p: { value: string; onChange: (v: string) => void }) => (
  <label className="field bk-pass">
    <span className="flabel">Its backup password</span>
    <input
      className="input mono"
      type="password"
      autoComplete="off"
      autoFocus
      value={p.value}
      onChange={(e) => p.onChange(e.target.value)}
    />
  </label>
)

/** Restores a backup that was downloaded, here or on another server. */
export function RestoreFile({
  busy,
  one,
  onRestart,
}: {
  /** A restore is on its way, of this file or of a stored backup: one at a time. */
  busy: boolean
  one: (f: () => Promise<unknown>) => Promise<void>
  onRestart: () => void
}) {
  const input = React.useRef<HTMLInputElement>(null)
  const [file, setFile] = React.useState<{ f: File; locked: boolean } | null>(null)
  const [password, setPassword] = React.useState('')
  /** How much of it is there; null while it is not being restored. */
  const [part, setPart] = React.useState<number | null>(null)
  // The id it was sent under: after a wrong password it does not go up again.
  const sent = React.useRef('')
  const stop = React.useRef<AbortController>(null)
  React.useEffect(() => () => stop.current?.abort(), [])
  // Sent here for this (`?restore`): the button is far down the page.
  const button = React.useRef<HTMLButtonElement>(null)
  React.useEffect(() => {
    if (!new URLSearchParams(location.search).has('restore')) return
    button.current?.scrollIntoView({ block: 'center' })
    button.current?.focus({ preventScroll: true })
  }, [])

  const pick = async (f: File) => {
    sent.current = ''
    setPassword('')
    if (f.size > MAX_UPLOAD) {
      toastError(new Error(`${f.name} is larger than 8 GB. Restore it on the command line.`))
      return
    }
    try {
      setFile({ f, locked: (await f.slice(0, 18).text()) === 'age-encryption.org' })
    } catch {
      toastError(new Error(`${f.name} cannot be read.`))
    }
  }
  const restore = (f: File) =>
    one(async () => {
      const { signal } = (stop.current = new AbortController())
      setPart(sent.current ? 1 : 0)
      try {
        sent.current ||= await sendPieces(f, signal, setPart)
        await whole((wait) =>
          api.backup.restore({ name: f.name, sent: sent.current, password, wait }),
        )
        setFile(null)
        onRestart()
      } catch (e) {
        if (!signal.aborted) toastError(e)
        // The server keeps it only while a password is missing.
        if (!/password/.test(errMsg(e))) sent.current = ''
      }
      setPart(null)
    })

  return (
    <>
      <input
        ref={input}
        type="file"
        accept=".tar,.age"
        hidden
        aria-label="Backup file"
        onChange={(e) => {
          const f = e.target.files?.[0]
          // The same file can be picked again.
          e.target.value = ''
          if (f) void pick(f)
        }}
      />
      {file ? (
        <form
          className="bk-file"
          onSubmit={(e) => {
            e.preventDefault()
            void restore(file.f)
          }}
        >
          <b className="bk-name">{file.f.name}</b>
          <span className="fhelp">
            Replaces all data here with this backup, then Wingpost restarts with the queue paused.
            If another server runs with the same data, stop it first, or both send your posts.
          </span>
          {file.locked && <BackupPassword value={password} onChange={setPassword} />}
          <div className="row">
            <button type="submit" className="btn sm bk-danger" disabled={busy}>
              {part === null
                ? 'Restore this file'
                : part < 1
                  ? `Sending… ${Math.floor(part * 100)}%`
                  : 'Checking the backup…'}
            </button>
            {(part === null || part < 1) && (
              <button
                type="button"
                className="btn sm"
                onClick={() => {
                  stop.current?.abort()
                  setFile(null)
                }}
              >
                Cancel
              </button>
            )}
          </div>
        </form>
      ) : (
        <button
          ref={button}
          type="button"
          className="btn sm"
          onClick={() => input.current?.click()}
        >
          <Icon n="upload" /> Restore a file
        </button>
      )}
    </>
  )
}
