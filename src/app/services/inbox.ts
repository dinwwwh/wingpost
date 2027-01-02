import {
  and,
  asc,
  between,
  desc,
  eq,
  gte,
  inArray,
  lte,
  ne,
  notInArray,
  type SQL,
  sql,
} from 'drizzle-orm'

import type { Actor } from '../../core/auth/provider'
import { newId } from '../../core/auth/tokens'
import { errMsg, UserError } from '../../core/errors'
import type { Instance } from '../../core/instance'
import { andList } from '../../core/words'
import { PartlyRead, type Platform, platform, type PlatformCtx } from '../platforms'
import { bytesFor, countFor, cut, linkCount, withMention } from '../platforms/count'
import { needsPublicUrl, NotThere } from '../platforms/meta'
import {
  ApiError,
  isRetryable,
  must,
  type OwnReply,
  type ReplyFile,
  sentNothing,
  type TheirReply,
} from '../platforms/types'
import { channels as channelTable, inbox, posts, postTargets } from '../schema'
import { auditReply, snip } from './audit'
import { readFailed, rest, resting } from './background'
import * as channels from './channels'
import { fileProblems } from './file-problems'
import { whyHide } from './hide-comments'
import { downloadable } from './lend'
import { mediaFiles } from './lost'
import * as media from './media'
import { channelText, firstFile } from './post-list'
import { mediaRows, missingFile, tooLong } from './post-rules'
import { smaller } from './profile'
import { notify } from './push'
import { general } from './settings'
import { toDo, unreadCount } from './to-do'
import { watched } from './watch-words'
import { answerSoon, answerTo } from './word-answer'

const byThread = (key: string) => eq(inbox.threadKey, key)
type Row = typeof inbox.$inferSelect

/** The post a reply is on: its first part, or any part of a thread. */
function postOf(inst: Instance, channelId: string, remoteId: string) {
  const find = (where: SQL) =>
    inst.db
      .select({ postId: postTargets.postId, text: channelText })
      .from(postTargets)
      .innerJoin(posts, eq(posts.id, postTargets.postId))
      .where(and(eq(postTargets.channelId, channelId), where))
      .get()
  return (
    find(eq(postTargets.remoteId, remoteId)) ??
    // Threads only (the index holds just those): a reply to someone else's post looks fast.
    find(
      sql`json_array_length(${postTargets.remoteParts}) > 1 AND EXISTS (SELECT 1 FROM json_each(${postTargets.remoteParts}) WHERE value = ${remoteId})`,
    ) ??
    // An album on Telegram is a message per file ("12,13"); comments are on the first.
    find(between(postTargets.remoteId, `${remoteId},`, `${remoteId},:`))
  )
}

/**
 * What a reply answers: our post, or (with its conversation, and `who` it is with) a message
 * already here.
 */
type Parent = {
  threadKey?: string
  who?: string | null
  postId: string | null
  text: string | null
}

const earlier = (inst: Instance, channelId: string, remoteId: string) =>
  inst.db
    .select({
      threadKey: inbox.threadKey,
      who: sql<
        string | null
      >`(select coalesce(o.author_handle, o.author_name) from inbox as o where o.thread_key = inbox.thread_key and o.mine = 0 order by o.created_at limit 1)`,
      postId: inbox.postId,
      text: inbox.postText,
    })
    .from(inbox)
    .where(and(eq(inbox.channelId, channelId), eq(inbox.remoteId, remoteId)))
    .get()

const seen = (inst: Instance, channelId: string, url: string) =>
  !!inst.db
    .select({ id: inbox.id })
    .from(inbox)
    .where(and(eq(inbox.url, url), ne(inbox.channelId, channelId)))
    .get()

/**
 * Pulls new replies from every connected channel that supports it. The background check passes
 * `due` so each channel is only asked as often as its setting says; "Check now" asks them all.
 * A channel whose checks are off is never asked. `words`: only those that can look for words.
 */
export async function sync(inst: Instance, opts: { due?: boolean; words?: boolean } = {}) {
  let added = 0,
    found = 0
  // Channels whose check failed, or is off when asked for now: named, so "no new replies" is not
  // taken to cover them.
  const failed = new Set<string>()
  const off = new Set<string>()
  const one = async (r: typeof channelTable.$inferSelect) => {
    const id = r.id
    const p = platform(r.platform)
    if (!p.fetchReplies || (opts.words && !p.watch)) return
    const wait = channels.inboxWait(inst, r)
    if (!wait) {
      if (!opts.due && !channels.cannot(inst, id, 'inbox')) off.add(id)
      return
    }
    // A minute of slack so a 5-minute setting is not skipped by a tick that comes a little early.
    const now = inst.now().getTime()
    const last = channels.lastInboxCheck(inst, id)
    if (opts.due && now - last < wait * 60_000 - 60_000) return
    if (channels.cannot(inst, id, 'inbox')) return
    // Resting after the platform asked to slow down (a limit hit by another feature too): a check
    // asked for now says it could not, rather than "no new replies".
    if (resting(inst, id)) {
      if (!opts.due) failed.add(id)
      return
    }
    // A check of this channel already under way (Check now during a background check, or twice
    // at once) is waited for, not asked again: X charges for every read.
    let busy = checking.get(inst)
    if (!busy) checking.set(inst, (busy = new Map()))
    let run = busy.get(id)
    const mine = !run
    if (!run) {
      run = check(inst, r, now).finally(() => busy.delete(id))
      busy.set(id, run)
    }
    const { n, ok } = await run
    if (!ok) failed.add(id)
    added += n
    // The check that found them tells the phone; one that only waited for it does not again.
    if (mine) found += n
  }
  // All at once, so a slow channel holds up no other.
  const rows = channels.all(inst)
  await Promise.all(rows.map(one))
  // Also when Check now found them: the phone hears of them all the same.
  if (found) void tellPhones(inst).catch((e) => inst.log.warn('push failed', errMsg(e)))
  const named = (ids: Set<string>) =>
    channels.namesOf(
      inst,
      rows.map((r) => r.id).filter((id) => ids.has(id)),
    )
  return { added, failed: named(failed), off: named(off) }
}

