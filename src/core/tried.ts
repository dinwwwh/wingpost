// The newest backup, opened now and then to see that it can be restored: nobody should find out
// that it cannot on the day they need it.
import { connect, PASSWORD, savedPassword, status, storage } from './backup'
import { errMsg, UserError } from './errors'
import type { Instance } from './instance'
import { checkBackup, openBackup } from './restore'
import { freeOn } from './running'
import { inStorage, readNeeds } from './stored-files'

const DAY = 24 * 3600_000
/** `fails`: how many times in a row. */
type Tried = { at: number; error: string | null; fails: number }
const saved = (inst: Instance) => inst.settings.get<Tried | null>('backupTried', null)

/** When a backup was last opened, and why it could not be restored, if so. */
export function lastTried(inst: Instance) {
  const t = saved(inst)
  return t && { at: new Date(t.at), error: t.error }
}

/** Opens the newest backup, once a week, or the day after it failed. Null: it is not time, or not possible. */
export async function tryNewest(inst: Instance): Promise<Tried | null> {
  const { last, error } = status(inst)
  const was = saved(inst)
  const now = +inst.now()
  if (was && was.at <= now && now - was.at < (was.fails ? 1 : 7) * DAY) return null
  // Backups that fail are told already.
  const at = storage(inst)
  if (!at || !last || error) return null
  // Its password is not the one saved here any more.
  const since = inst.secrets.updatedAt(PASSWORD)
  if (last.name.endsWith('.age') && !(savedPassword(inst) && since && since <= last.at)) return null
  // It is fetched, and its database taken out: never so much that posts have no room.
  const free = freeOn(inst.dataDir)
  if (free !== null && free < 2 * last.size + 500_000_000) return null
  const wrong = await open(inst, last.name).then(
    () => null,
    (e) => errMsg(e).replace(' Nothing was changed.', ''),
  )
  // Another storage meanwhile: this says nothing about it.
  if (JSON.stringify(storage(inst)) !== JSON.stringify(at)) return null
  const tried = { at: now, error: wrong, fails: wrong ? (was?.fails ?? 0) + 1 : 0 }
  inst.settings.set('backupTried', tried)
  return tried
}

async function open(inst: Instance, name: string) {
  const b = await openBackup(
    inst.dataDir,
    { name },
    { here: () => inst, locked: 'It does not open with the backup password.' },
  )
  try {
    checkBackup(inst.dataDir, b.file, inst.migrationIds, name)
    const there = await inStorage(inst, connect(inst))
    const gone = readNeeds(b.file).files.filter((f) => !there.has(f.as)).length
    if (gone)
      throw new UserError(
        gone === 1
          ? 'A photo or video it needs is not in the storage any more. The next backup sends it again.'
          : `${gone} photos and videos it needs are not in the storage any more. The next backup sends them again.`,
      )
  } finally {
    b.done()
  }
}
