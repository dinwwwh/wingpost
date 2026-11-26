import { BRAND } from '../../brand'
import type { Instance } from '../../core/instance'
import { AuthExpiredError, platform } from '../platforms'
import { markExpired } from './channels'
import { notify } from './push'

// Background reads (inbox, metrics) must not eat the API budget a creator needs for posting.
// When a platform says "out of credits" (402) or "too many requests" (429), they rest a while.
// A login that no longer works marks the channel "needs reconnecting", so the user sees it and
// background syncs stop calling with it until they reconnect.

const key = (ch: string) => `rest:${ch}`

export const resting = (inst: Instance, ch: string) =>
  inst.settings.get(key(ch), 0) > inst.now().getTime()

export function rest(inst: Instance, ch: string, e: unknown) {
  if (e instanceof AuthExpiredError) {
    // Say so once, before a scheduled post finds out the hard way.
    if (markExpired(inst, ch, e.message)) {
      const name = platform(ch).name
      notify(inst, {
        title: `Reconnect ${name}`,
        body: `${name} signed ${BRAND.name} out. Scheduled posts to ${name} will fail until you reconnect.`,
        url: inst.url(`settings/channels?ch=${ch}`),
        tag: `expired-${ch}`,
      }).catch(() => {})
    }
    return
  }
  const status = (e as any)?.status
  if (status !== 402 && status !== 429) return
  const ms = Math.max(
    Number((e as any)?.retryAfterMs) || 0,
    status === 402 ? 6 * 3600_000 : 15 * 60_000,
  )
  inst.settings.set(key(ch), inst.now().getTime() + ms)
  inst.log.info(`${ch}: background syncs rest for ${Math.round(ms / 60_000)} min (${status})`)
}