/** Where one conversation opens. */
export const linkTo = (inst: Instance, key: string) =>
  inst.url(`inbox?c=${encodeURIComponent(key)}`)

/**
 * One notification for all new replies: each replaces the last, so it says how many wait, with the
 * newest one's words.
 */
async function tellPhones(inst: Instance) {
  const unread = unreadCount(inst)
  const newest = inst.db
    .select()
    .from(inbox)
    .where(sql`${inbox.mine} = 0 AND ${inbox.read} = 0`)
    .orderBy(desc(inbox.createdAt))
    .limit(1)
    .get()
  if (!unread || !newest) return
  const who = `${cut(newest.authorName, 60)} on ${channels.nameOf(inst, newest.channelId)}`
  const text = cut(newest.text, 160)
  await notify(inst, {
    title: unread === 1 ? who : `${unread} unread conversations`,
    body: unread === 1 ? text : `${who}: ${text}`,
    url: unread === 1 ? linkTo(inst, newest.threadKey) : inst.url('inbox'),
    badge: toDo(inst),
    tag: 'inbox',
    about: 'news',
  })
}

const DAY = 86400_000
const tellBad = (inst: Instance, id: string) =>
  notify(inst, {
    title: `No replies from ${channels.nameOf(inst, id)} for a day`,
    body: cut(
      `They could not be checked: ${inst.settings.get(`inbox:error:${id}`, 'see the server log')}`,
      160,
    ),
    url: inst.url('inbox'),
    tag: `inbox-bad-${id}`,
  })

/** How many new replies a check stored, and whether it read them all. */
type Checked = { n: number; ok: boolean }
const checking = new WeakMap<Instance, Map<string, Promise<Checked>>>()

/** Meta allows 300 looks at the invites a day. */
const INVITES_EVERY = 10 * 60_000
/** Before the id of the post, in what an invite goes by here. */
const INVITE = 'invite:'
const nextInvites = (id: string) => `inbox:invites:${id}`

/**
 * Invites to be a collaborator on someone's post; nothing when they were looked for a moment ago.
 * `closed`: those here that did not wait any more as this began.
 */
async function invited(
  inst: Instance,
  id: string,
  p: Platform,
  ctx: PlatformCtx,
): Promise<{ list: TheirReply[]; all: boolean; closed: string[] } | undefined> {
  const next = nextInvites(id)
  const now = +inst.now()
  const wait = inst.settings.get(next, 0) - now
  if (!p.invites || (wait > 0 && wait <= DAY)) return
  try {
    const closed = inst.db
      .select({ id: inbox.remoteId })
      .from(inbox)
      .where(and(eq(inbox.channelId, id), ne(inbox.invite, 'open')))
      .all()
      .map((x) => x.id)
    const { list: got, all } = await p.invites.open(ctx)
    inst.settings.set(next, now + INVITES_EVERY)
    const list = got.map(({ id, by, text, file }): TheirReply => ({
      remoteId: INVITE + id,
      threadKey: INVITE + id,
      authorName: by || 'Someone',
      authorHandle: by ? `@${by}` : undefined,
      text: `Invites you to be a collaborator on a post${text?.trim() ? `: ${text.trim()}` : ''}`,
      // When it was sent is not told.
      createdAt: inst.now(),
      url: by ? `https://www.instagram.com/${by}/` : undefined,
      files: file
        ? [/\.mp4\b/.test(file) ? { kind: 'video' } : { kind: 'photo', picture: file }]
        : undefined,
      invite: 'open',
    }))
    return { list, all, closed }
  } catch (e) {
    ctx.log('invites', errMsg(e))
    inst.settings.set(next, now + (isRetryable(e) ? INVITES_EVERY : DAY))
  }
}

/**
 * Asks one channel for replies since its last check and stores the new ones. Why a check failed is
 * kept, to show in the Inbox, until one works.
 */
