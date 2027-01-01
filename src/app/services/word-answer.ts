// "Comment GUIDE and I send you the link": a comment that says the post's word is answered by itself.
import { and, asc, eq, gte, lt, ne, notExists } from 'drizzle-orm'
import { alias } from 'drizzle-orm/sqlite-core'

import type { Actor } from '../../core/auth/provider'
import { errMsg, UserError } from '../../core/errors'
import type { Instance } from '../../core/instance'
import { PermanentError, RetryLater } from '../../core/jobs'
import { wordings } from '../auto-answer'
import { ApiError, isRetryable } from '../platforms'
import { NotThere } from '../platforms/meta'
import { inbox, posts } from '../schema'
import { called, snip } from './audit'
import * as channels from './channels'
import { says } from './hide-comments'
import { reply } from './inbox'
import { get } from './post-list'
import { answerProblems } from './post-problems'
import type { WordAnswerInput } from './post-rules'
import { notify } from './push'

type Row = typeof inbox.$inferSelect

/** The answer a comment under a post of ours is to get, or undefined. Each person gets it once a post. */
export function answerTo(inst: Instance, m: Row): string | undefined {
  if (m.mine || m.hidden || !m.postId || !m.replyRef) return
  const plan = inst.db
    .select({ it: posts.wordAnswer })
    .from(posts)
    .where(eq(posts.id, m.postId))
    .get()?.it
  const r = channels.find(inst, m.channelId)
  if (!plan || !r || !channels.answersWords(inst, r) || !says(m.text, plan.word)) return
  const had = inst.db
    .select({ id: inbox.id })
    .from(inbox)
    .where(
      and(
        ne(inbox.id, m.id),
        inbox.saidWord,
        eq(inbox.postId, m.postId),
        eq(inbox.channelId, m.channelId),
        m.authorHandle
          ? eq(inbox.authorHandle, m.authorHandle)
          : eq(inbox.authorName, m.authorName),
      ),
    )
    .get()
  if (had) return
  // The wordings take turns, as a platform may hold an account back that says the same to many.
  const before = inst.db
    .select({ id: inbox.id })
    .from(inbox)
    .where(
      and(
        inbox.saidWord,
        eq(inbox.postId, m.postId),
        eq(inbox.channelId, m.channelId),
        lt(inbox.createdAt, m.createdAt),
      ),
    )
    .all().length
  const all = wordings(plan)
  return all[before % all.length]
}

/** Sends it, as a job. From now on, nothing else that person says gets it. */
export function answerSoon(inst: Instance, id: string) {
  said(inst, id, true)
  inst.jobs.enqueue('inbox.answer', { id }, { maxAttempts: 4 })
}
const said = (inst: Instance, id: string, saidWord: boolean) =>
  inst.db.update(inbox).set({ saidWord }).where(eq(inbox.id, id)).run()

const find = (inst: Instance, id: string) =>
  inst.db.select().from(inbox).where(eq(inbox.id, id)).get()

/** Sends that answer. A comment of the word alone is done with then; one that says more still waits for you. */
export async function answerWord(inst: Instance, id: string) {
  const m = find(inst, id)
  const text = m && answerTo(inst, m)
  if (!text) return
  try {
    await reply(inst, null, m.threadKey, text, id)
  } catch (e) {
    // `cause`: the platform said no, so it is not out. Without one, it may be.
    const { cause } = e as Error
    // They deleted it.
    if (cause instanceof NotThere || (cause instanceof ApiError && cause.status === 404)) {
      said(inst, id, false)
      return
    }
    const again = e instanceof UserError && (e.code === 'CONFLICT' || (cause && isRetryable(cause)))
    // Too many at once, when a post does well: they go out one by one, as the platform allows it.
    if (cause instanceof ApiError && cause.status === 429)
      throw new RetryLater(errMsg(e), Math.max(cause.retryAfterMs ?? 0, 5 * 60_000))
    if (again) throw new Error(errMsg(e), { cause: e })
    // The word said once more may get it. Not one that may be out.
    if (cause) said(inst, id, false)
    throw new PermanentError(errMsg(e))
  }
  const { word } = get(inst, m.postId!).wordAnswer ?? {}
  const letters = (s: string) => s.replace(/[^\p{L}\p{N}]/gu, '').length
  const own = m.text.replace(/@[\w.@-]+/g, '')
  // What else they said still waits.
  const more = inst.db
    .select({ id: inbox.id })
    .from(inbox)
    .where(
      and(
        eq(inbox.threadKey, m.threadKey),
        ne(inbox.id, id),
        eq(inbox.mine, false),
        eq(inbox.done, false),
      ),
    )
    .get()
  if (word && letters(own) <= letters(word) && !more)
    inst.db.update(inbox).set({ done: true }).where(eq(inbox.threadKey, m.threadKey)).run()
}

