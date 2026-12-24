import { existsSync, mkdirSync, readdirSync, renameSync, rmSync, statSync } from 'node:fs'
import { join, relative, resolve, sep } from 'node:path'

/** Local file storage inside `<dataDir>/media`. Paths never escape that folder. */
export class Files {
  readonly root: string
  constructor(dataDir: string) {
    this.root = resolve(dataDir, 'media')
    mkdirSync(this.root, { recursive: true })
  }
  path(key: string): string {
    const p = resolve(this.root, key)
    if (p !== this.root && !p.startsWith(this.root + sep)) throw new Error('Invalid file key')
    return p
  }
  /** Written whole or not at all: a reader never sees half a file. */
  async put(key: string, data: Blob | ArrayBuffer | Uint8Array | string): Promise<number> {
    const p = this.path(key)
    const part = `${p}.${crypto.randomUUID()}.part`
    mkdirSync(join(p, '..'), { recursive: true })
    try {
      const n = await Bun.write(part, data)
      renameSync(part, p)
      return n
    } finally {
      rmSync(part, { force: true })
    }
  }
  file(key: string) {
    return Bun.file(this.path(key))
  }
  remove(key: string) {
    rmSync(this.path(key), { force: true })
  }
  /** Removes `.part` files a crash left half written or an upload left unfinished (untouched for an hour). */
  sweep() {
    for (const f of listFiles(this.root)) {
      const p = join(this.root, f)
      if (f.endsWith('.part') && Date.now() - statSync(p).mtimeMs > 3600_000)
        rmSync(p, { force: true })
    }
  }
}

/** Every file under `dir`, as paths relative to it with / (tar names always use /). */
export function listFiles(dir: string): string[] {
  if (!existsSync(dir)) return []
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile())
    .map((e) => relative(dir, join(e.parentPath, e.name)).split(sep).join('/'))
}

export const dirSize = (dir: string): number =>
  listFiles(dir).reduce((n, f) => n + statSync(join(dir, f)).size, 0)

/** A path as one shell argument, quoted when it has a space, a quote or another special character. */
export const shellArg = (path: string) =>
  /^[\w./~-]+$/.test(path) ? path : `'${path.replaceAll("'", `'\\''`)}'`