async function check(
  inst: Instance,
  r: typeof channelTable.$inferSelect,
  now: number,
): Promise<Checked> {
  const id = r.id
  const p = platform(r.platform)
  const before = channels.lastInboxCheck(inst, id)
  inst.settings.set(`inbox:last:${id}`, now)
  // From the last check, or the last week (a day where each read costs money: X) when there was
  // none or it is dated later than now (the clock was ahead): replies already here are not added twice.
  const kept = inst.settings.get(`inbox:since:${id}`, 0)
  const back = (p.inboxBackoff ? 1 : 7) * 86400_000
  const since = new Date(kept && kept <= now ? kept : now - back)
  const ctx = channels.ctxOf(inst, r)
  let stored = 0
  try {
    // A later page that failed keeps the replies read before it (X charges for every read); the
    // check still counts as failed, and the next one starts from the same place.
    let partly: PartlyRead | undefined
    const items = await p.fetchReplies!(ctx, since).catch((e) => {
      if (!(e instanceof PartlyRead)) throw e
      partly = e as PartlyRead
      return partly.read
    })
    const answers = new Set(items.map((x) => x.remoteId))
    for (const it of await watched(inst, r, p, ctx))
      // One that answers or names you as well came as that.
      if (!answers.has(it.remoteId)) items.push(it)
    const invites = await invited(inst, id, p, ctx)
    if (invites) items.push(...invites.list)
    // Many replies answer the same thing: look each one up once. An answer to a message
    // already here joins its conversation; else it belongs to our post, if it is one.
    const found = new Map<string, Parent | null>()
    const parent = (rid: string) => {
      if (!found.has(rid)) found.set(rid, earlier(inst, id, rid) ?? postOf(inst, id, rid) ?? null)
      return found.get(rid)
    }
    let n = 0
    // One write to disk for the whole batch, unless the channel was removed (or moved to another
    // account, whose inbox starts afresh) while this waited.
    const gone = inst.db.transaction(() => {
      const channel = channels.find(inst, id)
      if (channel?.accountId !== r.accountId) return true
      // Oldest first (platforms send newest first), so an answer finds what it answers.
      for (const it of items.toSorted((a, b) => +a.createdAt - +b.createdAt)) {
        if (it.mine) {
          const about = parent(it.postRemoteId)
          if (about?.threadKey) {
            keepOwn(inst, channel, it, about.threadKey, about)
            found.set(it.remoteId, about)
          }
          continue
        }
        // Another account of yours, or another server, found it before.
        if (it.foundBy && it.url && seen(inst, id, it.url)) continue
        const post = it.postRemoteId ? parent(it.postRemoteId) : null
        // Per channel: one message reaching two of your accounts is two conversations. Someone
        // answering another person's message starts a conversation of their own.
        const joins = post?.threadKey && post.who === (it.authorHandle ?? it.authorName)
        const threadKey = joins ? post.threadKey! : `${id}:${it.threadKey}`
        const newOne = newId()
        // Only what stands under a post of yours.
        const hides = p.hide && !it.foundBy
        const r = inst.db
          .insert(inbox)
          .values({
            id: newOne,
            channelId: id,
            remoteId: it.remoteId,
            threadKey,
            postId: post?.postId ?? null,
            postText: post?.text ?? null,
            authorName: it.authorName,
            authorHandle: it.authorHandle ?? null,
            // A photo or video alone still shows as something.
            text: it.text.trim() || onlyFiles(it.files),
            replyRef: it.replyRef,
            createdAt: it.createdAt,
            url: it.url ?? null,
            files: it.files?.length ? it.files : null,
            hidden: it.hidden,
            foundBy: it.foundBy,
            invite: it.invite,
            read: it.unwanted,
            done: it.unwanted,
          })
          // Here already: its author may have changed the words since.
          .onConflictDoUpdate({
            target: [inbox.channelId, inbox.remoteId],
            set: { text: sql`excluded.text`, replyRef: sql`excluded.reply_ref` },
            setWhere: sql`${inbox.mine} = 0 AND ${inbox.text} <> excluded.text`,
          })
          .returning()
          .get()
        // New, or with other words than before.
        if (r && hides && reachable(p, it) && !it.hidden && !it.unwanted && whyHide(inst, it.text))
          inst.jobs.enqueue('inbox.hide', { id: r.id }, { maxAttempts: 4 })
        if (r?.id !== newOne) continue
        // Not for one that is hidden in a moment.
        const answer = !it.unwanted && !(hides && whyHide(inst, it.text)) && answerTo(inst, r)
        if (answer) answerSoon(inst, r.id)
        // Nobody is told of one they asked not to see, or that gets its answer by itself.
        if (!it.unwanted && !answer) n++
        // A reply to this one, later in the batch, joins its conversation.
        found.set(it.remoteId, {
          threadKey,
          who: it.authorHandle ?? it.authorName,
          postId: post?.postId ?? null,
          text: post?.text ?? null,
        })
      }
      if (invites) {
        const waiting = invites.list.map((x) => x.remoteId)
        const change = (set: Partial<Row>, ...which: SQL[]) =>
          inst.db
            .update(inbox)
            .set(set)
            .where(and(eq(inbox.channelId, id), ...which))
            .returning({ id: inbox.id })
            .all().length
        // Answered in the platform's own app, or taken back.
        if (invites.all)
          change(
            { invite: 'gone', read: true, done: true },
            eq(inbox.invite, 'open'),
            notInArray(inbox.remoteId, waiting),
          )
        // Sent again.
        const again = invites.closed.filter((x) => waiting.includes(x))
        n += change(
          { invite: 'open', read: false, done: false, createdAt: inst.now() },
          inArray(inbox.remoteId, again),
        )
      }
      return false
    })
    if (gone) return { n: 0, ok: true }
    stored = n
    if (partly) throw partly
    inst.settings.set(`inbox:since:${id}`, now - 10 * 60_000)
    channels.setSpent(inst, r, null)
    inst.settings.delete(`inbox:error:${id}`)
    inst.settings.delete(`inbox:bad:${id}`)
    // Checks in a row that found nothing new: see channels.inboxWait.
    const quiet = inst.settings.get(`inbox:quiet:${id}`, 0)
    inst.settings.set(`inbox:quiet:${id}`, n ? 0 : Math.min(quiet + 1, 10))
    return { n, ok: true }
  } catch (caught) {
    readFailed(inst, ctx, 'inbox', caught instanceof PartlyRead ? caught.cause : caught)
    // When the failures in a row began. A day of them is told once, by the check that completes it:
    // someone who waits for notifications would only think that nobody answers.
    const bad = inst.settings.get(`inbox:bad:${id}`, 0) || now
    inst.settings.set(`inbox:bad:${id}`, bad)
    if (now - bad >= DAY && before - bad < DAY && !channels.cannot(inst, id, 'inbox'))
      void tellBad(inst, id).catch((e) => inst.log.warn('push failed', errMsg(e)))
    return { n: stored, ok: false }
  }
}

/**
 * Keeps an answer you gave in the platform's own app, so its conversation is not left waiting for
 * one. Those sent from here are kept already, or about to be.
 */
function keepOwn(
  inst: Instance,
  channel: typeof channelTable.$inferSelect,
  it: OwnReply,
  key: string,
  on: Parent,
) {
  const thread = inst.db.select().from(inbox).where(byThread(key)).all()
  // Without the names it begins with, as those sent from here.
  const plain = (words: string) => words.replace(/^(@[\w.@-]+\s+)+/, '').trim()
  const text = plain(it.text) || onlyFiles(it.files)
  const sent = thread.some(
    (m) =>
      m.mine &&
      (plain(m.text) || m.text) === text &&
      Math.abs(+m.createdAt - +it.createdAt) < SAME_REPLY_MS,
  )
  if (sent || replying.get(inst)?.has(key)) return
  const kept = inst.db
    .insert(inbox)
    .values({
      id: newId(),
      channelId: channel.id,
      remoteId: it.remoteId,
      threadKey: key,
      postId: on.postId,
      postText: on.text,
      authorName: channel.accountName ?? general(inst).workspaceName,
      text,
      mine: true,
      read: true,
      done: thread.every((m) => m.done),
      createdAt: it.createdAt,
      url: it.url,
      files: it.files?.length ? it.files : null,
    })
    .onConflictDoNothing()
    .returning({ id: inbox.id })
    .get()
  if (kept)
    inst.db
      .update(inbox)
      .set({ read: true })
      .where(and(byThread(key), eq(inbox.mine, false), lte(inbox.createdAt, it.createdAt)))
      .run()
}

