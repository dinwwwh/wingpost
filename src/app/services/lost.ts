import { and, eq, inArray, isNull, like, lte } from 'drizzle-orm'

import { sha256 } from '../../core/auth/tokens'
import { columnsOfBoth } from '../../core/db'
import { errMsg } from '../../core/errors'
import type { Instance } from '../../core/instance'
import { settings } from '../../core/schema'
import { shift } from '../../core/time'
import { companiesIn, fromChannel } from '../from-channel'
import { type Platform, platform, type PlatformCtx, platformFor } from '../platforms'
import { askFor, filesPerPart, onChannel, textFor } from '../platforms/count'
import type { MediaFile, PublishPart } from '../platforms/types'
import { posts, postTargets } from '../schema'
import * as channels from './channels'
import { codeOf } from './counted-links'
import { linkFor } from './lend'
import * as media from './media'
import { mediaOf } from './post-list'
import { madeWithAi, shownAs } from './post-rules'
import { general } from './settings'
import { isSilent } from './video-file'

// An item sent whose answer never came (a timeout, a crash), or due before a restore, may be out. Here a platform is asked.

type Post = typeof posts.$inferSelect
type Target = typeof postTargets.$inferSelect

/** The post as one channel gets it, with the files it takes there. */
export function postOn(post: Post, rows: ReturnType<typeof mediaOf>, channelId: string) {
  const { thread, files } = onChannel(channelId, post, rows)
  return { post: { ...post, thread }, rows: files }
}

/** What of a channel's place in a post its words depend on. */
type Sent = Pick<Target, 'channelId' | 'textOverride' | 'sites' | 'people' | 'linksVia'>

/**
 * The words of each item a channel gets, in order: the post, its thread, then the first comment.
 * A story has an item for each of its `files`. Its text stays here, as a note, unless it is to show.
 */
export function itemsOf(
  inst: Instance,
  p: Platform,
  post: Post,
  tg: Sent,
  files: number,
): string[] {
  const texts = post.story
    ? Array.from({ length: files }, () => (p.storyText && post.storyText ? post.text : ''))
    : textFor(p.threads, tg.textOverride ?? post.text, post.thread)
  const items = texts.map(saidOn(inst, p, post, tg))
  // One under an article is no article.
  if (!post.story && p.firstComment && post.firstComment?.trim())
    items.push(saidOn(inst, platform(p.id), post, tg)(post.firstComment))
  return items
}

/** A text as this channel gets it. */
const saidOn = (inst: Instance, p: Platform, post: Post, tg: Sent) => {
  const own = { sites: tg.sites ?? [], people: tg.people ?? [], linksVia: tg.linksVia }
  return (text: string) =>
    fromChannel(text, p.look ?? p.id, own, (url) => codeOf(inst, post.id, tg.channelId, url))
}

type FileData = Omit<MediaFile, 'file' | 'publicUrl' | 'silent' | 'still' | 'subtitles'> & {
  subtitlesIn?: string | null
}
export const mediaFiles = (inst: Instance, rows: (FileData & { fileKey: string })[]): MediaFile[] =>
  rows.map(({ fileKey, subtitlesIn, ...m }) => ({
    ...m,
    subtitles: subtitlesIn
      ? { lang: subtitlesIn, srt: media.get(inst, m.id).subtitles! }
      : undefined,
    file: inst.files.file(fileKey),
    publicUrl: (jpeg, lasts) => linkFor(inst, fileKey, jpeg, lasts),
    silent: () => isSilent(inst.files.path(fileKey)),
    still: (side) => media.stillAsJpeg(inst, fileKey, side),
  }))

/**
 * The post as a channel gets it: its items in order, each with its own of the `files` where the
 * channel's threads have them (and a story), else all with the first.
 */
