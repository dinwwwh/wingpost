import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { existsSync, readFileSync, writeFileSync, chmodSync } from "node:fs";
import { join } from "node:path";
import type { Database } from "bun:sqlite";

/** Loads the 32-byte key from `<dataDir>/secret.key`, creating it on first run. */
export function loadKey(dataDir: string, override?: string): Buffer {
  if (override) {
    const k = Buffer.from(override, "base64");
    if (k.length !== 32) throw new Error("Secret key must be 32 bytes, base64 encoded");
    return k;
  }
  const file = join(dataDir, "secret.key");
  if (!existsSync(file)) {
    writeFileSync(file, randomBytes(32).toString("base64") + "\n", { mode: 0o600 });
    try { chmodSync(file, 0o600); } catch {}
  }
  const k = Buffer.from(readFileSync(file, "utf8").trim(), "base64");
  if (k.length !== 32) throw new Error(`${file} is not a valid 32-byte key`);
  return k;
}

export function encrypt(key: Buffer, plain: string): Buffer {
  const iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", key, iv);
  const body = Buffer.concat([c.update(plain, "utf8"), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), body]);
}

export function decrypt(key: Buffer, blob: Uint8Array): string {
  const b = Buffer.from(blob);
  const d = createDecipheriv("aes-256-gcm", key, b.subarray(0, 12));
  d.setAuthTag(b.subarray(12, 28));
  return Buffer.concat([d.update(b.subarray(28)), d.final()]).toString("utf8");
}

/**
 * Encrypted key/value store in the instance database. Values are for server-side use only:
 * no API may return them to a client (see channels.describe).
 */
export class Secrets {
  constructor(private db: Database, private key: Buffer) {}
  set(name: string, value: unknown) {
    this.db.query("INSERT INTO secrets (name, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(name) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at")
      .run(name, encrypt(this.key, JSON.stringify(value)), Date.now());
  }
  get<T = unknown>(name: string): T | undefined {
    const row = this.db.query<{ value: Uint8Array }, [string]>("SELECT value FROM secrets WHERE name = ?").get(name);
    return row ? (JSON.parse(decrypt(this.key, row.value)) as T) : undefined;
  }
  updatedAt(name: string): number | null {
    return this.db.query<{ updated_at: number }, [string]>("SELECT updated_at FROM secrets WHERE name = ?").get(name)?.updated_at ?? null;
  }
  delete(name: string) { this.db.query("DELETE FROM secrets WHERE name = ?").run(name); }
}