/** A conversation as lists show it, from its messages in time order. */
function summary(key: string, msgs: Row[]) {
  const theirs = msgs.filter((m) => !m.mine)
  const first = theirs[0] ?? msgs[0]
  const last = msgs.at(-1)!
  return {
    key,
    channelId: first.channelId,
    author: first.authorName,
    handle: first.authorHandle,
    // Whole characters: an emoji is never cut in half.
    snippet: cut(last.text, 140),
    // The last words are yours.
    mine: last.mine,
    // When they last wrote: your reply does not move it.
    at: (theirs.at(-1) ?? last).createdAt,
    unread: theirs.some((m) => !m.read),
    // A late message can be dated before the last one: the count still says it came.
    count: msgs.length,
    // A new reply is not done, so it opens a finished conversation again.
    done: msgs.every((m) => m.done),
    postText: first.postText,
    postId: msgs.find((m) => m.postId)?.postId ?? null,
    // A post that tags you, or a comment on dev.to: an app may not answer there.
    onlyThere: !!theirs.length && !theirs.some((m) => m.replyRef),
    // Once answered, or once they wrote again, it no longer fits.
    suggestion: last.mine ? null : last.suggestion,
    /** They did not write to you: it has this word you watch for. */
    foundBy: theirs.every((m) => m.foundBy) ? first.foundBy : null,
    invite: first.invite,
  }
}
/** What a reply without words says in lists and notifications. */
const onlyFiles = (files?: ReplyFile[] | null) =>
  !files?.length
    ? '(No text, only media)'
    : files.length > 1
      ? `(${files.length} files)`
      : { photo: '(Photo)', video: '(Video)', gif: '(GIF)' }[files[0].kind]

const messages = (msgs: Row[]) =>
  msgs.map((m) => ({
    id: m.id,
    mine: m.mine,
    author: m.authorName,
    // Its files say it themselves here.
    text: m.files && m.text === onlyFiles(m.files) ? '' : m.text,
    files:
      m.files?.map((f) => ({ kind: f.kind, alt: f.alt ?? '', shown: !!(f.picture ?? f.media) })) ??
      [],
    url: m.url,
    at: m.createdAt,
    liked: !!m.liked,
    hidden: m.hidden,
  }))

/** A small copy of file `n` of a reply, or null: its address on the platform may have ended. */
export async function picture(inst: Instance, id: string, n: number) {
  const m = inst.db.select({ files: inbox.files }).from(inbox).where(eq(inbox.id, id)).get()
  const f = m?.files?.[n]
  // Sent from here: as long as it is in the library.
  const [own] = f?.media ? mediaRows(inst, [{ id: f.media }]) : []
  if (own) return media.thumb(inst, own.fileKey)
  const from = f?.picture
  if (!from) return null
  return smaller(inst, from).catch((e) => {
    inst.log.warn('reply picture', errMsg(e))
    return null
  })
}

/**
 * Conversations, those they wrote in last first, with counts for the filters. `withMessages` adds each listed one's
 * messages; `limit` keeps the newest few, and `more` says some were left out.
 */
export function threads(
  inst: Instance,
  opts: {
    filter?: 'all' | 'unread' | 'done'
    channels?: string[]
    /** Only conversations about this post of yours. The counts too. */
    post?: string
    /** Only conversations with all these words, in a message or a name. The counts too. */
    q?: string
    withMessages?: boolean
    limit?: number
    /** `next` from an earlier page: the conversations after it, whatever moved to the top since. */
    after?: string
  } = {},
) {
  // One row per conversation, worked out in SQL: the inbox only grows, and this runs every minute.
  // Yours do not count: answered from the oldest up, each stays where it was in the list.
  const last = sql<number>`coalesce(max(iif(${inbox.mine}, null, ${inbox.createdAt})), max(${inbox.createdAt}))`
  const q = opts.q?.trim()
  const all = inst.db
    .select({
      key: inbox.threadKey,
      last,
      channelId: sql<string>`min(${inbox.channelId})`,
      unread: sql<boolean>`max(${inbox.mine} = 0 AND ${inbox.read} = 0) = 1`,
      done: sql<boolean>`min(${inbox.done}) = 1`,
    })
    .from(inbox)
    .groupBy(inbox.threadKey)
    .having(
      and(
        opts.post ? sql`max(${inbox.postId} = ${opts.post})` : undefined,
        q
          ? sql`has_words(group_concat(concat_ws(' ', ${inbox.authorName}, ${inbox.authorHandle}, ${inbox.text}), ' '), ${q})`
          : undefined,
      ),
    )
    .orderBy(desc(last), desc(inbox.threadKey))
    .all()
  const open = all.filter((t) => !t.done)
  const counts = {
    all: open.length,
    unread: open.filter((t) => t.unread).length,
    done: all.length - open.length,
    byChannel: {} as Record<string, number>,
  }
  for (const t of open) counts.byChannel[t.channelId] = (counts.byChannel[t.channelId] ?? 0) + 1
  const f = opts.filter ?? 'all'
  const shown = (f === 'done' ? all.filter((t) => t.done) : open).filter(
    (t) => (f !== 'unread' || t.unread) && (opts.channels?.includes(t.channelId) ?? true),
  )
  const cursor = (t: (typeof all)[number]) => `${t.last}:${t.key}`
  let from = 0
  if (opts.after) {
    const at = Number(opts.after.split(':')[0])
    const key = opts.after.slice(opts.after.indexOf(':') + 1)
    from = shown.findIndex((t) => t.last < at || (t.last === at && t.key < key))
    if (from < 0) from = shown.length
  }
  const page = shown.slice(from, opts.limit === undefined ? undefined : from + opts.limit)
  // Messages only for the conversations listed.
  const rows = page.length
    ? inst.db
        .select({ m: inbox, n: sql<number>`rowid` })
        .from(inbox)
        .where(
          inArray(
            inbox.threadKey,
            page.map((t) => t.key),
          ),
        )
        .orderBy(asc(inbox.createdAt))
        .all()
    : []
  const byKey = Map.groupBy(rows, (r) => r.m.threadKey)
  const list = page.map(({ key }) => {
    const rs = byKey.get(key)!
    const msgs = rs.map((r) => r.m)
    return {
      ...summary(key, msgs),
      messages: opts.withMessages ? messages(msgs) : undefined,
      latest: latestOf(rs),
    }
  })
  const more = shown.length > from + list.length
  const newest = inst.db
    .select({ id: inbox.id })
    .from(inbox)
    .orderBy(desc(sql`rowid`))
    .get()?.id
  return { threads: list, counts, more, next: more ? cursor(page.at(-1)!) : undefined, newest }
}

