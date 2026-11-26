import { appendFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'

export type Logger = {
  info(msg: string, extra?: unknown): void
  warn(msg: string, extra?: unknown): void
  error(msg: string, extra?: unknown): void
}

/** Logs to stdout and `<dataDir>/logs/<bin>.log`. */
export function createLogger(dataDir: string, file: string, quiet = false): Logger {
  const dir = join(dataDir, 'logs')
  mkdirSync(dir, { recursive: true })
  const path = join(dir, file)
  const write = (level: string, msg: string, extra?: unknown) => {
    const line = `${new Date().toISOString()} ${level} ${msg}${extra === undefined ? '' : ' ' + (extra instanceof Error ? (extra.stack ?? extra.message) : JSON.stringify(extra))}`
    try {
      appendFileSync(path, line + '\n')
    } catch {}
    if (!quiet) (level === 'ERROR' ? console.error : console.log)(line)
  }
  return {
    info: (m, e) => write('INFO', m, e),
    warn: (m, e) => write('WARN', m, e),
    error: (m, e) => write('ERROR', m, e),
  }
}
