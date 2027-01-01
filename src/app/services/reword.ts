import { and, eq, inArray } from 'drizzle-orm'
import { z } from 'zod'

import { BRAND } from '../../brand'
import type { Actor } from '../../core/auth/provider'
import { UserError } from '../../core/errors'
import type { Instance } from '../../core/instance'
import { companiesIn, namedIn } from '../from-channel'
import { ApiError, AuthExpiredError, platformFor, said } from '../platforms'
import { inbox, posts, postTargets } from '../schema'
import { auditPost, snip } from './audit'
import { waits } from './by-hand'
import * as channels from './channels'
import { itemsOf } from './lost'
import { get } from './post-list'
import { problems } from './post-problems'
import { quoting, row, saveInput } from './post-rules'
import { general } from './settings'

export const rewordInput = z.object({
  id: z.string(),
  /** The channels that get these words. */
  channels: z.array(z.string()).min(1),
  text: saveInput.shape.text,
})

/** Posts whose words are being changed right now. */
const going = new Set<string>()

/**
 * Changes the words of a post that is out, on channels whose platform lets an app do that, or where
 * it still waits for the person to post it. What is kept for each channel is always what is up
 * there: one that keeps its old words gets them as its own version. The later parts of a thread and
 * the first comment stay as they are.
 */
export async function reword(inst: Instance, actor: Actor, input: z.infer<typeof rewordInput>) {
  const { id, text } = input
  const dto = get(inst, id)
  if (dto.status !== 'published' || dto.story || dto.poll)
    throw new UserError(
      dto.story
        ? 'A story has no text to change.'
        : dto.poll
          ? 'A post with a poll cannot be changed once it is out.'
          : 'Only a published post has text to change here.',
      'CONFLICT',
    )
  if (going.has(id)) throw new UserError('Its text is being changed right now.', 'CONFLICT')
  const media = text.trim() ? [] : dto.media.map(({ id, part, skip }) => ({ id, part, skip }))
  // The first comment and the story that followed are out: these channels may never have had them.
  const as = { action: 'now' as const, overrides: {}, firstComment: null, storyToo: false }
  // Nor what goes to comments there: that stays as it is.
  const words = {
    ...dto,
    ...input,
    id: undefined,
    media,
    ...as,
    likedComment: null,
    wordAnswer: null,
  }
  const wrong = problems(inst, words, true)
  if (wrong.length) throw new UserError(wrong.join(' '))

  const post = row(inst, id)!
  const targets = inst.db.select().from(postTargets).where(eq(postTargets.postId, id)).all()
  /** Whoever the post named keeps the name it went out with: Bluesky lets no @name change. */
  const people = (t: (typeof targets)[number], words: string) =>
    namedIn([words], general(inst).people, t.people ?? [])
  /** What each channel got: a post it quotes has its own link on each. */
  const done = new Map<string, string>()
  /** Where it has a new address now. */
  const moved = new Map<string, string>()
  const failed: { name: string; error: string }[] = []
  going.add(id)
  try {
    await Promise.all(
      input.channels.map(async (ch) => {
        const r = channels.row(inst, ch)
        const p = platformFor(r.platform, post)
        const { name } = p
        const fail = (error: string) => failed.push({ name: channels.nameOf(inst, ch), error })
        const tg = targets.find((t) => t.channelId === ch && t.status === 'published')
        const yours = !!tg && waits(tg)
        if (!tg?.remoteId && !yours) return fail('The post is not out there.')
        const mine = quoting(inst, ch, text, new Date(0)).text
        if ((tg.textOverride ?? post.text) === mine) return
        // It waits for the person, who posts it with the new words.
        if (yours) return done.set(ch, mine)
        if (p.byHand) return fail('It was posted there by hand, so it can only be changed there.')
        if (!p.edit) return fail(`${name} does not let ${BRAND.name} change a post.`)
        if (channels.fromOther(inst, r, tg))
          return fail('It went out from the account this channel had before.')
        const ctx = channels.ctxOf(inst, r)
        try {
          const [words] = itemsOf(
            inst,
            p,
            post,
            { ...tg, textOverride: mine, people: people(tg, mine) },
            0,
          )
          const now: any = await p.edit(ctx, {
            ids: tg.remoteParts ?? [tg.remoteId!],
            text: words,
            warning: (p.warning && post.warning) || undefined,
            noCard: (p.noCard && post.noCard) || undefined,
            textAbove: (p.textAbove && post.textAbove) || undefined,
            button: (p.button && post.button) || undefined,
            companies: companiesIn(people(tg, mine), p.companies),
          })
          if (now?.movedTo) moved.set(ch, now.movedTo)
          done.set(ch, mine)
        } catch (e) {
          const msg = said(e, ctx.log)
          if (e instanceof AuthExpiredError) channels.markExpired(inst, ctx, msg)
          fail(
            e instanceof ApiError && e.status === 404 ? `The post is no longer on ${name}.` : msg,
          )
        }
      }),
    )
  } finally {
    going.delete(id)
  }
  if (!done.size) return { failed }
  const changed = input.channels.filter((ch) => done.has(ch))

  const main = targets.some((t) => t.textOverride === null && changed.includes(t.channelId))
  inst.db.transaction((tx) => {
    tx.update(posts)
      .set({ ...(main && { text }), updatedAt: inst.now() })
      .where(eq(posts.id, id))
      .run()
    const now = main ? text : post.text
    for (const t of targets) {
      const words = done.get(t.channelId) ?? t.textOverride ?? post.text
      const at = moved.get(t.channelId)
      tx.update(postTargets)
        .set({
          textOverride: words === now ? null : words,
          ...(at && { remoteId: at, remoteUrl: at, remoteParts: [at] }),
          people: done.has(t.channelId) ? people(t, words) : t.people,
          asSent: words !== now && !done.has(t.channelId) && (t.asSent || t.textOverride === null),
        })
        .where(and(eq(postTargets.postId, id), eq(postTargets.channelId, t.channelId)))
        .run()
    }
    // The Inbox shows the post over the replies to it.
    tx.update(inbox)
      .set({ postText: text })
      .where(and(eq(inbox.postId, id), inArray(inbox.channelId, changed)))
      .run()
  })
  const before = targets.find((t) => changed.includes(t.channelId))?.textOverride ?? post.text
  auditPost(
    inst,
    actor,
    'post.reword',
    { ...dto, text, overrides: {}, channels: changed, targets: [] },
    `It said “${snip(before)}”`,
  )
  return { failed }
}