/** The message that came in last (a late one can be dated earlier): what Done sends as `seen`. */
const latestOf = (rows: { m: Row; n: number }[]) => rows.reduce((a, b) => (b.n > a.n ? b : a)).m.id

/** The post a conversation is about, while it is here: its link there, and its first photo or video. */
function postIn(inst: Instance, channelId: string, postId: string | null) {
  if (!postId) return null
  const tg = inst.db
    .select({ url: postTargets.remoteUrl })
    .from(postTargets)
    .where(and(eq(postTargets.postId, postId), eq(postTargets.channelId, channelId)))
    .get()
  if (!tg) return null
  return { url: tg.url, file: firstFile(inst, postId) }
}

export function thread(inst: Instance, key: string) {
  const rows = inst.db
    .select({ m: inbox, n: sql<number>`rowid` })
    .from(inbox)
    .where(byThread(key))
    .orderBy(asc(inbox.createdAt))
    .all()
  if (!rows.length) throw new UserError('Conversation not found', 'NOT_FOUND')
  const msgs = rows.map((r) => r.m)
  const latest = latestOf(rows)
  // Who a reply here names first, so the page counts the reply as sent.
  const to = msgs.findLast((m) => !m.mine && m.replyRef)
  const ch = channels.find(inst, msgs[0].channelId)
  const p = ch && platform(ch.platform)
  const mention = (to && p?.replyMention?.(to.replyRef!)) || null
  const warning = (to && p?.replyWarning?.(to.replyRef!)) || null
  const isPrivate = !!to && !!p?.replyPrivate?.(to.replyRef!)
  const about = summary(key, msgs)
  const post = postIn(inst, about.channelId, about.postId)
  const can = {
    canLike: !!p?.like && !about.onlyThere,
    canHide: !!p?.hide && (!about.onlyThere || !p.reply) && !about.foundBy,
    // Where an app cannot answer, it cannot delete an answer either.
    canDelete: !!(p?.removeReply ?? (p?.reply && p.remove)),
    canPhoto: !!p?.replyPhoto,
  }
  return { ...about, messages: messages(msgs), ...can, post, mention, warning, isPrivate, latest }
}

/** One of their messages, and its platform. */
function theirs(inst: Instance, id: string) {
  const m = inst.db.select().from(inbox).where(eq(inbox.id, id)).get()
  if (!m || m.mine) throw new UserError('Message not found', 'NOT_FOUND')
  const p = channels.platformOf(inst, m.channelId)
  if (!reachable(p, m)) throw onlyThere(p)
  return { m, p }
}

/** An app may do something with it: where it may answer others but not this, it may do nothing. */
const reachable = (p: Platform, m: { replyRef?: string | null }) => !!m.replyRef || !p.reply

const onlyThere = (p: Platform) =>
  new UserError(`${p.name} lets no app answer this. Answer it there.`)

/** Someone deleted their message there: told in plain words. */
const orGone = (e: unknown, m: Row, name: string) =>
  e instanceof NotThere || (e instanceof ApiError && e.status === 404)
    ? new UserError(
        m.invite
          ? 'This invite is not open any more.'
          : `${m.authorName}'s message is no longer on ${name}. It was probably deleted.`,
        undefined,
        undefined,
        e,
      )
    : e

/** Asks a message's platform for something. */
function ask<T>(inst: Instance, m: Row, what: (ctx: PlatformCtx) => Promise<T>) {
  const why = channels.cannot(inst, m.channelId, 'inbox')
  if (why) throw new UserError(why)
  const ctx = channels.ctxFor(inst, m.channelId)
  return channels.told(
    ctx,
    what(ctx).catch((e) => {
      rest(inst, ctx, e)
      throw orGone(e, m, channels.nameOf(inst, m.channelId))
    }),
  )
}

/** Likes one of their messages on its platform, or takes the like back. */
export async function like(inst: Instance, actor: Actor, id: string, on: boolean) {
  const { m, p } = theirs(inst, id)
  if (!p.like) throw new UserError(`${p.name} does not let an app like a reply.`)
  if (!!m.liked === on) return thread(inst, m.threadKey)
  const made = await ask(inst, m, (ctx) =>
    p.like!(ctx, { id: m.remoteId, ref: m.replyRef!, liked: m.liked }, on),
  )
  inst.db
    .update(inbox)
    .set({ liked: on ? made || '1' : null })
    .where(eq(inbox.id, id))
    .run()
  inst.audit.add(
    actor,
    on ? 'inbox.like' : 'inbox.unlike',
    `${on ? 'Liked' : 'Took back the like on'} a reply from ${m.authorName} on ${channels.nameOf(inst, m.channelId)}`,
    m.threadKey,
  )
  return thread(inst, m.threadKey)
}