export const partsOf = (
  inst: Instance,
  p: Platform,
  post: Post,
  tg: Sent,
  files: MediaFile[],
  rows: ReturnType<typeof mediaOf>,
): PublishPart[] => {
  const mine = (i: number) =>
    post.story
      ? [i]
      : filesPerPart(p.threads)
        ? [...rows.keys()].filter((n) => rows[n].part === i)
        : i
          ? []
          : [...rows.keys()]
  const feed = !post.story
  const said = saidOn(inst, p, post, tg)
  // Each option goes only where the platform has it.
  const first: Partial<PublishPart> = {
    carousel: p.carousel && shownAs(post, rows) === 'carousel',
    paid: feed && p.paid && post.paid,
    brands: feed && p.brands && post.paid ? post.brands : [],
    collaborators: feed && p.collaborators ? post.collaborators : [],
    tags: p.tags ? post.tags : [],
    trial: p.trial && post.trial,
    reelsOnly: p.reelsOnly && post.reelsOnly,
    igStory: feed && p.igStory && post.igStory,
    commentPrompt: feed && p.commentPrompt && post.commentPrompt,
    playlist: (p.playlist && post.playlist) || undefined,
    board: (p.board && post.board) || undefined,
    category: (p.category && post.category) || undefined,
    newsletter: (p.newsletter && post.newsletter) || undefined,
    button: (p.button && post.button) || undefined,
    event: (p.event && post.event) || undefined,
    music: (p.music && post.music) || undefined,
    sound: (p.sound && post.sound) || undefined,
    replyFrom: p.replyFrom?.find((x) => x === post.replyFrom),
    original: (p.original && post.original) || undefined,
    summary: (p.summary && post.summary) || undefined,
    topic: (p.topic && post.topic) || undefined,
    companies: companiesIn(tg.people ?? [], p.companies),
    background: (feed && p.background && post.background) || undefined,
    poll: post.poll
      ? {
          ...post.poll,
          ...askFor(p.threads, said(tg.textOverride ?? post.text), post.thread.map(said)),
        }
      : undefined,
  }
  return itemsOf(inst, p, post, tg, files.length).map((text, i) => {
    const own = mine(i)
    return {
      text,
      media: own.map((n) => files[n]),
      story: post.story,
      ai:
        (p.ai === 'words' || (!!p.ai && !!own.length)) &&
        madeWithAi(post, post.story ? rows : own.map((n) => rows[n])),
      warning: (p.warning && post.warning) || undefined,
      sensitive: (p.sensitive && own.length && post.sensitive) || undefined,
      silent: (p.silent && post.silent) || undefined,
      noCard: (p.noCard && post.noCard) || undefined,
      textAbove: (p.textAbove && post.textAbove) || undefined,
      finish: (p.finish && post.finish) || undefined,
      ping: (p.ping && post.ping) || undefined,
      visibility: (p.visibility && post.visibility) || undefined,
      ...(!i && first),
    }
  })
}

/** Item `i` of what a channel sends, in words: the post, a part of its thread, or the first comment. */
export function itemName(
  inst: Instance,
  post: Post,
  tg: { channelId: string; textOverride: string | null },
  i: number,
) {
  if (i === 0) return 'the post'
  const p = platformFor(channels.row(inst, tg.channelId).platform, post)
  const { thread } = postOn(post, mediaOf(inst, [post.id]), tg.channelId).post
  const parts = textFor(p.threads, tg.textOverride ?? post.text, thread).length
  return p.firstComment && post.firstComment?.trim() && i === parts
    ? 'the first comment'
    : `part ${i + 1}`
}

/**
 * The same on every try of an item, and new once its words change: an item edited, or another
 * moved into its place (one taken off), is a new post, not the one sent before at that place.
 */
export const keyOf = (post: Post, channelId: string, i: number, text = '') => {
  const sent = post.poll && !i ? text + JSON.stringify(post.poll) : text
  return `${post.createdAt.getTime()}|${post.id}.${channelId}|${i}|${sha256(sent).slice(0, 12)}`
}

/**
 * Looks up the item this channel was sent last (`tg.sending`): its id there, null when it is safe
 * to send again, undefined when the platform cannot tell. `again`: that is what follows, its words unchanged.
 */
export async function find(
  inst: Instance,
  ctx: PlatformCtx,
  whole: Post,
  tg: Target,
  again = false,
) {
  const p = platformFor(channels.row(inst, tg.channelId).platform, whole)
  const i = tg.sending!
  const { post, rows } = postOn(whole, mediaOf(inst, [whole.id]), tg.channelId)
  const parts = partsOf(inst, p, post, tg, mediaFiles(inst, rows), rows)
  const text = parts[i]?.text ?? ''
  const found = await p.find?.(ctx, {
    i,
    key: keyOf(post, tg.channelId, i, text),
    text,
    files: !!parts[i]?.media.length,
    parts,
    story: post.story,
    // A minute before: the two clocks may differ.
    since: shift(sentAt(post, tg) ?? post.createdAt, -60_000),
    done: tg.remoteParts ?? [],
    again,
  })
  // A list may miss a new post for some minutes, and reels altogether.
  const maybe =
    +inst.now() - +(sentAt(post, tg) ?? 0) < HOUR || parts[i]?.media.some((m) => m.kind === 'video')
  return found === null && p.findLags && maybe ? undefined : found
}
const HOUR = 3600_000

