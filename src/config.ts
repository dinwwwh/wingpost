import { resolve } from 'node:path'

/** Where everything lives when no `--data` is given (/data in Docker). */
export const DEFAULT_DATA = './data'

type Config = {
  dataDir: string
  port: number
  host: string
}

/** Reads `--data`, `--port` and `--host`. The public URL is saved in the app (or with `wingpost url`). */
export function readConfig(flags: Record<string, string | boolean | undefined>): Config {
  const port = Number(flags.port ?? 8080)
  const host = String(flags.host ?? '0.0.0.0')
  const dataDir = resolve(String(flags.data ?? DEFAULT_DATA))
  return { dataDir, port, host }
}