/** Accepts an invite to be a collaborator on someone's post, or declines it. */
export async function answerInvite(inst: Instance, actor: Actor, key: string, yes: boolean) {
  const m = inst.db
    .select()
    .from(inbox)
    .where(and(byThread(key), eq(inbox.invite, 'open')))
    .get()
  const invites = m && channels.platformOf(inst, m.channelId).invites
  if (!invites) throw new UserError('This invite is not open any more.', 'CONFLICT')
  await ask(inst, m, (ctx) => invites.answer(ctx, m.remoteId.slice(INVITE.length), yes))
  // A list read at once may still have it.
  inst.settings.set(nextInvites(m.channelId), +inst.now() + INVITES_EVERY)
  inst.db
    .update(inbox)
    .set({ invite: yes ? 'yes' : 'no', read: true, done: true })
    .where(eq(inbox.id, m.id))
    .run()
  inst.audit.add(
    actor,
    'inbox.invite',
    `${yes ? 'Accepted' : 'Declined'} the invite of ${m.authorName} to be a collaborator with ${channels.nameOf(inst, m.channelId)}`,
    key,
  )
  return thread(inst, key)
}

/** The channel of one of their messages. */
export const channelOf = (inst: Instance, id: string) => theirs(inst, id).m.channelId

/** Hides one of their messages from other people on its platform, and is done with it; or shows it again. */
export async function hide(inst: Instance, actor: Actor, id: string, on: boolean) {
  const { m, p } = theirs(inst, id)
  if (!p.hide) throw new UserError(`${p.name} does not let Wingpost hide a reply.`)
  if (m.hidden === on) return thread(inst, m.threadKey)
  await ask(inst, m, (ctx) => p.hide!(ctx, { id: m.remoteId, ref: m.replyRef! }, on))
  inst.db.update(inbox).set({ hidden: on, done: on, read: true }).where(eq(inbox.id, id)).run()
  inst.audit.add(
    actor,
    on ? 'inbox.hide' : 'inbox.unhide',
    `${on ? 'Hid' : 'Showed'} a reply from ${m.authorName} on ${channels.nameOf(inst, m.channelId)}`,
    m.threadKey,
  )
  return thread(inst, m.threadKey)
}

/** Hides one that has what the person wants no one else to see. It still waits for an answer. */
export async function hideForMe(inst: Instance, id: string) {
  const m = inst.db.select().from(inbox).where(eq(inbox.id, id)).get()
  const why = m && !m.hidden && whyHide(inst, m.text)
  if (!why) return
  const p = channels.platformOf(inst, m.channelId)
  await ask(inst, m, (ctx) => p.hide!(ctx, { id: m.remoteId, ref: m.replyRef! }, true))
  inst.db.update(inbox).set({ hidden: true }).where(eq(inbox.id, id)).run()
  inst.audit.add(
    null,
    'inbox.hide',
    `Hid a reply from ${m.authorName} on ${channels.nameOf(inst, m.channelId)}: ${why}`,
    m.threadKey,
  )
}

/** No more tries: others still see it, so the person is told. */
export function hideFailed(inst: Instance, id: string, why: string) {
  const m = inst.db.select().from(inbox).where(eq(inbox.id, id)).get()
  if (!m || m.hidden) return
  const line = channels.line(channels.nameOf(inst, m.channelId), why)
  const what = `Could not hide a reply from ${m.authorName}. ${line}`
  inst.audit.add(null, 'inbox.hide.failed', what, m.threadKey)
  notify(inst, {
    title: 'A comment is not hidden',
    body: what,
    url: inst.url(`inbox?c=${encodeURIComponent(m.threadKey)}`),
    // One for a channel that hides nothing, not one for each comment.
    tag: `hide-${m.channelId}`,
  }).catch(() => {})
}

/** Deletes a reply of your own, on its platform and here. */
export async function removeReply(inst: Instance, actor: Actor, id: string) {
  const m = inst.db.select().from(inbox).where(eq(inbox.id, id)).get()
  if (!m?.mine) throw new UserError('Reply not found', 'NOT_FOUND')
  const p = channels.platformOf(inst, m.channelId)
  await ask(inst, m, async (ctx) => {
    if (p.removeReply) await p.removeReply(ctx, m.remoteId)
    else if (p.reply && p.remove)
      await p.remove(ctx, { id: m.remoteId, i: 0, first: m.remoteId, at: m.createdAt, alone: true })
    else throw new UserError(`${p.name} does not let Wingpost delete a reply.`)
  })
  inst.db.delete(inbox).where(eq(inbox.id, id)).run()
  inst.audit.add(
    actor,
    'inbox.delete',
    `Deleted a reply on ${channels.nameOf(inst, m.channelId)}: “${snip(m.text)}”`,
    m.threadKey,
  )
  return thread(inst, m.threadKey)
}

/**
 * The messages on screen, when `seen` is the thread's `latest` there: a message of theirs that came
 * in after it was not seen. Your own replies (from another device or an agent) count as seen.
 */
function onScreen(inst: Instance, key: string, seen: string | undefined) {
  const upTo =
    seen &&
    inst.db
      .select({ n: sql<number>`rowid` })
      .from(inbox)
      .where(and(byThread(key), eq(inbox.id, seen)))
      .get()?.n
  return upTo ? sql`(rowid <= ${upTo} or ${inbox.mine} = 1)` : undefined
}

/** What someone else (an agent, another device) answered since `seen` was on screen. */
function answeredSince(inst: Instance, key: string, seen = '') {
  const read = inst.db
    .select({ n: sql<number>`rowid`, at: inbox.createdAt })
    .from(inbox)
    .where(and(byThread(key), eq(inbox.id, seen)))
    .get()
  return (
    read &&
    inst.db
      .select({ text: inbox.text })
      .from(inbox)
      // An older one may only have come in late.
      .where(
        and(
          byThread(key),
          eq(inbox.mine, true),
          gte(inbox.createdAt, read.at),
          sql`rowid > ${read.n}`,
        ),
      )
      .orderBy(desc(sql`rowid`))
      .limit(1)
      .get()?.text
  )
}