/** When it was sent there: the post may have another time since. */
const sentAt = (post: Post, tg: Target) => tg.sentAt ?? post.scheduledAt

/**
 * What to keep once it is found: the part is out, from the account it was found on. Of a post
 * due before a restore, the next part may have followed it: that one is looked up then.
 */
export function foundAs(
  inst: Instance,
  post: Post,
  tg: Target,
  id: string,
  accountId: string | null,
): Partial<Target> {
  const remoteParts = [...(tg.remoteParts ?? [])]
  remoteParts[tg.sending!] = id
  const next = tg.sending! + 1
  return {
    sending: dueBeforeRestore(inst, post, tg) && next < countOf(inst, post, tg) ? next : null,
    remoteParts,
    remoteId: remoteParts[0],
    ...(tg.sending === 0 && {
      // When it was sent, not when it was found.
      publishedAt: sentAt(post, tg) ?? inst.now(),
      accountId,
    }),
  }
}

function countOf(inst: Instance, whole: Post, tg: Target) {
  const { post, rows } = postOn(whole, mediaOf(inst, [whole.id]), tg.channelId)
  const p = platformFor(channels.row(inst, tg.channelId).platform, post)
  return itemsOf(inst, p, post, tg, rows.length).length
}

export function dueBeforeRestore(inst: Instance, post: Post, tg: Target) {
  const at = sentAt(post, tg)
  return !!at && +at <= inst.settings.get('restoredAt', 0)
}

/** Reads the database a restore replaced, as `old`: what it knows for sure is newer than the backup. */
function takeOver(inst: Instance, replaced: string) {
  const db = inst.sqlite
  db.run('ATTACH ? AS old', [replaced])
  try {
    // Each on its own: a newer version, before a rollback, may keep things elsewhere. Without the
    // second, each post is looked up instead.
    for (const part of [deletedSince, postsSince, restSince])
      try {
        db.transaction(() => part(db))()
      } catch (e) {
        inst.log.warn('could not read what happened since the backup', errMsg(e))
      }
  } finally {
    db.run('DETACH old')
  }
}

/** One deleted since comes back as a draft: taken down where it was out, it is as if it never was. */
function deletedSince(db: Instance['sqlite']) {
  // In the log alone it may be one that an earlier restore brought back.
  const deleted = (id: string) => `${id} NOT IN (SELECT id FROM old.posts)
    AND ${id} IN (SELECT target FROM audit WHERE action IN ('post.delete', 'post.deleted'))`
  db.run(`
    UPDATE posts SET status = 'draft', scheduled_at = NULL, published_at = NULL, fail_reason = NULL
    WHERE status <> 'draft' AND ${deleted('id')}`)
  db.run(`
    UPDATE post_targets
    SET status = 'pending', remote_id = NULL, remote_url = NULL, remote_parts = NULL, error = NULL,
      published_at = NULL, account_id = NULL, repost_id = NULL, sending = NULL, sent_at = NULL, retry_at = NULL,
      takedown = NULL, sites = NULL, people = NULL,
      text_override = iif(as_sent, NULL, text_override), as_sent = false
    WHERE ${deleted('post_id')}`)
}

/**
 * What went out since the backup, where and with which words, and the Inbox, so nobody is answered
 * twice. Not what is still waiting there: that folder may be an old copy, and another server have
 * sent it.
 */
