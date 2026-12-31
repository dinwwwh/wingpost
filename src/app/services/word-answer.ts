// "Comment GUIDE and I send you the link": a comment that says the post's word is answered by itself.
import { and, eq } from 'drizzle-orm'
import { alias } from 'drizzle-orm/sqlite-core'

import type { Actor } from '../../core/auth/provider'
import { errMsg, UserError } from '../../core/errors'
import type { Instance } from '../../core/instance'
import { PermanentError, RetryLater } from '../../core/jobs'
import { ApiError, isRetryable } from '../platforms'
import { NotThere } from '../platforms/meta'
import { inbox, posts } from '../schema'
import { called } from './audit'
import * as channels from './channels'
import { says } from './hide-comments'
import { reply } from './inbox'
import { get } from './post-list'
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
  const theirs = alias(inbox, 'theirs')
  const had = inst.db
    .select({ id: inbox.id })
    .from(inbox)
    .innerJoin(theirs, eq(theirs.threadKey, inbox.threadKey))
    .where(
      and(
        eq(inbox.mine, true),
        eq(inbox.text, plan.answer),
        eq(inbox.postId, m.postId),
        eq(inbox.channelId, m.channelId),
        m.authorHandle
          ? eq(theirs.authorHandle, m.authorHandle)
          : eq(theirs.authorName, m.authorName),
      ),
    )
    .get()
  return had ? undefined : plan.answer
}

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
    if (cause instanceof NotThere || (cause instanceof ApiError && cause.status === 404)) return
    const again = e instanceof UserError && (e.code === 'CONFLICT' || (cause && isRetryable(cause)))
    // Too many at once, when a post does well: they go out one by one, as the platform allows it.
    if (cause instanceof ApiError && cause.status === 429)
      throw new RetryLater(errMsg(e), Math.max(cause.retryAfterMs ?? 0, 5 * 60_000))
    throw again ? new Error(errMsg(e)) : new PermanentError(errMsg(e))
  }
  const { word } = get(inst, m.postId!).wordAnswer ?? {}
  const letters = (s: string) => s.replace(/[^\p{L}\p{N}]/gu, '').length
  const own = m.text.replace(/@[\w.@-]+/g, '')
  if (word && letters(own) <= letters(word))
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

/** Comments under a post are not answered by themselves any more. */
export function cancelWordAnswer(inst: Instance, actor: Actor, id: string) {
  const post = get(inst, id)
  if (!post.wordAnswer) return post
  inst.db
    .update(posts)
    .set({ wordAnswer: null, updatedAt: inst.now() })
    .where(eq(posts.id, id))
    .run()
  inst.audit.add(
    actor,
    'post.answer.off',
    `Stopped answering comments that say “${post.wordAnswer.word}” under ${called(inst, post)}`,
    id,
  )
  return get(inst, id)
}