export function markRead(inst: Instance, key: string, seen?: string) {
  inst.db
    .update(inbox)
    .set({ read: true })
    .where(and(byThread(key), onScreen(inst, key, seen)))
    .run()
}
/**
 * Marks every conversation read, or those about one post or on some channels, up to the message that
 * came in last (`newest`) when it was asked.
 */
export function markAllRead(
  inst: Instance,
  actor: Actor,
  { newest, post, channels: only }: { newest: string; post?: string; channels?: string[] },
) {
  const upTo = inst.db
    .select({ n: sql`rowid` })
    .from(inbox)
    .where(eq(inbox.id, newest))
  const read = inst.db
    .update(inbox)
    .set({ read: true })
    .where(
      and(
        eq(inbox.mine, false),
        eq(inbox.read, false),
        sql`rowid <= ${upTo}`,
        // Whole conversations, as the list shows them.
        post
          ? inArray(
              inbox.threadKey,
              inst.db.select({ key: inbox.threadKey }).from(inbox).where(eq(inbox.postId, post)),
            )
          : undefined,
        only ? inArray(inbox.channelId, only) : undefined,
      ),
    )
    .returning({ about: inbox.postText })
    .all()
  const which = [
    'every conversation',
    post && `about “${snip(read[0]?.about ?? '')}”`,
    only && `on ${andList(channels.namesOf(inst, only))}`,
  ]
  if (read.length)
    inst.audit.add(actor, 'inbox.read', `Marked ${which.filter(Boolean).join(' ')} as read`)
  return { ok: true }
}

/**
 * Finishes a conversation, or opens it again. `seen`: its `latest` as last read. One that came in
 * after it stays unread, and keeps it open.
 */
export function setDone(inst: Instance, actor: Actor, key: string, done: boolean, seen?: string) {
  const was = thread(inst, key).done
  inst.db
    .update(inbox)
    .set({ done })
    .where(and(byThread(key), done ? onScreen(inst, key, seen) : undefined))
    .run()
  markRead(inst, key, seen)
  const t = thread(inst, key)
  const who = `the conversation with ${t.author} on ${channels.nameOf(inst, t.channelId)}`
  // Logged only when it changed.
  if (t.done !== was)
    inst.audit.add(
      actor,
      t.done ? 'inbox.done' : 'inbox.reopen',
      t.done ? `Marked ${who} as done` : `Reopened ${who}`,
      key,
    )
  return { ok: true, done: t.done }
}

/** A photo that goes with a reply: its id in the library, and its alt text when changed for this reply. */
export type ReplyPhoto = { id: string; alt?: string }

/** Conversations with a reply on its way, per server. */
const replying = new WeakMap<Instance, Set<string>>()
/** The message each conversation's last reply answered, per server. */
const answered = new WeakMap<Instance, Map<string, string>>()
/** The same reply sent again this soon is a retry (an agent that lost the answer): sent once. */
const SAME_REPLY_MS = 10 * 60_000

/**
 * Sends a reply for `actor` and logs it. It answers their newest message on screen (`seen`, as for
 * Done), or their newest one.
 */
export async function reply(
  inst: Instance,
  actor: Actor | null,
  key: string,
  text: string,
  seen?: string,
  photo?: ReplyPhoto,
) {
  if (!text.trim() && !photo) throw new UserError('Write a reply first.')
  text = text.trim() && text.normalize('NFC') // as posts are saved
  const to = inst.db
    .select()
    .from(inbox)
    .where(and(byThread(key), eq(inbox.mine, false), onScreen(inst, key, seen)))
    .orderBy(desc(inbox.createdAt))
    .limit(1)
    .get()
  if (!to) throw new UserError('Conversation not found', 'NOT_FOUND')
  // A retry: the last one stored is this reply, sent to the same message (a message of theirs
  // that came in after it ends the window, even when it was written a little before).
  const last = inst.db
    .select()
    .from(inbox)
    .where(and(byThread(key), onScreen(inst, key, seen)))
    .orderBy(desc(sql`rowid`))
    .limit(1)
    .get()
  const was = answered.get(inst)?.get(key) ?? to.id
  if (
    last?.mine &&
    last.text === (text || onlyFiles(last.files)) &&
    last.files?.[0]?.media === photo?.id &&
    (photo?.alt ?? last.files?.[0]?.alt) === last.files?.[0]?.alt &&
    +inst.now() - +last.createdAt < SAME_REPLY_MS &&
    was === to.id
  )
    return thread(inst, key)
  const other = answeredSince(inst, key, seen)
  if (other)
    throw new UserError(
      `It was answered meanwhile: “${snip(other)}”. Yours was not sent.`,
      'CONFLICT',
    )
  let busy = replying.get(inst)
  if (!busy) replying.set(inst, (busy = new Set()))
  if (busy.has(key))
    throw new UserError(
      'A reply to this conversation is on its way. Try again in a moment.',
      'CONFLICT',
    )
  busy.add(key)
  try {
    return await send(inst, actor, key, text, to, seen, photo)
  } finally {
    busy.delete(key)
  }
}

/** Keeps a reply to their newest message (an AI agent's, say) for someone to look over and send. */
export function suggest(inst: Instance, actor: Actor, key: string, raw: string, seen: string) {
  const text = raw.trim().normalize('NFC')
  if (!text) throw new UserError('Write a reply first.')
  if (thread(inst, key).latest !== seen)
    throw new UserError('A new message came in since you read it. Read it again.', 'CONFLICT')
  const last = inst.db
    .select()
    .from(inbox)
    .where(byThread(key))
    .orderBy(desc(inbox.createdAt))
    .limit(1)
    .get()!
  if (last.mine) throw new UserError('This conversation is answered already.')
  const { name } = checkReply(inst, last, text)
  inst.db
    .update(inbox)
    .set({ suggestion: { text, by: actor.name } })
    .where(eq(inbox.id, last.id))
    .run()
  auditReply(inst, actor, key, { author: last.authorName, channel: name }, text, true)
  return thread(inst, key)
}