function postsSince(db: Instance['sqlite']) {
  db.run(`
    UPDATE post_targets AS t
    SET status = iif(o.status = 'published', 'published', t.status), sending = o.sending, sent_at = o.sent_at,
      remote_id = o.remote_id, remote_url = o.remote_url, remote_parts = o.remote_parts,
      published_at = o.published_at, account_id = o.account_id, repost_id = o.repost_id
    FROM old.post_targets AS o
    WHERE o.post_id = t.post_id AND o.channel_id = t.channel_id
      -- '': it waited for the person, who may have posted it since.
      AND (t.status <> 'published' OR t.remote_id = '')
      AND (o.status = 'published' OR o.remote_parts IS NOT NULL OR o.sending IS NOT NULL)`)
  // Out already then: a comment sent under it since, its repost, and the link you gave it.
  db.run(`
    UPDATE post_targets AS t
    SET remote_url = coalesce(t.remote_url, o.remote_url), repost_id = coalesce(o.repost_id, t.repost_id),
      remote_parts = iif(json_array_length(o.remote_parts) > coalesce(json_array_length(t.remote_parts), 0),
        o.remote_parts, t.remote_parts)
    FROM old.post_targets AS o
    WHERE o.post_id = t.post_id AND o.channel_id = t.channel_id
      AND t.status = 'published' AND o.status = 'published'`)
  // One that repeats is finished by its next run, which also plans the next one (`repeatDue`
  // does when it had failed).
  db.run(`
    UPDATE posts
    SET status = 'published', fail_reason = NULL,
      published_at = (SELECT max(published_at) FROM post_targets WHERE post_id = posts.id)
    WHERE status <> 'published' AND (repeat IS NULL OR status = 'failed')
      AND id IN (SELECT post_id FROM post_targets GROUP BY post_id HAVING min(status = 'published'))`)
  // Changed since the backup: before it went out, or there afterwards.
  db.run(`
    UPDATE posts
    SET text = o.text, thread = o.thread, no_thread = o.no_thread, first_comment = o.first_comment, repost = o.repost,
      pin = o.pin, remove_after = o.remove_after, liked_comment = o.liked_comment, word_answer = o.word_answer,
      updated_at = o.updated_at
    FROM old.posts AS o
    WHERE o.id = posts.id AND o.updated_at > posts.updated_at
      AND (o.status = 'published' OR o.id IN (
        SELECT post_id FROM old.post_targets
        WHERE remote_parts IS NOT NULL OR sending IS NOT NULL))`)
  // Changed once it is out, that alone does not make it another post.
  db.run(`
    UPDATE posts SET bio_link = o.bio_link FROM old.posts AS o
    WHERE o.id = posts.id AND o.status = 'published' AND o.updated_at >= posts.updated_at`)
  db.run(`
    UPDATE post_targets AS t
    SET text_override = o.text_override, as_sent = o.as_sent, sites = o.sites, people = o.people,
      links_via = o.links_via
    FROM old.post_targets AS o
    JOIN old.posts AS was ON was.id = o.post_id
    JOIN posts AS p ON p.id = o.post_id AND p.updated_at = was.updated_at
    WHERE o.post_id = t.post_id AND o.channel_id = t.channel_id`)
  // Being taken down: that goes on.
  const deleting = "(SELECT id FROM old.posts WHERE status = 'deleting')"
  db.run(`
    UPDATE post_targets AS t
    SET status = o.status, remote_id = o.remote_id, remote_parts = o.remote_parts, sending = o.sending,
      takedown = o.takedown, error = o.error, repost_id = o.repost_id
    FROM old.post_targets AS o
    WHERE o.post_id = t.post_id AND o.channel_id = t.channel_id AND t.post_id IN ${deleting}`)
  db.run(`UPDATE posts SET status = 'deleting', fail_reason = NULL WHERE id IN ${deleting}`)
  const inbox = columnsOfBoth(db, 'inbox', 'old')
  db.run(`
    INSERT INTO inbox (${inbox})
    SELECT ${inbox} FROM old.inbox
    WHERE channel_id IN (SELECT c.id FROM channels AS c
      JOIN old.channels AS was ON was.id = c.id AND was.account_id = c.account_id)
    ON CONFLICT DO UPDATE SET read = max(read, excluded.read), done = max(done, excluded.done),
      liked = coalesce(excluded.liked, liked), said_word = max(said_word, excluded.said_word)`)
  // Reposting twice is still one repost, or `repost_id` says that it is out. Pinning is once
  // too, and a comment is a part of the post.
  // An answer to a comment comes along with that.
  db.run(`
    INSERT INTO jobs (kind, payload, run_at, max_attempts, dedupe_key, created_at, updated_at)
    SELECT kind, payload, run_at, max_attempts, dedupe_key, created_at, updated_at FROM old.jobs
    WHERE kind IN ('post.repost', 'post.pin', 'post.link', 'post.liked', 'inbox.answer') AND status = 'pending'
    ON CONFLICT DO NOTHING`)
}

/**
 * How each channel signs in, as the backup's sign-in may have ended since (X's works once), who gets
 * notifications, which links work without signing in, and the numbers read.
 */
