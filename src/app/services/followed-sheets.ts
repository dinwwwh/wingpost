// A Google Sheet someone plans in: its rows become posts, and change with it, until they are out.
import { and, eq, gt, isNull, or } from 'drizzle-orm'
import { z } from 'zod'

import type { Actor } from '../../core/auth/provider'
import { newId } from '../../core/auth/tokens'
import { errMsg, UserError } from '../../core/errors'
import type { Instance } from '../../core/instance'
import { shift } from '../../core/time'
import { googleSheet } from '../google-sheet'
import { cut } from '../platforms/count'
import { posts } from '../schema'
import { asCells, namedIn, readSheet, type SheetPost, withPosts } from '../sheet'
import * as channels from './channels'
import { drafted } from './drafted'
import { fromSheet } from './from-sheet'
import * as groups from './groups'
import { here, nothingOut } from './many-posts'
import { fromLink } from './media'
import { get } from './post-list'
import { saveInput } from './post-rules'
import { saveFrom, takeAway } from './posts'
import { notify } from './push'
import { general } from './settings'

const MAX = 20
/** Rows one look makes posts of: the rest come with the next. */
const AT_ONCE = 100
const HOUR = 3600_000
const DAY = 24 * HOUR

type Followed = {
  id: string
  link: string
  /** The tab with the posts, when there are several. */
  tab?: string
  title: string
  /** For rows that name no channel. */
  channels: string[]
  become: 'draft' | 'now'
  /** Whether 01/02/2027 is a day first for who follows it, where the sheet does not tell. */
  dayFirst: boolean
  /** The rows it has now, each with its post, if it got one. Left out until they were read once. */
  rows?: Record<string, string>
  error: string | null
  /** When it could no longer be read. 0: phones heard of it, once, after a day. */
  badSince?: number
}

const all = (inst: Instance) => inst.settings.get<Followed[]>('sheets', [])

export const list = (inst: Instance) =>
  all(inst).map(({ id, link, title, become, error, channels: to }) => ({
    id,
    link,
    title,
    become,
    error,
    channels: to.filter((c) => channels.exists(inst, c)),
  }))

export const addInput = z.object({
  link: z.string().max(2000),
  tab: z.string().max(200).optional(),
  channels: z.array(z.string()).max(100),
  become: z.enum(['draft', 'now']),
  dayFirst: z.boolean(),
})

export async function add(inst: Instance, actor: Actor, input: z.infer<typeof addInput>) {
  const unknown = input.channels.find((id) => !channels.exists(inst, id))
  if (unknown) throw new UserError(`No channel called ${unknown}.`, 'NOT_FOUND')
  const { name } = await read(inst, input)
  const title = [name || 'Google Sheet', input.tab].filter(Boolean).join(', ')
  const now = all(inst)
  const same = (f: Followed) =>
    googleSheet(f.link) === googleSheet(input.link) && f.tab === input.tab
  if (now.some(same)) throw new UserError('This sheet is followed already.', 'CONFLICT')
  if (now.length >= MAX) throw new UserError(`You can follow ${MAX} sheets at most.`)
  const f: Followed = { ...input, id: newId(), title, error: null }
  inst.settings.set('sheets', [...now, f])
  inst.audit.add(
    actor,
    'settings.feeds',
    `Follows the Google Sheet ${title}: its rows ${f.become === 'draft' ? 'become drafts' : 'go out at their times'}`,
  )
  // Not waited for: pictures may come along. Should it stop halfway, the next look does it.
  void check(inst, f.id).catch((e) => inst.log.warn('rows of a sheet', errMsg(e)))
  return { title }
}

export function remove(inst: Instance, actor: Actor, id: string) {
  const f = all(inst).find((x) => x.id === id)
  if (!f) return { ok: true }
  inst.settings.set(
    'sheets',
    all(inst).filter((x) => x.id !== id),
  )
  inst.audit.add(actor, 'settings.feeds', `Stopped following the Google Sheet ${f.title}`)
  return { ok: true }
}

/** The posts in it that may still go out. */
async function read(inst: Instance, f: Pick<Followed, 'link' | 'tab' | 'dayFirst'>) {
  const { name, tabs } = await fromSheet(inst, f.link)
  const tz = general(inst).timezone
  const { found, best } = withPosts(tabs, tz, f.dayFirst)
  const tab = f.tab ? tabs.find((t) => t.name === f.tab) : found[best]
  if (f.tab && !tab) throw new UserError(`This sheet has no tab called ${f.tab} any more.`)
  const rows = tab ? readSheet(asCells(tab.csv), tz, f.dayFirst).posts : []
  // One emptied by mistake must not take every planned post with it.
  if (!rows.length) throw new UserError('There are no posts in this sheet.')
  return { name, rows: rows.filter((p) => !p.over) }
}

/** What a row says: changed, it is another one. */
const markOf = ({ become }: Followed, { scheduledAt: _, waits, ...p }: SheetPost) =>
  Bun.hash(JSON.stringify([p, become === 'now' && waits])).toString(36)

