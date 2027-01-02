// A plan someone keeps in Google Sheets, Google Docs, Notion, Airtable, Trello, a calendar or as a file on a server: its rows become posts, and change with it, until they are out.
import { and, eq, inArray } from 'drizzle-orm'
import { z } from 'zod'

import type { Actor } from '../../core/auth/provider'
import { newId } from '../../core/auth/tokens'
import { errMsg, UserError } from '../../core/errors'
import type { Instance } from '../../core/instance'
import { shift } from '../../core/time'
import { shown } from '../../core/words'
import { FAILED } from '../leftover'
import { asStory, filesFor, namedIn, ownWords } from '../plan/channels'
import { isLink, PHOTO_LINK } from '../plan/columns'
import type { Tab } from '../plan/excel'
import { googleDoc, googleSheet, inAirtable, inCalendar, isSecret, notionId } from '../plan/links'
import type { Photos } from '../plan/photos'
import { asCells, cellsOfList, noteFor, readSheet, type SheetPost } from '../plan/read'
import { inScript } from '../plan/sheet-script'
import { followedTabs, isPast, withPosts } from '../plan/tabs'
import { inTrello } from '../plan/trello'
import { cut, noteOf, threadWith } from '../platforms/count'
import { isRetryable } from '../platforms/types'
import { posts } from '../schema'
import { zoned } from '../time'
import { markInAirtable } from './airtable'
import { auditPost } from './audit'
import * as channels from './channels'
import { drafted } from './drafted'
import { fromSheet } from './from-sheet'
import * as groups from './groups'
import { asSaved, here, nothingOut, saveDrafts, withTexts } from './many-posts'
import { allFromLink, upload } from './media'
import { markOut } from './notion'
import { get, type PostDTO } from './post-list'
import { MAX_FILES, mediaRows, saveInput } from './post-rules'
import { byKey, saveFrom, store, takeAway } from './posts'
import { notify } from './push'
import {
  hash,
  isMine,
  isOwn,
  type Made,
  madeOf,
  type Part,
  PARTS,
  saidBy,
  sameRows,
} from './row-and-post'
import { general } from './settings'
import { markInSheet } from './sheet-script'
import { markInTrello } from './trello'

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
  /** By the id of each of those posts: how it was made. What is different now was changed here. */
  made?: Record<string, Made>
  error: string | null
  /** Since when something is wrong with it. 0: phones heard of it, once, after a day. */
  badSince?: number
}

const all = (inst: Instance) => inst.settings.get<Followed[]>('sheets', [])

export const list = (inst: Instance) =>
  all(inst).map(({ id, link, title, become, error, channels: to }) => ({
    id,
    link: isSecret(link) ? null : link,
    isCalendar: !!inCalendar(link),
    title,
    become,
    error,
    channels: to.filter((c) => channels.exists(inst, c)),
  }))

export const sheetKey = z
  .string()
  .overwrite(shown)
  .max(1000)
  .regex(/^[!-~]+$/, 'This is not a key.')
/** Where the key of a followed one is kept. */
const keyOf = (id: string) => `sheet:${id}`

export const addInput = z.object({
  link: z.string().max(2000),
  tab: z.string().max(200).optional(),
  channels: z.array(z.string()).max(100),
  become: z.enum(['draft', 'now']),
  dayFirst: z.boolean(),
  /** For one in Notion or Airtable, or a private one in Trello. */
  key: sheetKey.optional(),
})

function mustExist(inst: Instance, ids: string[]) {
  const unknown = ids.find((id) => !channels.exists(inst, id))
  if (unknown) throw new UserError(`No channel called ${unknown}.`, 'NOT_FOUND')
}