function restSince(db: Instance['sqlite']) {
  // Numbers read since: X charges to read them again, and nobody tells a past follower count.
  const numbers = columnsOfBoth(db, 'metrics', 'old')
  db.run(`
    INSERT OR REPLACE INTO metrics (${numbers})
    SELECT ${numbers} FROM old.metrics AS o
    WHERE (post_id, channel_id) IN
        (SELECT post_id, channel_id FROM post_targets WHERE status = 'published')
      AND fetched_at > coalesce((SELECT m.fetched_at FROM main.metrics AS m
        WHERE m.post_id = o.post_id AND m.channel_id = o.channel_id), 0)`)
  const fans = columnsOfBoth(db, 'followers', 'old')
  db.run(`
    INSERT OR IGNORE INTO followers (${fans})
    SELECT ${fans} FROM old.followers WHERE channel_id IN (SELECT id FROM channels)`)
  const links = columnsOfBoth(db, 'counted_links', 'old')
  db.run(`INSERT OR IGNORE INTO counted_links (${links}) SELECT ${links} FROM old.counted_links`)
  const visits = columnsOfBoth(db, 'link_visits', 'old')
  db.run(`INSERT OR REPLACE INTO link_visits (${visits}) SELECT ${visits} FROM old.link_visits`)
  // One disconnected since comes back as the backup has it.
  const same = `old.channels AS was JOIN channels AS c
    ON c.id = was.id AND c.account_id = was.account_id AND c.app_id IS was.app_id
    AND was.account_name IS NOT NULL`
  db.run(`
    INSERT INTO secrets (name, value, updated_at)
    SELECT DISTINCT o.name, o.value, o.updated_at FROM ${same}
    JOIN old.secrets AS o ON o.name IN
      ('channel:' || c.id || ':keys', 'channel:' || c.id || ':token', 'app:' || c.app_id || ':keys')
    WHERE true
    ON CONFLICT DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
      WHERE excluded.updated_at > updated_at`)
  db.run(`
    UPDATE channels SET status = n.status, last_error = n.last_error, updated_at = n.updated_at
    FROM (SELECT was.* FROM ${same}) AS n
    WHERE n.id = channels.id AND n.updated_at > channels.updated_at`)
  // A preview you stopped sharing stays closed.
  for (const table of ['posts', 'channel_groups'])
    db.run(
      `UPDATE ${table} SET shared_at = (SELECT o.shared_at FROM old.${table} AS o WHERE o.id = ${table}.id)`,
    )
  db.run(`
    UPDATE channel_groups SET liked_go_out =
      coalesce((SELECT o.liked_go_out FROM old.channel_groups AS o WHERE o.id = channel_groups.id), 0)`)
  // What people said there of a post that is still the same.
  db.run(`
    UPDATE posts SET remarks = o.remarks FROM old.posts AS o
    WHERE o.id = posts.id AND o.updated_at = posts.updated_at
      AND json_array_length(o.remarks) > json_array_length(posts.remarks)`)
  for (const [table, which] of [
    ['push_subs', 'true'],
    ['secrets', "name IN ('push:vapid', 'push.hook', 'media:link-key')"],
    ['settings', "key LIKE 'push:hook:%'"],
  ]) {
    const cols = columnsOfBoth(db, table, 'old')
    db.run(`DELETE FROM main.${table} WHERE ${which}`)
    db.run(`INSERT INTO main.${table} (${cols}) SELECT ${cols} FROM old.${table} WHERE ${which}`)
  }
}

/**
 * A backup has posts as they were then: one due since may have gone out. Unless the replaced
 * database says so, it counts as sent with no answer, so it is looked up first and never sent
 * again on a guess.
 */
export function afterRestore(inst: Instance) {
  const now = inst.now()
  inst.settings.set('restoredAt', +now)
  // A link to sign in with that was used or stopped since must not work again: all of them end.
  inst.db.delete(settings).where(like(settings.key, 'link:%')).run()
  if (inst.replaced) takeOver(inst, inst.replaced)
  const due = inst.db
    .select()
    .from(posts)
    .innerJoin(postTargets, eq(postTargets.postId, posts.id))
    .where(
      and(
        inArray(posts.status, ['scheduled', 'publishing']),
        lte(posts.scheduledAt, now),
        eq(postTargets.status, 'pending'),
        isNull(postTargets.sending),
      ),
    )
    .all()
  for (const { posts: post, post_targets: tg } of due) {
    const sending = tg.remoteParts?.length ?? 0
    if (sending < countOf(inst, post, tg))
      inst.db
        .update(postTargets)
        .set({
          sending,
          sentAt: post.scheduledAt,
          sites: tg.sites ?? general(inst).sites,
          people: tg.people ?? general(inst).people,
          linksVia: tg.sites ? tg.linksVia : general(inst).linksVia,
        })
        .where(and(eq(postTargets.postId, post.id), eq(postTargets.channelId, tg.channelId)))
        .run()
  }
}
