import type { Actor } from '../../core/auth/provider'
import { UserError } from '../../core/errors'
import type { Instance } from '../../core/instance'
import { isTime, validTimeZone } from '../time'
import { forgetAll } from './push'

// The server's own zone, the default until one is picked. Worked out once.
const HOST_TZ = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'

export type General = { workspaceName: string; timezone: string; defaultTime: string }

export function general(inst: Instance): General {
  return {
    workspaceName: inst.settings.get('workspaceName', 'My workspace'),
    timezone: tz(inst),
    defaultTime: inst.settings.get('defaultTime', '09:00'),
  }
}

export function saveGeneral(inst: Instance, g: Partial<General>) {
  if (g.timezone !== undefined && !validTimeZone(g.timezone))
    throw new UserError(`Unknown time zone: ${g.timezone}`)
  if (g.defaultTime !== undefined && !isTime(g.defaultTime))
    throw new UserError('Default time must look like 09:00')
  if (g.workspaceName !== undefined)
    inst.settings.set('workspaceName', g.workspaceName.trim().slice(0, 80) || 'My workspace')
  if (g.timezone !== undefined) inst.settings.set('timezone', g.timezone)
  if (g.defaultTime !== undefined) inst.settings.set('defaultTime', g.defaultTime)
  return general(inst)
}

export const tz = (inst: Instance): string => inst.settings.get('timezone', HOST_TZ)
export const queuePaused = (inst: Instance) => inst.settings.get('queuePaused', false)
export function setQueuePaused(inst: Instance, v: boolean) {
  // Posts that came due while paused go out on resume, however late: see publisher.missed.
  if (v && !queuePaused(inst)) inst.settings.set('queuePausedAt', inst.now().getTime())
  if (!v) inst.settings.set('queueResumedAt', inst.now().getTime())
  inst.settings.set('queuePaused', v)
}
export const setupDone = (inst: Instance) => inst.settings.get('setupDone', false)

/**
 * Saves the public URL and logs it when it changes (or is confirmed for the first time). At another
 * host or path phones turn notifications on again: to the browser it is another app.
 */
export function setPublicUrl(inst: Instance, actor: Actor | null, raw: string): URL {
  const was = inst.baseUrl
  const before = inst.urlSource === 'default' ? '' : was.href
  const u = inst.setPublicUrl(raw)
  const off = u.origin + u.pathname !== was.origin + was.pathname ? forgetAll(inst) : 0
  if (u.href !== before || off)
    inst.audit.add(
      actor,
      'settings.url',
      `Changed the public URL to ${u}${off ? `. ${off === 1 ? 'One device turns' : `${off} devices turn`} notifications on again there.` : ''}`,
    )
  return u
}
