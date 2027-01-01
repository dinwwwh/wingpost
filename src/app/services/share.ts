import { and, eq } from 'drizzle-orm'

import type { Actor } from '../../core/auth/provider'
import { errMsg, UserError } from '../../core/errors'
import type { Instance } from '../../core/instance'
import { andList } from '../../core/words'
import { asSent } from '../as-sent'
import { fromChannel, whenSent } from '../from-channel'
import { preview } from '../platforms/article'
import { cut } from '../platforms/count'
import { pageOn, quotedIn, quoteOn } from '../quotes'
import { channelGroups, posts } from '../schema'
import { auditPost, called, snip } from './audit'
import * as channels from './channels'
import { from } from './client-brand'
import * as groups from './groups'
import { asSaved, nothingOut } from './many-posts'
import { isSignature, publicPath, signature } from './media'
import * as postList from './post-list'
import { row } from './post-rules'
import { store } from './posts'
import { notify } from './push'
import { general, tz } from './settings'

const words = (id: string, since: Date) => `post|${id}|${+since}`
/** Before the id of a group, in the link to its plan. */
const PLAN = 'plan-'
/** The most posts a plan shows. */
const NEXT = 50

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

/** A link that shows what is planned for the channels of a group, as it is at any time. */
export function sharePlan(inst: Instance, actor: Actor, id: string, on: boolean) {
  const g = inst.db.select().from(channelGroups).where(eq(channelGroups.id, id)).get()
  if (!g) throw new UserError('Group not found', 'NOT_FOUND')
  const since = on ? (g.sharedAt ?? inst.now()) : null
  if (on === !g.sharedAt) {
    inst.db
      .update(channelGroups)
      // Who gets the next link need not be trusted with that too.
      .set({ sharedAt: since, likedGoOut: false })
      .where(eq(channelGroups.id, id))
      .run()
    inst.audit.add(
      actor,
      on ? 'group.share' : 'group.unshare',
      `${on ? 'Shared' : 'Stopped sharing'} what is planned for ${g.name}`,
      id,
    )
  }
  const what = PLAN + id
  return { link: since && inst.url(`p/${what}.${signature(inst, words(what, since))}`) }
}

/**
 * Whether what someone with the plan's link says decides: a draft they like goes out at its time, and
 * a scheduled post they want changed is a draft again.
 */
export function setLikedGoOut(inst: Instance, actor: Actor, id: string, on: boolean) {
  const g = groups.list(inst).find((x) => x.id === id)
  if (!g?.shared) throw new UserError('Share the plan of this group first.', 'NOT_FOUND')
  if (g.likedGoOut !== on) {
    inst.db.update(channelGroups).set({ likedGoOut: on }).where(eq(channelGroups.id, id)).run()
    inst.audit.add(
      actor,
      'group.liked',
      on
        ? `What people with the link say of posts for ${g.name} decides whether they go out`
        : `What people with the link say of posts for ${g.name} no longer decides whether they go out`,
      id,
    )
  }
  return { ok: true }
}

/** The posts a link shows: the one it is for, or what is planned for a group. */
function behind(inst: Instance, key: string) {
  const [what, sig = ''] = key.split('.')
  const id = what.replace(PLAN, '')
  const group =
    what === id ? null : inst.db.select().from(channelGroups).where(eq(channelGroups.id, id)).get()
  const since = (what === id ? row(inst, id) : group)?.sharedAt
  if (!since || !isSignature(inst, words(what, since), sig))
    throw new UserError('This link does not work any more.', 'NOT_FOUND')
  if (!group) return { list: [postList.get(inst, id)] }
  const on = groups.channelsOf(inst, id)
  return { list: planned(inst, on), on, name: group.name, likedGoOut: group.likedGoOut }
}

/** What someone with the link of a group sees: what comes next on its channels. */
const planned = (inst: Instance, channels: string[]) =>
  postList.list(inst, {
    channels,
    status: ['draft', 'scheduled', 'publishing'],
    // Drafts with no day are not planned yet.
    from: inst.now(),
    limit: NEXT,
  })