/** Refuses a reply its channel would not take. */
function checkReply(inst: Instance, target: Row, text: string) {
  const ref = target.replyRef
  const id = target.channelId
  const p = channels.platformOf(inst, id)
  if (!ref) throw onlyThere(p)
  const name = channels.nameOf(inst, id)
  if (!p.reply) throw new UserError(`${p.name} replies are not supported yet.`)
  const why = channels.cannot(inst, id, 'inbox')
  if (why) throw new UserError(why)
  const row = channels.row(inst, id)
  // Your own server, as in "@you@server": someone there can be named without it.
  const sent = withMention(p.replyMention?.(ref), text, row.accountHandle?.split('@')[2])
  const over =
    countFor(p.look ?? p.id, sent) +
    countFor(p.look ?? p.id, p.replyWarning?.(ref) ?? '') -
    channels.limitsOf(inst, row).commentLimit
  if (over > 0) throw new UserError(`${tooLong('The reply', over)} for ${name}.`)
  const bytes = p.maxBytes ? bytesFor(p.look ?? p.id, sent) : 0
  if (p.maxBytes && bytes > p.maxBytes)
    throw new UserError(
      `The reply is ${bytes} bytes; ${name} takes at most ${p.maxBytes}. Use fewer emoji.`,
    )
  const links = linkCount(sent)
  if (p.maxLinks && links > p.maxLinks)
    throw new UserError(`The reply has ${links} links; ${name} takes at most ${p.maxLinks}.`)
  return { name, p }
}

/** The photo as its channel takes it. */
async function photoFor(inst: Instance, target: Row, { id, alt }: ReplyPhoto) {
  const p = channels.platformOf(inst, target.channelId)
  const name = channels.nameOf(inst, target.channelId)
  if (!p.replyPhoto) throw new UserError(`${name} takes no photo in a reply.`)
  const [row] = mediaRows(inst, [{ id }])
  if (!row)
    throw new UserError('The photo is not in the media library: it was deleted. Add it again.')
  if (row.kind !== 'image') throw new UserError('A reply takes a photo or a GIF, not a video.')
  const file = { ...row, alt: alt ?? row.alt }
  const { media: takes } = channels.limitsOf(inst, channels.row(inst, target.channelId))
  const wrong =
    missingFile(inst, file) ??
    (takes.byUrl && !downloadable(inst) ? needsPublicUrl(name) : undefined) ??
    fileProblems(name, p, takes, [file], undefined, file.ai)[0]
  if (wrong) throw new UserError(wrong)
  const [ready] = mediaFiles(inst, [file])
  return takes.byUrl ? ready : media.fit(ready, takes)
}

async function send(
  inst: Instance,
  actor: Actor | null,
  key: string,
  text: string,
  target: Row,
  seen?: string,
  photo?: ReplyPhoto,
) {
  const ref = target.replyRef!
  const id = target.channelId
  const { name, p } = checkReply(inst, target, text)
  const account = channels.find(inst, id)?.accountId
  const file = photo && (await photoFor(inst, target, photo))
  // Making the photo smaller takes a while.
  if (channels.find(inst, id)?.accountId !== account)
    throw new UserError(`${name} moved to another account meanwhile. Nothing was sent.`, 'CONFLICT')
  const files: ReplyFile[] | undefined = file && [
    { kind: file.mime === 'image/gif' ? 'gif' : 'photo', media: file.id, alt: file.alt },
  ]
  const said = text || onlyFiles(files)
  const ctx = channels.ctxFor(inst, id)
  const r = await channels.told(
    ctx,
    Promise.resolve(file && p.replyPhoto!(ctx, file))
      .catch((e) => {
        throw sentNothing(e)
      })
      .then((ready) => p.reply!(ctx, ref, text, ready))
      .then((r) => ({ ...r, id: must(r.id, name) }))
      .catch((e) => {
        rest(inst, ctx, e)
        // It may be out: sent again, it would be there twice.
        if (!channels.answered(e))
          throw new UserError(
            `Not sure ${name} got the reply. Check ${name} before you send it again.`,
          )
        throw orGone(e, target, name)
      }),
  )
  // Out, so Activity says so whatever happens next.
  auditReply(inst, actor, key, { author: target.authorName, channel: name }, said)
  // The account was removed, or moved to another one, while the reply went out: it is out, but
  // there is nowhere to keep it (the new account's inbox starts afresh).
  const ch = channels.find(inst, id)
  if (!ch) throw new UserError(`The reply went out, but ${name} was removed meanwhile.`, 'CONFLICT')
  if (ch.accountId !== account)
    throw new UserError(
      `The reply went out from the account ${name} had before: it moved to another account meanwhile.`,
      'CONFLICT',
    )
  try {
    inst.db
      .insert(inbox)
      .values({
        id: newId(),
        channelId: id,
        remoteId: r.id,
        threadKey: key,
        postId: target.postId,
        postText: target.postText,
        // Sent from the connected account, so it carries the account's name.
        authorName: ch.accountName ?? general(inst).workspaceName,
        text: said,
        files,
        mine: true,
        saidWord: !actor,
        createdAt: inst.now(),
        read: true,
        // Answering a finished conversation keeps it finished, also one finished while this went out.
        done:
          inst.db.select({ done: inbox.done }).from(inbox).where(eq(inbox.id, target.id)).get()
            ?.done ?? target.done,
      })
      .run()
  } catch (e) {
    // A full disk. Told only that nothing was saved, they would send it again.
    inst.log.error('Could not keep a reply that went out', e)
    throw new UserError('The reply went out, but could not be saved here. Do not send it again.')
  }
  let sentTo = answered.get(inst)
  if (!sentTo) answered.set(inst, (sentTo = new Map()))
  sentTo.set(key, target.id)
  markRead(inst, key, seen)
  return thread(inst, key)
}