export async function add(
  inst: Instance,
  actor: Actor,
  { key, ...input }: z.infer<typeof addInput>,
) {
  mustExist(inst, input.channels)
  const { name, several } = await read(inst, input, key)
  // A link of one tab stays with it, whatever it is called.
  const tab = googleSheet(input.link)?.includes('&gid=') ? undefined : input.tab
  const title = [name || 'Plan', several && tab].filter(Boolean).join(', ')
  const now = all(inst)
  const at = (link: string) =>
    googleSheet(link) ??
    googleDoc(link) ??
    notionId(link) ??
    inTrello(link) ??
    inCalendar(link) ??
    (Object.values(inAirtable(link) ?? {}).join('/') || link.trim())
  const same = (f: Followed) => at(f.link) === at(input.link) && f.tab === tab
  const there = now.find(same)
  // The key it had works no more.
  if (there && key) {
    inst.secrets.set(keyOf(there.id), key)
    inst.audit.add(actor, 'settings.feeds', `Gave the plan ${there.title} a new key`)
    void check(inst, there.id).catch((e) => inst.log.warn('rows of a sheet', errMsg(e)))
    return { title: there.title }
  }
  if (there) throw new UserError('This plan is followed already.', 'CONFLICT')
  if (now.length >= MAX) throw new UserError(`You can follow ${MAX} plans at most.`)
  const f: Followed = { ...input, tab, id: newId(), title, error: null }
  if (key) inst.secrets.set(keyOf(f.id), key)
  inst.settings.set('sheets', [...now, f])
  inst.audit.add(
    actor,
    'settings.feeds',
    `Follows the plan ${title}: its rows ${f.become === 'draft' ? 'become drafts' : 'go out at their times'}`,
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
  inst.secrets.delete(keyOf(id))
  inst.audit.add(actor, 'settings.feeds', `Stopped following the plan ${f.title}`)
  return { ok: true }
}

/** Its tab. A board or a calendar has only one, whose name may change. */
const tabOf = ({ link, tab }: Pick<Followed, 'link' | 'tab'>) =>
  inTrello(link) || inCalendar(link) ? undefined : tab

/** The posts in it that may still go out. `once`: for a plan that is not followed. */
async function read(
  inst: Instance,
  f: Pick<Followed, 'link' | 'tab' | 'dayFirst'>,
  key?: string,
  once = false,
) {
  const { name, tabs } = await fromSheet(inst, f.link, key)
  const tz = general(inst).timezone
  const { found, best } = withPosts(tabs, tz, f.dayFirst)
  const tab = tabOf(f)
  const on = tab ? followedTabs(tabs, tab) : found.slice(best, best + 1)
  // Without it, its rows are not taken out: someone may have given it another name. That of a month
  // that is over may go.
  const isOver = on.length > 0 && isPast(tab ?? '', zoned(new Date(), tz).date)
  if (tab && !isOver && !on.some((t) => t.name === tab))
    throw new UserError(`This plan has no tab called ${tab} any more.`)
  const sheets = on.map((t) => readSheet(asCells(t.csv), tz, f.dayFirst, t.name, once))
  const rows = sheets.flatMap((s) => s.posts)
  const photos: Photos = Object.assign({}, ...on.map((t) => t.photos))
  // One emptied by mistake must not take every planned post with it. A calendar or a board with
  // nothing more to come is no mistake.
  if (!rows.length && !inCalendar(f.link) && !inTrello(f.link))
    throw new UserError('There are no posts in this plan.')
  const due = rows.filter((p) => !p.over)
  // Nor one whose formula failed, as of a sheet that takes its posts from another.
  if (due.length && due.every((p) => FAILED.test(p.left ?? '')))
    throw new UserError(`This plan shows “${cut(due[0].left!, 20)}” where its posts should be.`)
  const unused = Array.from(new Set(sheets.flatMap((s) => s.unused)))
  return { name, several: tabs.length > 1, rows: due, photos, unused }
}

/** What a row says: changed, it is another one. */
const markOf = ({ become }: Followed, { scheduledAt: _, approved, ...p }: SheetPost) =>
  hash([p, become === 'now' && approved])

/** How long between two looks: the free plan of Airtable allows 1,000 requests a month. */
const every = (inst: Instance, { link }: Followed) =>
  inAirtable(link) ? HOUR * all(inst).filter((f) => inAirtable(f.link)).length : 0
const looked = new Map<string, number>()

/** Makes each sheet and its posts alike again: those not out yet. */
export async function check(inst: Instance, only?: string) {
  const due = (f: Followed) =>
    only ? f.id === only : Date.now() - (looked.get(f.id) ?? 0) >= every(inst, f)
  for (const { id } of all(inst).filter(due)) {
    looked.set(id, Date.now())
    // One at a time: what an earlier look read must not undo a later one.
    const before = looking.get(id)
    const now = (async () => {
      await before?.catch(() => {})
      await checkOne(inst, id)
    })()
    looking.set(id, now)
    await now.finally(() => looking.get(id) === now && looking.delete(id))
  }
}
const looking = new Map<string, Promise<void>>()

async function checkOne(inst: Instance, id: string) {
  const f = all(inst).find((x) => x.id === id)
  if (!f) return
  const got = await rowsOf(inst, f).catch(errMsg)
  inst.db.transaction(() => {
    // As it is now: it may have been stopped, or looked at, while it was read.
    const now = all(inst)
    const f = now.find((x) => x.id === id)
    if (!f) return
    if (typeof got === 'string') {
      f.error = got
    } else {
      f.error = got.wrong
      const was = f.rows ?? {}
      const made: Followed['made'] = {}
      const rows: Followed['rows'] = {}
      const changed = new Set(got.fresh.map((x) => x.was))
      const sameOut = new Set(got.sameOut.values())
      for (const [mark, post] of Object.entries(was)) {
        const isLater = got.waits.has(post)
        if (isLater) rows[mark] = post
        if (isLater || got.marks.has(mark) || sameOut.has(post)) {
          if (f.made?.[post]) made[post] = f.made[post]
        } else if (!changed.has(post)) drop(inst, f, post, got.fresh)
      }
      for (const mark of got.marks)
        if (!got.later.has(mark)) rows[mark] = was[mark] ?? got.sameOut.get(mark) ?? ''
      const asDrafts: string[] = []
      for (const { row, files, mark, was: id } of got.fresh) {
        if (mark in was) continue
        const old = id ? waiting(inst, f, id) : undefined
        // It went out, or you took it over, while its files were looked at: the next look brings them.
        if (!old && !files) {
          delete rows[mark]
          continue
        }
        const p = postOf(inst, f, row, files, old)
        rows[mark] = p.id
        made[p.id] = madeOf(row, p, old && { old, was: f.made?.[old.id] })
        // Files that did not come are tried again.
        if (files?.note) made[p.id].said.files = ''
        // While you are adding the sheet, only those that should have gone out.
        if (p.status === 'draft' && old?.status !== 'draft' && (f.rows || p.note))
          asDrafts.push(p.id)
      }
      if (asDrafts.length) drafted(inst, f.title, 'post', asDrafts)
      f.rows = rows
      f.made = made
    }
    if (!f.error) delete f.badSince
    else f.badSince ??= +inst.now()
    if (f.badSince && +inst.now() - f.badSince >= DAY) {
      f.badSince = 0
      tellBad(inst, f)
    }
    inst.settings.set('sheets', now)
  })
  if (typeof got !== 'string') await tellPlan(inst, id, got.all)
}

/** The rows that were told that their post is out: once, as not each plan has a place for it. */
const told = new Set<string>()
async function tellPlan(inst: Instance, id: string, rows: Map<string, SheetPost>) {
  const key = inst.secrets.get<string>(keyOf(id))
  const f = all(inst).find((x) => x.id === id)
  const { link: plan, rows: its } = f ?? {}
  const script = inScript(plan ?? '')
  if (!(key ?? script) || !f || !plan || !its) return
  const airtable = inAirtable(plan)
  const board = inTrello(plan)
  const isHere = (t: Tab) => !f.tab || followedTabs([t], f.tab).length > 0
  for (const [mark, post] of rows) {
    const row = post.row ?? (script && mark)
    if (!row || !its[mark] || told.has(id + row)) continue
    const p = get(inst, its[mark])
    if (p?.status !== 'published') continue
    told.add(id + row)
    const link = p.targets.find((t) => t.remoteUrl)?.remoteUrl ?? null
    // A key that may only read is fine too.
    const said = script
      ? markInSheet(inst, script, post, link, isHere, f.dayFirst)
      : airtable
        ? markInAirtable(inst, airtable, key!, row, link)
        : board
          ? markInTrello(inst, board, key!, row, link)
          : markOut(inst, key!, row, link)
    await said.catch((e) => {
      inst.log.warn('mark in a plan', errMsg(e))
      if (isRetryable(e)) told.delete(id + row)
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

type Files = {
  media: { id: string; alt: string | null; part: number; on?: string }[]
  note?: string
}

/** The marks of all its rows, and the new ones that are still to come, with their files. */
/** A row that gets a post. `was`: the post it had, when it was changed. `files`: left out when they are the same. */
type Fresh = { row: SheetPost; mark: string; was?: string; files?: Files }

const wordsAndTime = (said: Made['said']) => [said.row, said.text, said.where, said.time].join(' ')

async function rowsOf(inst: Instance, f: Followed) {
  const { rows, photos } = await read(inst, f, inst.secrets.get<string>(keyOf(f.id)))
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
  // The post of a row is out, or you took it over: a new note or label there makes no other one.
  const sameOut = new Map<string, string>()
  const saidOut = new Map(
    Object.entries(f.rows ?? {}).flatMap(([mark, id]) => {
      const said = !marks.has(mark) && f.made?.[id]?.said
      return said && !waiting(inst, f, id) ? [[wordsAndTime(said), id] as const] : []
    }),
  )
  for (const [mark, row] of saidOut.size ? marks : []) {
    const key = wordsAndTime(saidBy(row))
    const id = mark in f.rows! ? undefined : saidOut.get(key)
    if (id && saidOut.delete(key)) sameOut.set(mark, id)
  }
  // The queue is paused, and the post of a row waits past its time: changed, it still does.
  const gone = Object.entries(f.rows ?? {}).flatMap(([mark, id]) => {
    const p = id && !marks.has(mark) && waiting(inst, f, id)
    return p ? [p] : []
  })
  const held = new Set(
    gone.flatMap((p) => (p.status === 'scheduled' && p.scheduledAt ? [+p.scheduledAt] : [])),
  )
  // A row added shortly before its time may be read a little after it.
  const since = +inst.now() - (f.rows ? Math.max(HOUR, every(inst, f)) : 0)
  const news = [...marks].filter(
    ([mark, r]) =>
      !(f.rows && mark in f.rows) &&
      !sameOut.has(mark) &&
      !(r.text && had.has(r.text.normalize('NFC'))) &&
      (!r.scheduledAt || +r.scheduledAt > since || held.has(+r.scheduledAt)),
  )
  // Said at every look, until the row is put right.
  const bad = news.filter(([, row]) => wrongWith(row))
  const good = news.filter((x) => !bad.includes(x))
  const before = sameRows(
    f.made,
    gone,
    good.map(([mark, row]) => ({ mark, row })),
  )
  const fresh: Fresh[] = []
  for (const [mark, row] of good.slice(0, AT_ONCE)) {
    const was = before.get(mark)
    // Files that are here already do not come again.
    const isSame = !!was && f.made?.[was]?.said.files === saidBy(row).files
    fresh.push({ mark, row, was, files: isSame ? undefined : await filesOf(inst, row, photos) })
  }
  const wrong = bad[0]
    ? `“${cut(bad[0][1].text, 40).trim()}” did not become a post. ${wrongWith(bad[0][1])}`
    : null
  const rest = good.slice(AT_ONCE)
  const later = new Set([...bad, ...rest].map(([mark]) => mark))
  /** The posts of changed rows that come at the next look. */
  const waits = new Set(rest.flatMap(([mark]) => before.get(mark) ?? []))
  return { marks: new Set(marks.keys()), fresh, later, waits, wrong, sameOut, all: marks }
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
  saveInput.safeParse({
    ...asInput(row),
    overrides: Object.fromEntries((row.own ?? []).map((o) => [o.on, o.text])),
    media: row.files.map((x) => ({ ...x, id: x.url })),
  }).error?.issues[0].message

/** The pictures and videos of a row. */
async function filesOf(
  inst: Instance,
  row: SheetPost,
  photos: Photos,
  stopped?: () => string | undefined,
): Promise<Files> {
  const media: Files['media'] = []
  const missing: string[] = []
  for (const { url, alt, part, on } of row.files)
    try {
      const room = MAX_FILES - media.length
      if (!room) throw new Error(`A post takes at most ${MAX_FILES} files.`)
      const mark = url.replace(PHOTO_LINK, '')
      const photo = photos[mark]
      const own = mediaRows(inst, [{ id: mark }])
      const got = own.length
        ? { files: own, missing: [] }
        : photo
          ? {
              files: [await upload(inst, null, new Response(photo), 'Photo', '', stopped)],
              missing: [],
            }
          : await allFromLink(inst, url, Math.min(20, room), stopped)
      media.push(...got.files.map(({ id }) => ({ id, alt, part, on })))
      missing.push(...got.missing)
    } catch (e) {
      missing.push(errMsg(e))
    }
  return { media, ...(missing.length && { note: noteOf(missing) }) }
}

/** The post of a row, while it follows that: none of it is out, and a draft you scheduled is yours. */
function waiting(inst: Instance, f: Followed, id: string) {
  const may =
    f.become === 'now'
      ? ['draft' as const, 'scheduled' as const, 'failed' as const]
      : ['draft' as const]
  const is = inst.db
    .select({ id: posts.id })
    .from(posts)
    .where(and(eq(posts.id, id), inArray(posts.status, may), nothingOut(inst)))
    .get()
  return is && get(inst, id)
}

/** Takes away the post of a row that was taken out, cancelled, or changed beyond recognition. */
function drop(inst: Instance, f: Followed, id: string, fresh: Fresh[]) {
  const p = waiting(inst, f, id)
  if (!p) return
  const asDraft = (note: string | null) =>
    auditPost(
      inst,
      null,
      'post.draft',
      store(inst, { ...asSaved(p), action: 'draft', note }, f.title),
    )
  if (isOwn(f.made?.[id], p))
    return asDraft(
      cut(
        [p.note, `Its row is not in “${f.title}” any more. You changed it here, so it stays.`]
          .filter(Boolean)
          .join('\n'),
        1000,
      ),
    )
  const again = fresh.some(({ row }) => +(row.scheduledAt ?? 0) === +(p.scheduledAt ?? 0))
  if (!p.scheduledAt || p.scheduledAt > shift(inst.now(), -HOUR) || again) takeAway(inst, null, p)
  // Past its time, as the queue was paused or nobody approved it, the row makes no other: you decide.
  else if (p.status === 'scheduled') asDraft(p.note)
}

/** `only`: those channels, whatever a row says. */
type Goes = Pick<Followed, 'channels'> & { only?: string[] }

/** The channels a row goes `to`. `on`: all it may go to. */
function placesOf(inst: Instance, f: Goes, row: SheetPost) {
  const on = channels
    .summaries(inst)
    .filter((c) => c.enabled && ['ok', 'ready', 'expired'].includes(c.status))
    .filter((c) => !f.only || f.only.includes(c.id))
  const named = namedIn(row.where ?? '', on, groups.list(inst), row.ticks)
  // For a network that is not here, it goes nowhere: those words are not for other places.
  const to =
    named.channels.length || named.missing.length
      ? named.channels
      : f.channels.filter((id) => channels.exists(inst, id) && (!f.only || f.only.includes(id)))
  return { on, named, to }
}

/** What the post of a row gets. `old`: the one it had. */
function inputOf(
  inst: Instance,
  f: Pick<Followed, 'title' | 'become' | 'made'> & Goes,
  row: SheetPost,
  files: Files | undefined,
  old?: PostDTO,
) {
  const { on, named, to } = placesOf(inst, f, row)
  const unknown = named.missing.length
    ? named.missing.join(', ')
    : named.lost || !to.length
      ? row.where
      : ''
  const nowhere = unknown && `No channel here is called “${cut(unknown, 100)}”.`
  const when = row.unread && `Nobody can tell its time from “${cut(row.unread, 100)}”.`
  const left = row.left && `“${cut(row.left, 100)}” is still in it.`
  const made = old && f.made?.[old.id]
  const isOurs = (part: Part) => !!old && isMine(made, old, part)
  // Words and pictures for one channel go by where it really goes.
  const goesTo = old && isOurs('channels') ? old.channels : to
  const input = saveInput.parse({
    ...asInput(row),
    media: filesFor(files?.media ?? [], on, groups.list(inst), goesTo),
    channels: goesTo,
    story: asStory(row, on, goesTo),
    overrides: ownWords(row, on, groups.list(inst), goesTo),
  })
  const isNew = (part: 'text' | 'thread' | 'overrides') => hash(input[part]) !== made?.parts[part]
  const newer = [
    // Your words for one channel stand in the place of these.
    (isOurs('text') || isOurs('overrides')) && isNew('text') && row.text,
    ...(isOurs('thread') && isNew('thread') ? row.thread : []),
    ...(isOurs('overrides') && isNew('overrides')
      ? (row.own ?? []).map((o) => `${o.on}: ${o.text}`)
      : []),
  ].filter(Boolean)
  const other =
    made?.said.text !== saidBy(row).text &&
    newer.length > 0 &&
    `You changed its text here. “${f.title}” says now: ${cut(newer.join('\n'), 500)}`
  input.note = noteOf([when, nowhere, left, noteFor(row), files?.note, other]) || undefined
  const goes =
    f.become === 'now' &&
    row.approved !== false &&
    !row.unread &&
    !row.noFile &&
    !row.left &&
    !named.lost &&
    !files?.note &&
    to.length > 0
  const at = new Date(Math.max(+(row.scheduledAt ?? 0), +inst.now()))
  // One with no time goes in the queue once it is approved. Without a Status it is only an idea.
  const as = row.scheduledAt ? 'now' : row.approved ? 'queue' : 'draft'
  return { input, goes, as, at, made, isOurs, other } as const
}

/**
 * Makes the post of a row, or changes the one it had, `old`: what was changed here stays. `files`:
 * left out when they are the same as before.
 */
function postOf(
  inst: Instance,
  f: Followed,
  row: SheetPost,
  files: Files | undefined,
  old?: PostDTO,
) {
  const { input, goes, as, at, made, isOurs, other } = inputOf(inst, f, row, files, old)
  if (!old) return saveFrom(inst, f.title, goes ? as : 'draft', { ...input, at })

  const mine = asSaved(old)
  const kept = Object.fromEntries(PARTS.filter(isOurs).map((part) => [part, mine[part]]))
  const its = {
    ...mine,
    ...input,
    note: input.note ?? null,
    ...(!files && { media: mine.media }),
    ...kept,
    ...(isOurs('note') && {
      note: noteOf([old.note, other]) || null,
    }),
    id: old.id,
  }
  const longer = mine.thread.length > row.thread.length ? mine.thread : row.thread
  its.thread = threadWith(its.thread ?? [], longer, its.media)
  // In the queue already, it keeps its time there.
  const queued = made?.said.time === '' && old.status === 'scheduled' ? old.scheduledAt : null
  const is = isOurs('status') ? old.status === 'scheduled' : goes && (as !== 'draft' || !!queued)
  const time = isOurs('scheduledAt') ? old.scheduledAt : row.scheduledAt
  if (!is) return saveFrom(inst, f.title, 'draft', { ...its, scheduledAt: time })
  const stays = time ?? queued ?? (isOurs('status') ? old.scheduledAt : null)
  return saveFrom(inst, f.title, stays ? 'now' : 'queue', {
    ...its,
    at: new Date(Math.max(+(stays ?? 0), +inst.now())),
  })
}

/** A file of the library, by its id. */
const FILE_ID = /(?<![\w/-])[\da-f]{8}(-[\da-f]{4}){3}-[\da-f]{12}(?![\w-])/g

/**
 * Once, and not followed: a draft for each row of a plan, behind a link or as written (`plan`), for an
 * AI app. Those that are here already are left out, so the rest of a long one comes when asked again.
 * `stopped`: why the app may no longer add them.
 */
export async function draftsOf(
  inst: Instance,
  actor: Actor,
  {
    plan,
    channels: to,
    only,
    dayFirst = false,
  }: { plan: string; channels: string[]; only?: string[]; dayFirst?: boolean },
  stopped: () => string | undefined,
) {
  mustExist(inst, to)
  const tz = general(inst).timezone
  const link = isLink(plan.trim()) && plan.trim()
  const own = plan.replace(FILE_ID, (id) =>
    mediaRows(inst, [{ id }]).length ? `[photo ${id}]` : id,
  )
  const inWords = () => {
    const { posts, unused } = readSheet(cellsOfList(own, tz) ?? own, tz, dayFirst, '', true)
    return { rows: posts.filter((p) => !p.over), photos: {}, unused }
  }
  const got = link ? await read(inst, { link, dayFirst }, undefined, true) : inWords()
  const keyOf = (r: SheetPost) => `row-${hash([r, to, only])}`
  // Also one that came in another way. The same words at another time, or elsewhere, are another post.
  const alike = Map.groupBy(
    withTexts(
      inst,
      got.rows.flatMap((r) => r.text.normalize('NFC') || []),
    )
      .map((p) => ({ ...p, channels: get(inst, p.id).channels }))
      .filter((p) => !only || p.channels.some((id) => only.includes(id))),
    (p) => p.text,
  )
  const isHere = (r: SheetPost) => {
    if (byKey(inst, keyOf(r))) return true
    const same = (alike.get(r.text.normalize('NFC')) ?? []).filter(
      (p) => !r.scheduledAt || !p.at || +p.at === +r.scheduledAt,
    )
    if (!same.length) return false
    const { to: its } = placesOf(inst, { channels: to, only }, r)
    return same.some(
      (p) => !its.length || !p.channels.length || p.channels.some((id) => its.includes(id)),
    )
  }
  const isPast = (r: SheetPost) => !!r.scheduledAt && r.scheduledAt < inst.now()
  const rows = Array.from(new Map(got.rows.map((r) => [keyOf(r), r])).values())
  const news = rows.filter((r) => !isHere(r))
  const open = news.filter((r) => !isPast(r))
  const wrong = open.map(wrongWith).find(Boolean)
  if (wrong) throw new UserError(wrong)
  const now = open.slice(0, AT_ONCE)
  const f = { title: '', channels: to, only, become: 'draft' as const }
  const drafts = []
  for (const row of now) {
    drafts.push(inputOf(inst, f, row, await filesOf(inst, row, got.photos, stopped)).input)
    const why = stopped()
    if (why) throw new UserError(`${why} No draft was added.`)
  }
  const keys = now.map(keyOf)
  if (now.length) saveDrafts(inst, actor, { posts: drafts, of: 'rows', key: keys[0] }, keys)
  return {
    made: keys.map((key) => byKey(inst, key)!.id),
    here: rows.length - news.length,
    past: news.length - open.length,
    later: open.length - now.length,
    unused: got.unused.map((name) => cut(name, 40)).slice(0, 20),
  }
}

const tellBad = (inst: Instance, f: Followed) =>
  void notify(inst, {
    title: `${f.title} needs a look`,
    body: cut(f.error!, 160),
    url: inst.url('settings/planning'),
    tag: `sheet-bad-${f.id}`,
  }).catch((e) => inst.log.warn('push failed', errMsg(e)))
