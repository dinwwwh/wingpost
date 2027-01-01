import type { Actor } from '../../core/auth/provider'
import { UserError } from '../../core/errors'
import type { Instance } from '../../core/instance'
import { oneLine } from '../../core/words'
import type { Person } from '../from-channel'
import { reachable } from '../platforms/meta'
import { isTime, type WeekStart, zoneName } from '../time'
import { forgetAll } from './push'

// The server's own zone, the default until one is picked. Worked out once.
const HOST_TZ = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'

export type General = {
  workspaceName: string
  timezone: string
  defaultTime: string
  weekStart: WeekStart
  /** How many posts a week the person aims for; 0: no goal. */
  weeklyGoal: number
  /** Links to these say which channel they are on. */
  sites: string[]
  /** Whether clicks on those links are counted. */
  countClicks: boolean
  /** Where they go first then, if others can open it. */
  linksVia: string | null
  /** Who an @name of yours is on each platform. */
  people: Person[]
}

/** Before the code of a counted link. */
export const COUNTED_PATH = 'go/'

/** Until the person names it. */
const UNNAMED = 'My workspace'

export function general(inst: Instance): General {
  const countClicks = inst.settings.get('countClicks', false)
  return {
    workspaceName: inst.settings.get('workspaceName', UNNAMED),
    timezone: tz(inst),
    defaultTime: inst.settings.get('defaultTime', '09:00'),
    weekStart: inst.settings.get('weekStart', 'Monday'),
    weeklyGoal: inst.settings.get('weeklyGoal', 0),
    sites: inst.settings.get('sites', []),
    countClicks,
    linksVia: countClicks && reachable(inst.baseUrl) ? inst.url(COUNTED_PATH) : null,
    people: inst.settings.get('people', []),
  }
}

/** The name of the workspace, once it has one. */
export function named(inst: Instance) {
  const { workspaceName } = general(inst)
  return workspaceName === UNNAMED ? null : workspaceName
}

/** Who asks, on a page for someone with a link. */
export const asker = (inst: Instance) => named(inst) ?? 'The person who sent you this link'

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

export function saveGeneral(inst: Instance, g: Partial<General>) {
  const zone = g.timezone === undefined ? undefined : zoneName(g.timezone)
  if (zone === null) throw new UserError(`Unknown time zone: ${g.timezone}`)
  if (g.defaultTime !== undefined && !isTime(g.defaultTime))
    throw new UserError('Default time must look like 09:00')
  if (g.countClicks && !reachable(inst.baseUrl))
    throw new UserError(
      'People who press a link come by this server first, so it needs an address they can open. Set the public URL above.',
    )
  inst.db.transaction(() => {
    if (g.workspaceName !== undefined)
      inst.settings.set('workspaceName', oneLine(g.workspaceName).slice(0, 80) || UNNAMED)
    if (zone) inst.settings.set('timezone', zone)
    if (g.defaultTime !== undefined) inst.settings.set('defaultTime', g.defaultTime)
    if (g.weekStart !== undefined) inst.settings.set('weekStart', g.weekStart)
    if (g.weeklyGoal !== undefined) inst.settings.set('weeklyGoal', g.weeklyGoal)
    if (g.sites !== undefined) inst.settings.set('sites', g.sites)
    if (g.countClicks !== undefined) inst.settings.set('countClicks', g.countClicks)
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
  // Nothing looked at them while they waited.
  if (!v) inst.jobs.runNow('posts.ahead')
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

/** The page for the one link of a profile on Instagram or TikTok (links-page.ts). */
export type LinksPage = {
  on: boolean
  about: string
  links: { name: string; url: string }[]
  /** Channels whose accounts stand below them. */
  accounts: string[]
}
export const linksPage = (inst: Instance): LinksPage => ({
  on: false,
  about: '',
  links: [],
  accounts: [],
  ...inst.settings.get<Partial<LinksPage>>('linksPage', {}),
})
