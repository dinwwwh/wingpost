import { and, eq } from 'drizzle-orm'

import type { Actor } from '../../core/auth/provider'
import { UserError } from '../../core/errors'
import type { Instance } from '../../core/instance'
import { namedIn } from '../from-channel'
import {
  ApiError,
  AuthExpiredError,
  isRetryable,
  PartGoneError,
  platformFor,
  said,
} from '../platforms'
import { posts, postTargets } from '../schema'
import { auditPost, snip } from './audit'
import * as channels from './channels'
import { itemsOf, keyOf, mediaFiles, partsOf, postOn } from './lost'
import { get, mediaOf } from './post-list'
import { problems } from './post-problems'
import { type CommentInput, row } from './post-rules'
import { general } from './settings'

/** Posts that get their comment right now. */
const going = new Set<string>()
export const isCommenting = (id: string) => going.has(id)

/**
 * Puts a first comment under a post that is out without one, such as a link once it does well. It
 * is sent as the first comment always is: as the last part, after all that is out (or by `comment`).
 */
export async function comment(inst: Instance, actor: Actor | null, input: CommentInput) {
  const { id, text } = input
  const dto = get(inst, id)
  if (dto.status !== 'published' || dto.story)
    throw new UserError(
      dto.story ? 'A story takes no comment.' : 'Only a published post can get a comment here.',
      'CONFLICT',
    )
  // The same words again: for the channels where it failed.
  if (dto.firstComment && dto.firstComment !== text)
    throw new UserError('This post has a first comment already.', 'CONFLICT')
  if (going.has(id)) throw new UserError('Its comment is being sent right now.', 'CONFLICT')
  // The post itself is out: only the comment is looked at.
  const { replyFrom, visibility, warning } = dto
  const alone = { text: '.', firstComment: text, action: 'now' as const }
  const wrong = problems(
    inst,
    { ...alone, channels: input.channels, replyFrom, visibility, warning },
    true,
  )
  if (wrong.length) throw new UserError(wrong.join(' '))

  const post = { ...row(inst, id)!, firstComment: text }
  const targets = inst.db.select().from(postTargets).where(eq(postTargets.postId, id)).all()
  const files = mediaOf(inst, [id])
  const out: string[] = []
  /** `again`: it is not there, and may be sent once more later. */
  const failed: { channel: string; name: string; error: string; again?: boolean }[] = []
  going.add(id)
  try {
    await Promise.all(
      input.channels.map(async (channel) => {
        const r = channels.row(inst, channel)
        const p = platformFor(r.platform, post)
        const fail = (error: string, again = false) =>
          failed.push({ channel, name: channels.nameOf(inst, channel), error, again })
        const tg = targets.find((t) => t.channelId === channel && t.status === 'published')
        if (!tg?.remoteId) return fail('The post is not out there.')
        if (!channels.lateComment(p)) return fail(`${p.name} takes no comment once a post is out.`)
        if (channels.fromOther(inst, r, tg))
          return fail('It went out from the account this channel had before.')
        const { post: mine, rows } = postOn(post, files, channel)
        const now = { ...tg, people: namedIn([text], general(inst).people, tg.people ?? []) }
        const texts = itemsOf(inst, p, mine, now, rows.length)
        const last = texts.length - 1
        const done = [...(tg.remoteParts ?? [tg.remoteId])]
        if (done[last]) return
        if (done.length !== last) return fail('Not all of the post is out there.')
        const ctx = channels.ctxOf(inst, r)
        const key = (i: number) => keyOf(post, channel, i, texts[i])
        const created = (i: number, made: string) => {
          if (i !== last) return
          done[i] = made
          inst.db.transaction((tx) => {
            tx.update(posts)
              .set({ firstComment: text, updatedAt: inst.now() })
              .where(eq(posts.id, id))
              .run()
            tx.update(postTargets)
              .set({ remoteParts: done, people: now.people })
              .where(and(eq(postTargets.postId, id), eq(postTargets.channelId, channel)))
              .run()
          })
          out.push(channel)
        }
        try {
          if (p.comment)
            created(last, await p.comment(ctx, { id: done[0], text: texts[last], key: key(last) }))
          else
            await p.publish(ctx, partsOf(inst, p, mine, now, mediaFiles(inst, rows), rows), {
              done,
              key,
              sending() {},
              created,
            })
        } catch (e) {
          const msg = said(e, ctx.log)
          if (e instanceof AuthExpiredError) channels.markExpired(inst, ctx, msg)
          if (out.includes(channel)) return
          fail(
            e instanceof PartGoneError || (e instanceof ApiError && e.status === 404)
              ? `The post is no longer on ${p.name}.`
              : channels.answered(e)
                ? msg
                : `${msg.replace(/\.$/, '')}. It may be there all the same: look before you send it again.`,
            channels.answered(e) && (e instanceof AuthExpiredError || isRetryable(e)),
          )
        }
      }),
    )
  } finally {
    going.delete(id)
  }
  if (out.length)
    auditPost(
      inst,
      actor,
      'post.comment',
      { ...dto, channels: input.channels.filter((c) => out.includes(c)), targets: [] },
      `It says “${snip(text)}”`,
    )
  return { failed }
}
