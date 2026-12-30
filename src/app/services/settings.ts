import type { Actor } from '../../core/auth/provider'
import { UserError } from '../../core/errors'
import type { Instance } from '../../core/instance'
import type { Person } from '../from-channel'
import { isTime, type WeekStart, zoneName } from '../time'
import { forgetAll } from './push'

// The server's own zone, the default until one is picked. Worked out once.
const HOST_TZ = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'

export type General = {
  workspaceName: string
  timezone: string
  defaultTime: string
  weekStart: WeekStart
  /** Links to these say which channel they are on. */
  sites: string[]
  /** Who an @name of yours is on each platform. */
  people: Person[]
}

/** Until the person names it. */
const UNNAMED = 'My workspace'

export function general(inst: Instance): General {
  return {
    workspaceName: inst.settings.get('workspaceName', UNNAMED),
    timezone: tz(inst),
    defaultTime: inst.settings.get('defaultTime', '09:00'),
    weekStart: inst.settings.get('weekStart', 'Monday'),
    sites: inst.settings.get('sites', []),
    people: inst.settings.get('people', []),
  }
}

/** Who asks, on a page for someone with a link. */
export function asker(inst: Instance) {
  const { workspaceName } = general(inst)
  return workspaceName === UNNAMED ? 'The person who sent you this link' : workspaceName
}

/** "www.shop.com, https://ana.blog/about" as the names of the sites. */
export function sitesIn(typed: string) {
  const sites = typed.split(/[\s,;]+/).filter(Boolean)
  return [
    ...new Set(
      sites.map((s) => {
        const host = URL.parse(/^https?:\/\//i.test(s) ? s : `https://${s}`)?.hostname
        if (!host?.includes('.'))
          throw new UserError(`Enter your website like shop.com, not “${s}”.`)
        return host.replace(/^www\./, '')
      }),
    ),
  ]
}

/** A name on one line: line breaks, tabs and control characters become one space. */
export const oneLine = (name: string) => name.replace(/[\s\p{Cc}]+/gu, ' ').trim()
/**
 * A name as people see it: one way to write "é", one space between words, and none of the
 * characters that only hide or turn text around (zero-width spaces, direction marks). Joiners and
 * emoji tags stay: they change what shows.
 */
export const clean = (n: string) =>
  oneLine(
    n
      .normalize('NFC')
      .replace(/[\u00AD\u200B\u200E\u200F\u202A-\u202E\u2060-\u2064\u2066-\u2069\uFEFF]/g, ''),
  )

export function saveGeneral(inst: Instance, g: Partial<General>) {
  const zone = g.timezone === undefined ? undefined : zoneName(g.timezone)
  if (zone === null) throw new UserError(`Unknown time zone: ${g.timezone}`)
  if (g.defaultTime !== undefined && !isTime(g.defaultTime))
    throw new UserError('Default time must look like 09:00')
  inst.db.transaction(() => {
    if (g.workspaceName !== undefined)
      inst.settings.set('workspaceName', oneLine(g.workspaceName).slice(0, 80) || UNNAMED)
    if (zone) inst.settings.set('timezone', zone)
    if (g.defaultTime !== undefined) inst.settings.set('defaultTime', g.defaultTime)
    if (g.weekStart !== undefined) inst.settings.set('weekStart', g.weekStart)
    if (g.sites !== undefined) inst.settings.set('sites', g.sites)
  })
  return general(inst)
}

export const tz = (inst: Instance): string => inst.settings.get('timezone', HOST_TZ)
export const queuePaused = (inst: Instance) => inst.settings.get('queuePaused', false)
export function setQueuePaused(inst: Instance, v: boolean) {
  // Posts that came due while paused go out on resume, however late: see `missed` in posts.ts.
  inst.db.transaction(() => {
    if (v && !queuePaused(inst)) inst.settings.set('queuePausedAt', inst.now().getTime())
    if (!v) inst.settings.set('queueResumedAt', inst.now().getTime())
    inst.settings.set('queuePaused', v)
  })
}
export const setupDone = (inst: Instance) => inst.settings.get('setupDone', false)

// Browsers allow notifications only on https pages and localhost.
const canPush = (u: URL) =>
  u.protocol === 'https:' || /^(localhost|.+\.localhost|127(\.\d+){3}|\[::1\])$/.test(u.hostname)

/**
 * Saves the public URL and logs it when it changes (or is confirmed for the first time). At another
 * host or path phones turn notifications on again: to the browser it is another app. A plain http
 * address had none of its own, so devices with them turned them on elsewhere, maybe at the new one.
 */
export function setPublicUrl(inst: Instance, actor: Actor | null, raw: string): URL {
  const was = inst.baseUrl
  const before = inst.urlSource === 'default' ? '' : was.href
  const u = inst.setPublicUrl(raw)
  const moved = u.origin + u.pathname !== was.origin + was.pathname
  const off = moved && canPush(was) ? forgetAll(inst) : 0
  if (u.href !== before || off)
    inst.audit.add(
      actor,
      'settings.url',
      `Changed the public URL to ${u}${off ? `. ${off === 1 ? 'One device turns' : `${off} devices turn`} notifications on again there.` : ''}`,
    )
  return u
}

/** What the person wants AI assistants to keep to when they write: each one reads it. */
export const notesFor = (inst: Instance) => inst.settings.get('mcpNotes', '')