/** Of each plan someone has a link to: how many posts it shows, and how many have no answer as they are now. */
export const unanswered = (inst: Instance) =>
  groups
    .list(inst)
    .filter((g) => g.shared)
    .map((g) => {
      const list = planned(inst, g.channels)
      return { id: g.id, all: list.length, open: list.filter((p) => !p.remarks.at(-1)?.now).length }
    })

/** More than a few people write under one post, and a link that got around cannot fill the disk. */
const MOST = 30

/**
 * What someone with such a link says of the post: that it looks good, or what to change. `seen`:
 * the version of the post they have in front of them.
 */
export function remark(
  inst: Instance,
  key: string,
  {
    id,
    seen,
    ok,
    text: said,
    words: own,
    by,
  }: { id: string; seen: string; ok: boolean; text: string; words?: string; by?: string },
) {
  const { list, on, name, likedGoOut } = behind(inst, key)
  const p = list.find((x) => x.id === id)
  const text = said.trim()
  const words = ok ? undefined : own?.trim()
  if (!ok && !text && !words) throw new UserError('Write what you would change first.')
  if (!p || p.status === 'published') throw new UserError('This post is out already.')
  if (seen !== p.version)
    throw new UserError(
      'This post was changed while you had it open. Look at it again, then answer.',
      'CONFLICT',
    )
  const before = editable(p, on ?? p.channels)
  if (words && before === null)
    throw new UserError('The text of this post cannot be changed here. Say what you would change.')
  if (words && words === before?.trim()) throw new UserError('Change the text first.')
  if (p.remarks.length >= MOST)
    throw new UserError('This post has all the answers it can take. Tell the person who sent it.')
  const last = p.remarks.at(-1)
  // Pressed twice, or sent again after a lost answer. Of a post changed since, it is news.
  if (
    last?.now &&
    last.ok === ok &&
    last.text === text &&
    last.words === words &&
    last.by === (by || undefined)
  )
    return { ok: true }
  // Before it is written down: what they ask is of the post as it is now.
  const held = likedGoOut && !ok && p.status === 'scheduled' && hold(inst, p)
  const remarks = [
    ...row(inst, id)!.remarks,
    { at: +inst.now(), ok, text, ...(words && { words }), of: seen, ...(by && { by }) },
  ]
  // Not a change to the post: a composer that has it open can still save.
  inst.db.update(posts).set({ remarks }).where(eq(posts.id, p.id)).run()
  const what = [
    ok && 'Looks good',
    words && 'Another text',
    (words || text) && `“${snip(words || text)}”`,
  ]
    .filter(Boolean)
    .join(': ')
  auditPost(inst, null, 'post.remark', p, by ? `${by}: ${what}` : what)
  // With words, it may be fine but for something.
  const goes = likedGoOut && ok && !text && p.status === 'draft' ? schedule(inst, p, on) : undefined
  const answer = { p, ok, text: words || text, by, goes, held, words: !!words }
  if (name === undefined) tell(inst, [answer])
  else gather(inst, key, name, answer)
  return { ok: true }
}

/** Longer ones are for the person's own editor. */
const MOST_WORDS = 5000
/**
 * The text of a post, where someone with its link may write another: all they see have it, and
 * nothing in it is only for you (a link to another post, a note on a story).
 */
function editable(p: postList.PostDTO, on: string[]) {
  const own = p.channels.some((c) => on.includes(c) && p.overrides[c] !== undefined)
  const note = p.story && !p.storyText
  return own || note || quotedIn(p.text).length || p.text.length > MOST_WORDS || !p.text.trim()
    ? null
    : p.text
}

