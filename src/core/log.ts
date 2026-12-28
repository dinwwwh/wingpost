import { appendFileSync, mkdirSync, renameSync, statSync } from 'node:fs'
import { join } from 'node:path'

export type Logger = {
  info(msg: string, extra?: unknown): void
  warn(msg: string, extra?: unknown): void
  error(msg: string, extra?: unknown): void
}

/** A log file this big moves to `<file>.1` (replacing the one before), so logs never fill the disk. */
const MAX_BYTES = 10_000_000

/** An error made by Bun itself has no stack, or one that does not say what went wrong. */
function errorText(e: Error) {
  const stack = e.stack ?? ''
  return stack.includes(e.message) && stack ? stack : `${e}\n${stack}`.trimEnd()
}

/** Logs to stdout and `<dataDir>/logs/<bin>.log`. */
export function createLogger(dataDir: string, file: string, quiet = false): Logger {
  const dir = join(dataDir, 'logs')
  mkdirSync(dir, { recursive: true })
  const path = join(dir, file)
  let size = statSync(path, { throwIfNoEntry: false })?.size ?? 0
  const write = (level: string, msg: string, extra?: unknown) => {
    const line = `${new Date().toISOString()} ${level} ${msg}${extra === undefined ? '' : ' ' + (extra instanceof Error ? errorText(extra) : JSON.stringify(extra))}\n`
    try {
      if (size >= MAX_BYTES) {
        renameSync(path, `${path}.1`)
        size = 0
      }
      appendFileSync(path, line)
      size += Buffer.byteLength(line)
    } catch {}
    if (!quiet) (level === 'ERROR' ? console.error : console.log)(line.trimEnd())
  }
  return {
    info: (m, e) => write('INFO', m, e),
    warn: (m, e) => write('WARN', m, e),
    error: (m, e) => write('ERROR', m, e),
  }
}
