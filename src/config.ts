import { resolve } from 'node:path'

export type Config = {
  dataDir: string
  port: number
  host: string
}

/** Reads `--data`, `--port` and `--host`. The public URL is saved in the app (or with `wingpost url`). */
export function readConfig(flags: Record<string, string | boolean>): Config {
  const port = Number(flags.port ?? 8080)
  const host = String(flags.host ?? '0.0.0.0')
  const dataDir = resolve(String(flags.data ?? './data'))
  return { dataDir, port, host }
}