/** Liked, so it goes out at its time. Null, or why not: it then stays a draft. */
function schedule(inst: Instance, p: postList.PostDTO, on: string[]): string | null {
  if (!p.channels.every((c) => on.includes(c)))
    return 'it also goes to a channel outside the group.'
  if (p.remarks.some((r) => r.now && (r.text || r.words)))
    return 'someone asked to change something in it.'
  try {
    const now = store(inst, { ...asSaved(p), action: 'schedule' }, '')
    auditPost(inst, null, 'post.schedule', now, 'Someone with the link likes it')
    return null
  } catch (e) {
    return errMsg(e)
  }
}

/** To be changed first: it waits as a draft. False once some of it is on its way or out. */
function hold(inst: Instance, p: postList.PostDTO) {
  const waits = inst.db
    .select({ id: posts.id })
    .from(posts)
    .where(and(eq(posts.id, p.id), nothingOut(inst)))
    .get()
  if (!waits) return false
  const now = store(inst, { ...asSaved(p), action: 'draft' }, '')
  auditPost(inst, null, 'post.draft', now, 'Someone with the link wants it changed')
  return true
}

/** `goes`: null when that scheduled it, else why it could not. */
type Answer = {
  p: postList.PostDTO
  ok: boolean
  text: string
  /** `text` is how they would have the post. */
  words: boolean
  by?: string
  goes?: string | null
  /** It was scheduled, and is a draft again. */
  held?: boolean
}
const waiting = new WeakMap<
  Instance,
  Map<string, { all: Map<string, Answer>; timer?: ReturnType<typeof setTimeout> }>
>()

/** Someone goes through a whole plan: phones hear of it once, two minutes after the last answer. */
function gather(inst: Instance, key: string, plan: string, answer: Answer) {
  const plans = waiting.get(inst) ?? new Map()
  waiting.set(inst, plans)
  const w = plans.get(key) ?? { all: new Map() }
  plans.set(key, w)
  const before = w.all.get(answer.p.id)?.held
  // Said again, it still is, unless they like it by now.
  w.all.set(answer.p.id, { ...answer, held: answer.held || (before && answer.goes !== null) })
  clearTimeout(w.timer)
  w.timer = setTimeout(() => {
    plans.delete(key)
    tell(inst, [...w.all.values()], plan)
  }, inst.jobs.retryBaseMs * 4).unref()
}

function tell(inst: Instance, all: Answer[], plan?: string) {
  const [{ p, ok, text, goes, held, words }] = all
  const good = all.filter((x) => x.ok).length
  const due = all.filter((x) => x.goes === null).length
  const stuck = all.filter((x) => x.goes).length
  const back = all.filter((x) => x.held).length
  const who = andList([...new Set(all.map((x) => x.by || 'Someone'))])
  void notify(inst, {
    ...(all.length === 1
      ? {
          title: `${who} ${ok ? 'says your post looks good' : words ? 'wrote another text for a post' : 'asks you to change a post'}`,
          body: goes
            ? `It is still a draft: ${goes}`
            : (goes === null ? 'Scheduled: ' : held ? 'Back in your drafts: ' : '') +
              (text ? cut(text, 160) : called(inst, p)),
          url: inst.url(`?post=${p.id}`),
          tag: `remark-${p.id}`,
        }
      : {
          title: `${who} looked over ${all.length} posts for ${plan}`,
          body: [
            good && `${good} ${good === 1 ? 'looks' : 'look'} good`,
            due && `${due} scheduled`,
            stuck && `${stuck} still ${stuck === 1 ? 'a draft' : 'drafts'}`,
            good < all.length && `${all.length - good} to change`,
            back && `${back} back in your drafts`,
          ]
            .filter(Boolean)
            .join(', '),
          url: inst.url('queue'),
          tag: `remarks-${plan}`,
        }),
    about: 'news',
  }).catch((e) => inst.log.warn('push failed', errMsg(e)))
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
  'sound',
  'topic',
  'background',
  'textAbove',
  'commentPrompt',
  'longText',
  'button',
  'event',
  'summary',
  'warning',
  'sensitive',
  'storyText',
  'place',
] as const

/** The name of the group a link shows the plan of; null for a post's. */
export const planOf = (inst: Instance, key: string) => behind(inst, key).name ?? null

