import type { Database } from "bun:sqlite";

export class Settings {
  constructor(private db: Database) {}
  get<T>(key: string, fallback: T): T {
    const r = this.db.query<{ value: string }, [string]>("SELECT value FROM settings WHERE key = ?").get(key);
    return r ? (JSON.parse(r.value) as T) : fallback;
  }
  set(key: string, value: unknown) {
    this.db.query("INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(key, JSON.stringify(value));
  }
}
