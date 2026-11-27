import { eq } from 'drizzle-orm'

import type { DB } from './db'
import { secrets } from './schema'

/**
 * Write-only key/value store in the instance database (platform keys, tokens, the backup
 * password). Values are for server-side use only: no API may return them to a client (see
 * channels.describe). They are stored as plain JSON; the data folder is readable only by its
 * owner, and a backup password protects backups.
 */
export class Secrets {
  constructor(private db: DB) {}
  set(name: string, value: unknown) {
    const row = { name, value, updatedAt: new Date() }
    this.db
      .insert(secrets)
      .values(row)
      .onConflictDoUpdate({ target: secrets.name, set: { value, updatedAt: row.updatedAt } })
      .run()
  }
  get<T = unknown>(name: string): T | undefined {
    const row = this.db
      .select({ value: secrets.value })
      .from(secrets)
      .where(eq(secrets.name, name))
      .get()
    return row ? (row.value as T) : undefined
  }
  updatedAt(name: string): Date | null {
    return (
      this.db
        .select({ updatedAt: secrets.updatedAt })
        .from(secrets)
        .where(eq(secrets.name, name))
        .get()?.updatedAt ?? null
    )
  }
  delete(name: string) {
    this.db.delete(secrets).where(eq(secrets.name, name)).run()
  }
}
