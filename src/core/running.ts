import { rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { BRAND } from '../brand'

const FILE = `${BRAND.bin}.running`
const EVERY_MS = 5000

/** While the server runs it touches this file, so commands that replace the database can refuse. Returns the clean-up. */
export function markRunning(dataDir: string): () => void {
  const f = join(dataDir, FILE)
  const touch = () => writeFileSync(f, String(process.pid))
  touch()
  const timer = setInterval(touch, EVERY_MS)
  return () => {
    clearInterval(timer)
    rmSync(f, { force: true })
  }
}

/** Throws when a server is using the data folder (it touched the file in the last 15 seconds). */
export function mustBeStopped(dataDir: string) {
  const at = statSync(join(dataDir, FILE), { throwIfNoEntry: false })?.mtimeMs
  if (at && Date.now() - at < 3 * EVERY_MS)
    throw new Error(
      `${BRAND.name} is running on ${dataDir}. Stop it first (docker stop ${BRAND.bin}), then run this again. If it is stopped, wait 15 seconds.`,
    )
}
