import { eq } from 'drizzle-orm'

import type { Actor } from '../../core/auth/provider'
import { errMsg, UserError } from '../../core/errors'
import type { Instance } from '../../core/instance'
import { fromChannel, whenSent } from '../from-channel'
import { cut } from '../platforms/count'
import { quotedIn, quoteOn } from '../quotes'
import { posts } from '../schema'
import { auditPost, called, snip } from './audit'
import * as channels from './channels'
import { isSignature, publicPath, signature } from './media'
import * as postList from './post-list'
import { row } from './post-rules'
import { notify } from './push'
import { general, tz } from './settings'

const words = (id: string, since: Date) => `post|${id}|${+since}`

/**
 * A link that shows how one post will look, without signing in, for as long as it is on. Off and
 * on again, it is another link.
 */
export function share(inst: Instance, actor: Actor, id: string, on: boolean) {
  const p = postList.get(inst, id)
  const since = on ? (p.sharedAt ?? inst.now()) : null
  if (on === !p.sharedAt) {
    // Not a change to the post: a composer that has it open can still save.
    inst.db.update(posts).set({ sharedAt: since }).where(eq(posts.id, id)).run()
    auditPost(inst, actor, on ? 'post.share' : 'post.unshare', p)
  }
  return { link: since && inst.url(`p/${id}.${signature(inst, words(id, since))}`) }
}

function behind(inst: Instance, key: string) {
  const [id, sig = ''] = key.split('.')
  const since = row(inst, id)?.sharedAt
  if (!since || !isSignature(inst, words(id, since), sig))
    throw new UserError('This link does not work any more.', 'NOT_FOUND')
  return postList.get(inst, id)
}

/** More than a few people write under one post, and a link that got around cannot fill the disk. */
const MOST = 30

/** What someone with such a link says of the post: that it looks good, or what to change. */
export function remark(inst: Instance, key: string, ok: boolean, said: string) {
  const p = behind(inst, key)
  const text = said.trim()
  if (!ok && !text) throw new UserError('Write what you would change first.')
  if (p.status === 'published') throw new UserError('This post is out already.')
  if (p.remarks.length >= MOST)
    throw new UserError('This post has all the answers it can take. Tell the person who sent it.')
  const last = p.remarks.at(-1)
  // Pressed twice, or sent again after a lost answer. Of a post changed since, it is news.
  if (last?.ok === ok && last.text === text && last.at >= +p.updatedAt)
    return { remarks: p.remarks }
  const remarks = [...p.remarks, { at: +inst.now(), ok, text }]
  // Not a change to the post: a composer that has it open can still save.
  inst.db.update(posts).set({ remarks }).where(eq(posts.id, p.id)).run()
  const words = [ok && 'Looks good', text && `“${snip(text)}”`].filter(Boolean).join(': ')
  auditPost(inst, null, 'post.remark', p, words)
  void notify(inst, {
    title: ok ? 'Someone says your post looks good' : 'Someone asks you to change a post',
    body: text ? cut(text, 160) : called(inst, p),
    url: inst.url(`?post=${p.id}`),
    tag: `remark-${p.id}`,
    about: 'news',
  }).catch((e) => inst.log.warn('push failed', errMsg(e)))
  return { remarks }
}

/** What the preview needs to know of a channel. */
export const SHOWN = [
  'id',
  'platform',
  'look',
  'name',
  'short',
  'account',
  'picture',
  'media',
  'threads',
  'poll',
  'carousel',
  'covers',
  'subtitles',
  'collaborators',
  'tags',
  'music',
  'topic',
  'background',
  'warning',
  'sensitive',
  'storyText',
] as const

/** The post behind such a link: what its readers will see, and when. */
export function shared(inst: Instance, key: string) {
  const p = behind(inst, key)
  const { thread, noThread, overrides, firstComment, story, storyText, carousel, poll } = p
  // A note is for yourself.
  const text = story && !storyText ? '' : p.text
  const { collaborators, tags, music, topic, background, warning, sensitive } = p
  const list = channels.summaries(inst)
  const own = general(inst)
  const open = ({ path, ...m }: (typeof p.media)[number]) => ({
    ...m,
    // Not shown, and it may say more than you meant to.
    name: '',
    path: publicPath(inst, path.slice('media/'.length)),
  })
  // A post of yours that it links to, until it has the link of each channel.
  const about =
    p.status === 'published' ? [] : [text, ...Object.values(overrides)].flatMap(quotedIn)
  const quoted = about[0] && row(inst, about[0]) ? postList.get(inst, about[0]) : null
  return {
    tz: tz(inst),
    /** When it went out, or is meant to. Null: no time yet. */
    at: p.publishedAt ?? p.scheduledAt,
    out: p.status === 'published',
    draft: p.status === 'draft',
    remarks: p.remarks,
    changedAt: p.updatedAt,
    channels: list
      .filter((c) => p.channels.includes(c.id))
      .map((c) => {
        const face = channels.picture(inst, c.id)
        const words = overrides[c.id] ?? text
        const quote =
          quoted && quoteOn(c.id, words, quoted, (id) => list.find((x) => x.id === id)?.look)
        const out = p.targets.find((t) => t.channelId === c.id && t.status === 'published')
        const said = (words: string) => fromChannel(words, c.look, out ? whenSent(out) : own)
        return {
          words: said(quote?.words ?? words),
          thread: thread.map(said),
          comment: c.firstComment ? said(firstComment ?? '') : null,
          quoted: quote?.shows
            ? {
                text: quoted!.overrides[c.id] ?? quoted!.text,
                media: quoted!.media.slice(0, 1).map(open),
              }
            : null,
          ...(Object.fromEntries(SHOWN.map((k) => [k, c[k]])) as Pick<
            typeof c,
            (typeof SHOWN)[number]
          >),
          // Its own link needs a sign-in.
          picture: face && `data:image/webp;base64,${Buffer.from(face).toString('base64')}`,
        }
      }),
    post: {
      noThread,
      story,
      storyText,
      carousel,
      poll,
      collaborators,
      tags,
      music,
      topic,
      background,
      warning,
      sensitive,
      media: p.media.map(open),
    },
  }
}
