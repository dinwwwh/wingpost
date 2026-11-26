import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { BRAND } from "../brand";
import { openDatabase } from "./db";
import type { Instance } from "./instance";
import { readTar, writeTar, type TarEntry } from "./tar";

export type BackupInfo = { name: string; size: number; createdAt: number; kind: "auto" | "manual" };

const stamp = (t: number) => new Date(t).toISOString().slice(0, 16).replace(/[-:]/g, "").replace("T", "-");

function walk(dir: string, base: string, out: string[] = []): string[] {
  if (!existsSync(dir)) return out;
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) walk(p, base, out); else out.push(relative(base, p));
  }
  return out;
}

/** Writes `<dataDir>/backups/<bin>-<stamp>[-auto].tar` with the database, key and media. */
export function createBackup(inst: Instance, kind: "auto" | "manual" = "manual"): BackupInfo {
  const t = inst.now();
  const name = `${BRAND.bin}-${stamp(t)}${kind === "auto" ? "-auto" : ""}.tar`;
  const tmp = join(inst.dataDir, "backups", `.tmp-${t}.sqlite`);
  inst.sqlite.query("VACUUM INTO ?").run(tmp);
  const entries: TarEntry[] = [{ name: BRAND.dbFile, data: readFileSync(tmp) }];
  rmSync(tmp, { force: true });
  const key = join(inst.dataDir, "secret.key");
  if (existsSync(key)) entries.push({ name: "secret.key", data: readFileSync(key) });
  for (const f of walk(inst.files.root, inst.dataDir)) entries.push({ name: f, data: readFileSync(join(inst.dataDir, f)) });
  const file = join(inst.dataDir, "backups", name);
  writeFileSync(file, writeTar(entries));
  pruneBackups(inst.dataDir, 14);
  return { name, size: statSync(file).size, createdAt: t, kind };
}

export function listBackups(dataDir: string): BackupInfo[] {
  const dir = join(dataDir, "backups");
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter((f) => f.endsWith(".tar")).map((name) => {
    const s = statSync(join(dir, name));
    return { name, size: s.size, createdAt: s.mtimeMs, kind: name.includes("-auto") ? "auto" as const : "manual" as const };
  }).sort((a, b) => b.createdAt - a.createdAt);
}

function pruneBackups(dataDir: string, keepAuto: number) {
  const autos = listBackups(dataDir).filter((b) => b.kind === "auto");
  for (const b of autos.slice(keepAuto)) rmSync(join(dataDir, "backups", b.name), { force: true });
}

/** Replaces the data folder contents with a backup. Run only while the server is stopped. */
export function restoreBackup(dataDir: string, file: string) {
  const entries = readTar(new Uint8Array(readFileSync(file)));
  if (!entries.some((e) => e.name === BRAND.dbFile)) throw new Error(`${file} does not contain ${BRAND.dbFile}`);
  for (const f of [BRAND.dbFile, `${BRAND.dbFile}-wal`, `${BRAND.dbFile}-shm`]) rmSync(join(dataDir, f), { force: true });
  rmSync(join(dataDir, "media"), { recursive: true, force: true });
  for (const e of entries) {
    if (e.name.includes("..")) continue;
    const p = join(dataDir, e.name);
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, e.data);
  }
  openDatabase(join(dataDir, BRAND.dbFile)).close();
}
