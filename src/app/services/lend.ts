// Threads and Instagram download a post's files. From a server they cannot reach, at home or behind
// a VPN, they get a copy in the backup storage, there for some hours.
import { newToken } from '../../core/auth/tokens'
import { connect, explain, storage } from '../../core/backup'
import type { Instance } from '../../core/instance'
import { send } from '../../core/s3'
import { shift } from '../../core/time'
import { ApiError } from '../platforms'
import { reachable } from '../platforms/meta'
import * as media from './media'

/** Longer than a platform takes with a large video. A later try gets a copy of its own. */
const HOURS = 6
const DAYS = 7

const lends = (inst: Instance) => {
  const st = storage(inst)
  return !!st && reachable(st.endpoint)
}

/** Platforms can download files: from this server, or from the storage. */
export const downloadable = (inst: Instance) => reachable(inst.baseUrl) || lends(inst)

const KEY = 'lend:from'
/** Not reachable, whatever its address looks like: a platform said so in the last days. */
const failedHere = (inst: Instance) => {
  const was = inst.settings.get(KEY, { url: '', at: 0 })
  return was.url === inst.baseUrl.href && was.at > +inst.now() - DAYS * 86400_000
}

/**
 * A platform could not download a file from here, though the address looks public: a firewall, or a
 * sign-in page in front. For some days its files come from the storage. False when that is no help.
 */
export function noDownload(inst: Instance): boolean {
  if (!lends(inst) || failedHere(inst) || !reachable(inst.baseUrl)) return false
  inst.settings.set(KEY, { url: inst.baseUrl.href, at: +inst.now() })
  return true
}

/**
 * A link a platform can download a file from, without signing in. `jpeg`: its JPEG copy, at most so
 * wide. `lasts`: for good, so only from this server.
 */
export async function linkFor(
  inst: Instance,
  key: string,
  jpeg?: number,
  lasts?: boolean,
): Promise<string> {
  if (lasts) return media.publicLink(inst, key, jpeg, 100 * 365)
  if ((reachable(inst.baseUrl) && !failedHere(inst)) || !lends(inst))
    return media.publicLink(inst, key, jpeg)
  const row = media.byKey(inst, key)
  const { file, type } = row ? await media.downloadOf(inst, row, jpeg) : {}
  if (!file) throw new ApiError('The file cannot be read. Add it again.', 400)
  try {
    const { s3, prefix } = connect(inst)
    const as = `${prefix}lent/${newToken()}`
    inst.jobs.enqueue('lent.drop', { as }, { runAt: shift(inst.now(), HOURS * 3600_000) })
    const copy = s3.file(as, { type })
    await send(inst, copy, file.stream(), file.size)
    return copy.presign({ expiresIn: HOURS * 3600 })
  } catch (e) {
    const why = explain(e).message
    // Nothing was posted, and the storage may be back soon.
    throw new ApiError(`The file could not be lent from your backup storage. ${why}`, 503)
  }
}

/** Takes the copy out of the storage again. */
export async function dropLent(inst: Instance, as: string) {
  if (storage(inst)) await connect(inst).s3.delete(as)
}