/** Makes each sheet and its posts alike again: those not out yet. */
export async function check(inst: Instance, only?: string) {
  for (const { id } of all(inst).filter((f) => !only || f.id === only)) {
    const f = all(inst).find((x) => x.id === id)
    if (!f) continue
    const got = await rowsOf(inst, f).catch(errMsg)
    inst.db.transaction(() => {
      // As it is now: it may have been stopped, or looked at, while it was read.
      const now = all(inst)
      const f = now.find((x) => x.id === id)
      if (!f) return
      if (typeof got === 'string') {
        f.error = got
        f.badSince ??= +inst.now()
        if (f.badSince && +inst.now() - f.badSince >= DAY) {
          f.badSince = 0
          tellBad(inst, f)
        }
      } else {
        f.error = got.wrong
        delete f.badSince
        const was = f.rows ?? {}
        for (const [mark, post] of Object.entries(was))
          if (!got.marks.has(mark)) drop(inst, f, post)
        const rows: Followed['rows'] = {}
        for (const mark of got.marks) if (!got.later.has(mark)) rows[mark] = was[mark] ?? ''
        const asDrafts: string[] = []
        for (const { row, files, mark } of got.fresh) {
          if (mark in was) continue
          const p = postOf(inst, f, row, files)
          rows[mark] = p.id
          if (p.status === 'draft') asDrafts.push(p.id)
        }
        if (f.rows && asDrafts.length) drafted(inst, f.title, 'post', asDrafts)
        f.rows = rows
      }
      inst.settings.set('sheets', now)
    })
  }
}

/** Now, and not at the next of its looks: says what is wrong, if it is. */
export async function look(inst: Instance, id: string) {
  await check(inst, id)
  const error = all(inst).find((f) => f.id === id)?.error
  if (error) throw new UserError(error)
  return { ok: true }
}

type Files = { media: { id: string; alt: string | null; part: number }[]; note?: string }

/** The marks of all its rows, and the new ones that are still to come, with their files. */
async function rowsOf(inst: Instance, f: Followed) {
  const { rows } = await read(inst, f)
  const marks = new Map(rows.map((row) => [markOf(f, row), row]))
  // Added by hand before it was followed.
  const had = new Set(
    f.rows
      ? []
      : here(
          inst,
          rows.map((r) => r.text),
        ),
  )
  // A row added shortly before its time may be read a little after it.
  const since = +inst.now() - (f.rows ? HOUR : 0)
  const news = [...marks].filter(
    ([mark, r]) =>
      !(f.rows && mark in f.rows) &&
      !(r.text && had.has(r.text.normalize('NFC'))) &&
      (!r.scheduledAt || +r.scheduledAt > since),
  )
  // Said at every look, until the row is put right.
  const bad = news.filter(([, row]) => wrongWith(row))
  const good = news.filter((x) => !bad.includes(x))
  const fresh: { row: SheetPost; mark: string; files: Files }[] = []
  for (const [mark, row] of good.slice(0, AT_ONCE))
    fresh.push({ mark, row, files: await filesOf(inst, row) })
  const wrong = bad[0]
    ? `“${cut(bad[0][1].text, 40).trim()}” did not become a post. ${wrongWith(bad[0][1])}`
    : null
  const later = new Set([...bad, ...good.slice(AT_ONCE)].map(([mark]) => mark))
  return { marks: new Set(marks.keys()), fresh, later, wrong }
}

const asInput = ({ text, thread, firstComment, labels, scheduledAt }: SheetPost) => ({
  channels: [],
  text,
  thread,
  firstComment,
  labels,
  scheduledAt,
  action: 'draft' as const,
})
const wrongWith = (row: SheetPost) =>
  saveInput.safeParse({ ...asInput(row), media: row.files.map((x) => ({ ...x, id: x.url })) }).error
    ?.issues[0].message

/** The pictures and videos of a row. */
async function filesOf(inst: Instance, row: SheetPost): Promise<Files> {
  const media: Files['media'] = []
  const missing: string[] = []
  for (const { url, alt, part } of row.files)
    try {
      const { id } = await fromLink(inst, null, url)
      media.push({ id, alt, part })
    } catch (e) {
      missing.push(errMsg(e))
    }
  return { media, ...(missing.length && { note: cut(missing.join('\n'), 1000) }) }
}

/** Takes away the post of a row that was changed, taken out or cancelled, unless some of it is out. */
function drop(inst: Instance, f: Followed, id: string) {
  // One that waits past its time has no other post to take its place: you decide.
  const draft = and(
    eq(posts.status, 'draft'),
    or(isNull(posts.scheduledAt), gt(posts.scheduledAt, shift(inst.now(), -HOUR))),
  )
  // A draft you scheduled is yours.
  const may = f.become === 'now' ? or(draft, eq(posts.status, 'scheduled')) : draft
  const waits = inst.db
    .select({ id: posts.id })
    .from(posts)
    .where(and(eq(posts.id, id), may, nothingOut(inst)))
    .get()
  if (waits) takeAway(inst, null, get(inst, id))
}

/** Makes the post of a row. */
function postOf(inst: Instance, f: Followed, row: SheetPost, files: Files) {
  const on = channels
    .summaries(inst)
    .filter((c) => c.enabled && ['ok', 'ready', 'expired'].includes(c.status))
  const named = namedIn(row.where ?? '', on, groups.list(inst))
  // For a network that is not here, it goes nowhere: those words are not for other places.
  const to =
    named.channels.length || named.missing.length
      ? named.channels
      : f.channels.filter((id) => channels.exists(inst, id))
  const input = saveInput.parse({ ...asInput(row), ...files, channels: to })
  const goes = f.become === 'now' && row.scheduledAt && !row.waits && !files.note && to.length > 0
  const at = new Date(Math.max(+(row.scheduledAt ?? 0), +inst.now()))
  return saveFrom(inst, f.title, goes ? 'now' : 'draft', { ...input, at })
}

const tellBad = (inst: Instance, f: Followed) =>
  void notify(inst, {
    title: `${f.title} could not be read for a day`,
    body: cut(`Its new rows are no posts yet. ${f.error}`, 160),
    url: inst.url('settings/planning'),
    tag: `sheet-bad-${f.id}`,
  }).catch((e) => inst.log.warn('push failed', errMsg(e)))
