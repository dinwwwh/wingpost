import { sql } from 'drizzle-orm'
import { z } from 'zod'

import type { Actor } from '../../core/auth/provider'
import { UserError } from '../../core/errors'
import type { Instance } from '../../core/instance'
import { followersCsv, postsCsv } from '../numbers'
import { posts } from '../schema'
import * as analytics from './analytics'
import { orFile } from './audit'
import * as channels from './channels'
import { from } from './client-brand'
import * as groups from './groups'
import { isSignature, publicPath, signature } from './media'
import { firstFile } from './post-list'
import * as rules from './post-rules'
import { tz } from './settings'

/**
 * Since when anyone with its link sees the numbers of a group, or of every channel (`ALL`), and
 * what you say of them (`note`), written at `at`.
 */
type Report = { since: number; note?: string; at?: number }
const all = (inst: Instance) => inst.settings.get<Record<string, Report>>(groups.REPORTS, {})
const ALL = 'all'
/** Before that id, in the link. */
const REPORT = 'report-'
const words = (id: string, since: number) => `report|${id}|${since}`

export const note = rules.words.trim().max(2000)

export const isReport = (key: string) => key.startsWith(REPORT)

/** What is shared now. */
export const reports = (inst: Instance) =>
  Object.entries(all(inst)).map(([id, { note = '' }]) => ({ id, note }))

const nameOf = (inst: Instance, id: string) =>
  groups.list(inst).find((x) => x.id === id)?.name ?? 'every channel'

/** A link to the numbers of a group, or of every channel, as Analytics shows them at that time. */
export function shareReport(inst: Instance, actor: Actor, id: string, on: boolean) {
  const g = groups.list(inst).find((x) => x.id === id)
  if (!g && id !== ALL) throw new UserError('Group not found', 'NOT_FOUND')
  const { [id]: was, ...others } = all(inst)
  // Off and on again, it is another link.
  const now = on ? (was ?? { since: +inst.now() }) : undefined
  if (now !== was) {
    inst.settings.set(groups.REPORTS, now ? { ...others, [id]: now } : others)
    inst.audit.add(
      actor,
      on ? 'report.share' : 'report.unshare',
      `${on ? 'Shared' : 'Stopped sharing'} the numbers of ${nameOf(inst, id)}`,
      id,
    )
  }
  return {
    link: now ? inst.url(`p/${REPORT}${id}.${signature(inst, words(id, now.since))}`) : null,
  }
}

/** What stands above the numbers behind a link: how it went, and why. Empty: nothing. */
export function setNote(inst: Instance, actor: Actor, id: string, note: string) {
  const { [id]: was, ...others } = all(inst)
  if (!was?.since)
    throw new UserError('These numbers have no link yet. Share them first.', 'NOT_FOUND')
  if (note !== (was.note ?? '')) {
    const { since } = was
    inst.settings.set(groups.REPORTS, {
      ...others,
      [id]: { since, ...(note && { note, at: +inst.now() }) },
    })
    inst.audit.add(
      actor,
      'report.note',
      `${note ? 'Changed' : 'Took away'} the words above the numbers of ${nameOf(inst, id)}`,
      id,
    )
  }
  return { ok: true }
}

/** The group such a link is for; null for every channel. */
export function reportOf(inst: Instance, key: string) {
  const [id, sig = ''] = key.slice(REPORT.length).split('.')
  const since = all(inst)[id]?.since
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

type Period = Pick<Parameters<typeof analytics.report>[1], 'days' | 'month' | 'from' | 'to'>

/**
 * The same numbers as a table, for a spreadsheet that reads them by itself: each post, or the
 * followers of each day.
 */
export async function asTable(inst: Instance, key: string, asked: Record<string, string>) {
  const group = reportOf(inst, key)
  const { of, ...period } = TABLE.parse(asked)
  const some = Object.keys(period).length ? period : { days: 365 }
  const r = await analytics.report(inst, {
    ...some,
    channels: group?.channels,
    free: true,
    all: true,
  })
  if (of === 'followers') return followersCsv(r)
  // Asked once for all: there may be thousands.
  const wordless = new Set(
    inst.db
      .select({ id: posts.id })
      .from(posts)
      .where(sql`trim(${posts.text}, char(9, 10, 13, 32)) = ''`)
      .all()
      .map((p) => p.id),
  )
  const each = r.each
    ?.map((t) => ({ ...t, text: wordless.has(t.postId) ? NO_TEXT : t.text }))
    .toSorted((a, b) => +b.at - +a.at)
  return postsCsv({ ...r, each }, channels.summaries(inst), tz(inst), false)
}
const TABLE = z.object({
  ...analytics.PERIOD,
  days: z.coerce.number().pipe(analytics.PERIOD.days.unwrap()).optional(),
  of: z.enum(['posts', 'followers']).optional(),
})

/** A post without words is named by its file: that name is for yourself. */
const NO_TEXT = '(no text)'

/** What is behind such a link: the report, without what only its owner can do something about. */
export async function sharedReport(inst: Instance, key: string, period: Period) {
  const group = reportOf(inst, key)
  const { note, at } = all(inst)[group?.id ?? ALL]
  const r = await analytics.report(inst, { ...period, channels: group?.channels, free: true })
  return {
    ...r,
    // Labels are for yourself.
    labels: [],
    noViews: [],
    failed: [],
    linksPage: null,
    regulars: [],
    // Posts are named there by their words, also those not for showing.
    clicks: r.clicks && { ...r.clicks, top: [] },
    top: r.top.map(({ labels: _, ...t }) => {
      const file = firstFile(inst, t.postId, t.channels)
      const path = file && publicPath(inst, file.path.slice('media/'.length))
      return {
        ...t,
        text: t.text === orFile(inst, t.postId, '').trim() ? NO_TEXT : t.text,
        file: file && { ...file, name: '', path: path! },
      }
    }),
    tz: tz(inst),
    by: from(inst),
    note: note ? { text: note, at: new Date(at!) } : null,
    name: group?.name ?? null,
    channels: channels
      .summaries(inst)
      .filter((c) => !group || group.channels.includes(c.id))
      .map(({ id, platform, name, short }) => ({ id, platform, name, short })),
  }
}
