import type { Database } from 'bun:sqlite'
import { createDecipheriv } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

import type { Migration } from './db'
// Written by `bun run db:generate` from ./schema.ts. Add each new file here, in order.
import init from './drizzle/0000_init.sql' with { type: 'text' }
import plainSecrets from './drizzle/0001_plain_secrets.sql' with { type: 'text' }
import dropJobLock from './drizzle/0002_drop_job_lock.sql' with { type: 'text' }
import deleteSignedOut from './drizzle/0003_delete_signed_out.sql' with { type: 'text' }
import tokenSession from './drizzle/0004_token_session.sql' with { type: 'text' }
import jobWaits from './drizzle/0005_job_waits.sql' with { type: 'text' }
import storedFiles from './drizzle/0006_stored_files.sql' with { type: 'text' }

export const coreMigrations: Migration[] = [
  { id: 'core:0000_init', up: init },
  { id: 'core:0001_plain_secrets', up: (db) => (unseal(db), db.exec(plainSecrets)) },
  { id: 'core:0002_drop_job_lock', up: dropJobLock },
  { id: 'core:0003_delete_signed_out', up: deleteSignedOut },
  { id: 'core:0004_token_session', up: tokenSession },
  { id: 'core:0005_job_waits', up: jobWaits },
  { id: 'core:0006_stored_files', up: storedFiles },
]

/**
 * Secrets used to be sealed with AES-256-GCM and `secret.key`. They are now plain JSON, so a
 * backup restores everything. Opens each one with the old key; one that can't be opened (no key,
 * or another server's key) was unreadable already and is removed. The Instance moves the key
 * file to backups/ afterwards, for `rollback`.
 */
function unseal(db: Database) {
  // The key in the folder, or the one an earlier upgrade kept (a restored older backup).
  const dir = dirname(db.filename)
  const keys = [join(dir, 'secret.key'), join(dir, 'backups', 'secret.key')]
    .filter((f) => existsSync(f))
    .map((f) => Buffer.from(readFileSync(f, 'utf8').trim(), 'base64'))
  const rows = db
    .query<{ name: string; value: Uint8Array | string }, []>('SELECT name, value FROM secrets')
    .all()
  for (const { name, value } of rows) {
    // Already plain: put in by a rollback or restore that kept today's backup storage.
    if (typeof value === 'string') continue
    let plain: string | null = null
    for (const key of keys) {
      try {
        const b = Buffer.from(value)
        const d = createDecipheriv('aes-256-gcm', key, b.subarray(0, 12))
        d.setAuthTag(b.subarray(12, 28))
        plain = Buffer.concat([d.update(b.subarray(28)), d.final()]).toString('utf8')
        break
      } catch {}
    }
    if (plain === null) db.query('DELETE FROM secrets WHERE name = ?').run(name)
    else db.query('UPDATE secrets SET value = ? WHERE name = ?').run(plain, name)
  }
}
