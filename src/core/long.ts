import { newId } from './auth/tokens'
import { UserError } from './errors'
import type { Instance } from './instance'

const going = new WeakMap<Instance, Map<string, Promise<unknown>>>()

/**
 * Work that can take minutes, such as a large backup. A proxy gives up on an answer after a minute
 * (nginx) or two (Cloudflare), so one that takes longer is `{ wait }`: the caller asks again with
 * it until the work is done (`whole` in the web app).
 */
export async function longWork<T>(
  inst: Instance,
  wait: string | undefined,
  start: () => Promise<T>,
): Promise<T | { wait: string }> {
  let all = going.get(inst)
  if (!all) going.set(inst, (all = new Map()))
  const work = wait ? (all.get(wait) as Promise<T> | undefined) : start()
  if (!work) throw new UserError('A restart of the server cut this off. Try again.')
  const id = wait ?? newId()
  all.set(id, work)
  const late = { wait: id }
  try {
    const r = await Promise.race([work, Bun.sleep(inst.answerWithinMs).then(() => late)])
    if (r !== late) all.delete(id)
    return r
  } catch (e) {
    all.delete(id)
    throw e
  }
}