/** The same posts for a calendar; null when that link does not work, or is for one post. */
export function behindPlan(inst: Instance, key: string) {
  try {
    const { list, on, name } = behind(inst, key)
    return on ? { list, on, name } : null
  } catch (e) {
    if (e instanceof UserError) return null
    throw e
  }
}

/** What is behind such a link. `plan`: the name of the group it is for. */
export function shared(inst: Instance, key: string) {
  const { list, on, name, likedGoOut } = behind(inst, key)
  return { ...seen(inst, list, on, name), likedGoOut, by: from(inst) }
}

function seen(
  inst: Instance,
  list: postList.PostDTO[],
  on?: string[] | null,
  name?: string | null,
) {
  const known = channels.summaries(inst).filter((c) => !on || on.includes(c.id))
  const faces = known
    .filter((c) => list.some((p) => p.channels.includes(c.id)))
    .map((c) => {
      const face = channels.picture(inst, c.id)
      // Its own link needs a sign-in.
      return [c.id, face && `data:image/webp;base64,${Buffer.from(face).toString('base64')}`]
    })
  return {
    tz: tz(inst),
    plan: name,
    pictures: Object.fromEntries(faces) as Record<string, string | null>,
    posts: list.map((p) => looks(inst, p, known)),
  }
}

/** Posts as their readers will see them, for the chat they were written in. */
export function view(inst: Instance, ids: string[]) {
  const list = [...new Set(ids)].map((id) => postList.get(inst, id))
  const none = list.find((p) => !p.channels.length)
  if (none)
    throw new UserError(`${called(inst, none)} has no channel yet, so there is nothing to show.`)
  return { ...seen(inst, list), made: +inst.now() }
}

/** What the readers of a post will see, and when. */
function looks(inst: Instance, p: postList.PostDTO, list: ReturnType<typeof channels.summaries>) {
  const { thread, noThread, overrides, firstComment, story, storyText, carousel, poll } = p
  // A note is for yourself.
  const note = story && !storyText
  const text = note ? '' : p.text
  const {
    collaborators,
    tags,
    music,
    sound,
    topic,
    background,
    textAbove,
    commentPrompt,
    button,
    event,
    summary,
    warning,
    sensitive,
  } = p
  // A link that is counted has its code once it is sent.
  const own = { ...general(inst), linksVia: null }
  const ids = list.map((c) => c.id)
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
    id: p.id,
    /** When it went out, or is meant to. Null: no time yet. */
    at: p.publishedAt ?? p.scheduledAt,
    out: p.status === 'published',
    draft: p.status === 'draft',
    remarks: p.remarks,
    version: p.version,
    /** What they may write another text for. */
    text: p.status === 'published' ? null : editable(p, ids),
    /** Read by them too, as it goes out by itself. */
    likedComment: p.likedComment && { text: p.likedComment.text, likes: p.likedComment.likes },
    wordAnswer: p.wordAnswer,
    channels: list
      .filter((c) => p.channels.includes(c.id))
      .map((one) => {
        const c = asSent(one, p)
        const words = (note ? undefined : overrides[c.id]) ?? text
        const quote =
          quoted && quoteOn(c.id, words, quoted, (id) => list.find((x) => x.id === id)?.look)
        const out = p.targets.find((t) => t.channelId === c.id && t.status === 'published')
        const theirs = out ? whenSent(out) : own
        const said = (words: string) => fromChannel(words, c.look, theirs)
        return {
          words: said(quote?.words ?? words),
          thread: thread.map(said),
          article: pageOn(c.look) === 'article' ? preview(said(words)) : undefined,
          comment: c.firstComment ? fromChannel(firstComment ?? '', one.look, theirs) : null,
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
          // In `pictures`, once for all the posts.
          picture: null,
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
      sound,
      topic,
      background,
      textAbove,
      commentPrompt,
      button,
      event,
      summary,
      warning,
      sensitive,
      media: p.media.map(open),
    },
  }
}
