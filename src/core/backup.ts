import { existsSync, mkdirSync, readdirSync, renameSync, rmSync, statSync } from 'node:fs'
import { dirname, join, relative, sep } from 'node:path'

import { BRAND } from '../brand'
import { openDatabase } from './db'
import type { Instance } from './instance'
import { extractTo, indexTar, type TarSource, tarStream } from './tar'

export type BackupInfo = { name: string; size: number; createdAt: Date; kind: 'auto' | 'manual' }

const stamp = (t: Date) => t.toISOString().slice(0, 16).replace(/[-:]/g, '').replace('T', '-')

function walk(dir: string, base: string, out: string[] = []): string[] {
  if (!existsSync(dir)) return out
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name)
    if (e.isDirectory()) walk(p, base, out)
    else out.push(relative(base, p).split(sep).join('/')) // tar names always use /
  }
  return out
}

/** Writes `<dataDir>/backups/<bin>-<stamp>[-auto].tar` with the database, key and media. */
export async function createBackup(
  inst: Instance,
  kind: 'auto' | 'manual' = 'manual',
): Promise<BackupInfo> {
  const t = inst.now()
  const dir = join(inst.dataDir, 'backups')
  const base = `${BRAND.bin}-${stamp(t)}`
  const suffix = kind === 'auto' ? '-auto.tar' : '.tar'
  let name = `${base}${suffix}`
  const id = Bun.randomUUIDv7()
  const snap = join(dir, `.tmp-${id}.sqlite`)
  const part = join(dir, `.tmp-${id}.tar`)
  inst.sqlite.query('VACUUM INTO ?').run(snap)
  try {
    const entries: TarSource[] = [{ name: BRAND.dbFile, file: snap }]
    const key = join(inst.dataDir, 'secret.key')
    if (existsSync(key)) entries.push({ name: 'secret.key', file: key })
    for (const f of walk(inst.files.root, inst.dataDir))
      entries.push({ name: f, file: join(inst.dataDir, f) })
    // Written beside the others and renamed when complete, so a half-written file never shows up as a backup.
    await Bun.write(part, new Response(tarStream(entries)))
    // A second backup in the same minute gets -2, -3, ... instead of replacing the first.
    for (let i = 2; existsSync(join(dir, name)); i++) name = `${base}-${i}${suffix}`
    renameSync(part, join(dir, name))
  } finally {
    rmSync(snap, { force: true })
    rmSync(part, { force: true })
  }
  pruneBackups(inst.dataDir, 14)
  return { name, size: statSync(join(dir, name)).size, createdAt: t, kind }
}

export function listBackups(dataDir: string): BackupInfo[] {
  const dir = join(dataDir, 'backups')
  if (!existsSync(dir)) return []
  return readdirSync(dir)
    .filter((f) => f.endsWith('.tar'))
    .map((name) => {
      const s = statSync(join(dir, name))
      return {
        name,
        size: s.size,
        createdAt: s.mtime,
        kind: name.includes('-auto') ? ('auto' as const) : ('manual' as const),
      }
    })
    .toSorted((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
}

function pruneBackups(dataDir: string, keepAuto: number) {
  const autos = listBackups(dataDir).filter((b) => b.kind === 'auto')
  for (const b of autos.slice(keepAuto)) rmSync(join(dataDir, 'backups', b.name), { force: true })
}

/** What a backup may put back: the database, the key, and media files. Nothing else, nothing outside the folder. */
function restorable(name: string): boolean {
  if (
    name.startsWith('/') ||
    name.includes('\\') ||
    name.split('/').some((p) => p === '..' || p === '')
  )
    return false
  return name === BRAND.dbFile || name === 'secret.key' || name.startsWith('media/')
}

/**
 * Replaces the data folder contents with a backup. Run only while the server is stopped.
 * The backup's database is checked before anything is touched, and the current database is
 * kept as backups/pre-restore-<time>.sqlite.
 */
export function restoreBackup(dataDir: string, file: string): { kept: string | null } {
  let entries
  try {
    entries = indexTar(file).filter((e) => restorable(e.name))
  } catch {
    throw new Error(`${file} is not a ${BRAND.name} backup or is damaged. Nothing was changed.`)
  }
  const dbEntry = entries.find((e) => e.name === BRAND.dbFile)
  if (!dbEntry) throw new Error(`${file} does not contain ${BRAND.dbFile}`)
  mkdirSync(join(dataDir, 'backups'), { recursive: true })
  const t = Date.now()
  const check = join(dataDir, 'backups', `.restore-${t}.sqlite`)
  try {
    extractTo(file, dbEntry, check)
    const db = openDatabase(check)
    try {
      const ok =
        db.query<{ quick_check: string }, []>('PRAGMA quick_check').get()?.quick_check === 'ok'
      const ours = !!db
        .query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = '_migrations'")
        .get()
      if (!ok || !ours) throw new Error('bad')
    } finally {
      db.close()
    }
  } catch {
    throw new Error(`${file} is not a ${BRAND.name} backup or is damaged. Nothing was changed.`)
  } finally {
    for (const f of [check, `${check}-wal`, `${check}-shm`]) rmSync(f, { force: true })
  }

  let kept: string | null = null
  const current = join(dataDir, BRAND.dbFile)
  if (existsSync(current)) {
    kept = join(dataDir, 'backups', `pre-restore-${t}.sqlite`)
    const db = openDatabase(current)
    try {
      db.query('VACUUM INTO ?').run(kept)
    } finally {
      db.close()
    }
  }
  for (const f of [BRAND.dbFile, `${BRAND.dbFile}-wal`, `${BRAND.dbFile}-shm`])
    rmSync(join(dataDir, f), { force: true })
  rmSync(join(dataDir, 'media'), { recursive: true, force: true })
  for (const e of entries) {
    const p = join(dataDir, e.name)
    mkdirSync(dirname(p), { recursive: true })
    extractTo(file, e, p, e.name === 'secret.key' ? 0o600 : undefined)
  }
  openDatabase(current).close()
  return { kept }
}