/** No more tries: the person is told, once for a channel and not for each comment. */
export function answerFailed(inst: Instance, id: string, why: string) {
  const m = find(inst, id)
  if (!m) return
  const line = channels.line(channels.nameOf(inst, m.channelId), why)
  const what = `Could not answer ${m.authorName}, who said the word. ${line}`
  inst.audit.add(null, 'inbox.answer.failed', what, m.threadKey)
  notify(inst, {
    title: 'A comment is not answered',
    body: what,
    url: inst.url(`inbox?c=${encodeURIComponent(m.threadKey)}`),
    tag: `answer-${m.channelId}`,
  }).catch(() => {})
}

/**
 * Turns it on under a post that is out, changes its words, or turns it off (null). Comments that
 * wait in the Inbox and say the word are answered too.
 */
export function setWordAnswer(
  inst: Instance,
  actor: Actor,
  { id, wordAnswer: now }: WordAnswerInput,
) {
  const post = get(inst, id)
  const was = post.wordAnswer
  if (JSON.stringify(was) === JSON.stringify(now)) return { now: 0 }
  if (now) {
    const out = post.status === 'published' && !post.story ? post.targets : []
    const rows = out
      .filter((t) => t.status === 'published')
      .flatMap((t) => channels.find(inst, t.channelId) ?? [])
      .filter((r) => channels.answersWords(inst, r))
    if (!rows.length)
      throw new UserError(
        'This post is on no channel where comments can be answered by themselves.',
        'CONFLICT',
      )
    const wrong = rows.flatMap((r) => answerProblems(inst, r, now))
    if (wrong.length) throw new UserError(wrong.join(' '))
  }
  // All of it or nothing: a comment marked as answered has its job.
  return inst.db.transaction(() => {
    inst.db
      .update(posts)
      .set({ wordAnswer: now, updatedAt: inst.now() })
      .where(eq(posts.id, id))
      .run()
    const under = called(inst, post)
    inst.audit.add(
      actor,
      now ? 'post.answer.on' : 'post.answer.off',
      now
        ? `Comments that say “${now.word}” under ${under} are answered: “${snip(now.answer)}”${now.others ? ' and other wordings in turn' : ''}`
        : `Stopped answering comments that say “${was!.word}” under ${under}`,
      id,
    )
    if (!now) return { now: 0 }
    const own = alias(inbox, 'own')
    const waiting = inst.db
      .select()
      .from(inbox)
      .where(
        and(
          eq(inbox.postId, id),
          eq(inbox.mine, false),
          eq(inbox.done, false),
          eq(inbox.saidWord, false),
          // You answered them yourself.
          notExists(
            inst.db
              .select()
              .from(own)
              .where(
                and(
                  eq(own.threadKey, inbox.threadKey),
                  own.mine,
                  gte(own.createdAt, inbox.createdAt),
                ),
              ),
          ),
        ),
      )
      .orderBy(asc(inbox.createdAt))
      .all()
    let answered = 0
    for (const m of waiting) {
      if (!answerTo(inst, m)) continue
      answerSoon(inst, m.id)
      answered++
    }
    return { now: answered }
  })
}
