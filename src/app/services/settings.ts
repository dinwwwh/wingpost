import { UserError } from '../../core/errors'
import type { Instance } from '../../core/instance'
import { isTime, validTimeZone } from '../time'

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
  inst.settings.set('queuePaused', v)
  // Posts held by the pause go out on resume, however late: see publisher.missed.
  if (!v) inst.settings.set('queueResumedAt', inst.now().getTime())
}
export const setupDone = (inst: Instance) => inst.settings.get('setupDone', false)
