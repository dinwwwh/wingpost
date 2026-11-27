import { existsSync, mkdirSync, readdirSync, rmSync, statSync } from 'node:fs'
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
  async put(key: string, data: Blob | ArrayBuffer | Uint8Array | string): Promise<number> {
    const p = this.path(key)
    mkdirSync(join(p, '..'), { recursive: true })
    return Bun.write(p, data as any)
  }
  file(key: string) {
    return Bun.file(this.path(key))
  }
  remove(key: string) {
    rmSync(this.path(key), { force: true })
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
