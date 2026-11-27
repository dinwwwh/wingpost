import { eq } from 'drizzle-orm'

import type { DB } from './db'
import { settings } from './schema'

export class Settings {
  constructor(private db: DB) {}
  get<T>(key: string, fallback: T): T {
    const r = this.db
      .select({ value: settings.value })
      .from(settings)
      .where(eq(settings.key, key))
      .get()
    return r ? (r.value as T) : fallback
  }
  set(key: string, value: unknown) {
    this.db
      .insert(settings)
      .values({ key, value })
      .onConflictDoUpdate({ target: settings.key, set: { value } })
      .run()
  }
  delete(key: string) {
    this.db.delete(settings).where(eq(settings.key, key)).run()
  }
  /** Reads and deletes in one step, so a one-time value (like an OAuth state) works once. */
  take<T>(key: string): T | undefined {
    const r = this.db
      .delete(settings)
      .where(eq(settings.key, key))
      .returning({ value: settings.value })
      .get()
    return r ? (r.value as T) : undefined
  }
}
