import type { Actor } from '../../core/auth/provider'
import { UserError } from '../../core/errors'
import type { Instance } from '../../core/instance'
import * as analytics from './analytics'
import { orFile } from './audit'
import * as channels from './channels'
import * as groups from './groups'
import { isSignature, publicPath, signature } from './media'
import { firstFile } from './post-list'
import { tz } from './settings'

/** Since when anyone with its link sees the numbers of a group, or of every channel (`ALL`). */
const all = (inst: Instance) => inst.settings.get<Record<string, number>>(groups.REPORTS, {})
const ALL = 'all'
/** Before that id, in the link. */
const REPORT = 'report-'
const words = (id: string, since: number) => `report|${id}|${since}`

export const isReport = (key: string) => key.startsWith(REPORT)

/** What is shared now. */
export const reports = (inst: Instance) => Object.keys(all(inst))

/** A link to the numbers of a group, or of every channel, as Analytics shows them at that time. */
export function shareReport(inst: Instance, actor: Actor, id: string, on: boolean) {
  const g = groups.list(inst).find((x) => x.id === id)
  if (!g && id !== ALL) throw new UserError('Group not found', 'NOT_FOUND')
  const { [id]: was, ...others } = all(inst)
  // Off and on again, it is another link.
  const since = on ? (was ?? +inst.now()) : undefined
  if (since !== was) {
    inst.settings.set(groups.REPORTS, since ? { ...others, [id]: since } : others)
    inst.audit.add(
      actor,
      on ? 'report.share' : 'report.unshare',
      `${on ? 'Shared' : 'Stopped sharing'} the numbers of ${g?.name ?? 'every channel'}`,
      id,
    )
  }
  return { link: since ? inst.url(`p/${REPORT}${id}.${signature(inst, words(id, since))}`) : null }
}

/** The group such a link is for; null for every channel. */
export function reportOf(inst: Instance, key: string) {
  const [id, sig = ''] = key.slice(REPORT.length).split('.')
  const since = all(inst)[id]
  const group = groups.list(inst).find((x) => x.id === id) ?? null
  if (
    !isReport(key) ||
    !since ||
    !isSignature(inst, words(id, since), sig) ||
    (!group && id !== ALL)
  )
    throw new UserError('This link does not work any more.', 'NOT_FOUND')
  return group
}

/** What is behind such a link: the report, without what only its owner can do something about. */
export async function sharedReport(
  inst: Instance,
  key: string,
  period: Pick<Parameters<typeof analytics.report>[1], 'days' | 'month' | 'from' | 'to'>,
) {
  const group = reportOf(inst, key)
  const r = await analytics.report(inst, { ...period, channels: group?.channels, free: true })
  return {
    ...r,
    // Labels are for yourself.
    labels: [],
    noViews: [],
    failed: [],
    top: r.top.map(({ labels: _, ...t }) => {
      const file = firstFile(inst, t.postId, t.channels)
      const path = file && publicPath(inst, file.path.slice('media/'.length))
      return {
        ...t,
        // A post without words is named by its file: that name is for yourself too.
        text: t.text === orFile(inst, t.postId, '').trim() ? '(no text)' : t.text,
        file: file && { ...file, name: '', path: path! },
      }
    }),
    tz: tz(inst),
    name: group?.name ?? null,
    channels: channels
      .summaries(inst)
      .filter((c) => !group || group.channels.includes(c.id))
      .map(({ id, platform, name, short }) => ({ id, platform, name, short })),
  }
}
