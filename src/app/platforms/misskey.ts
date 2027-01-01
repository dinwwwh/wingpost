import { BRAND } from '../../brand'
import { errMsg } from '../../core/errors'
import { withoutMarkdown } from '../markdown'
import { cut, firstLink, misskeyNote, misskeyText, withMention } from './count'
import { server } from './mastodon'
import {
  ApiError,
  AuthExpiredError,
  fewAtATime,
  jsonOrThrow,
  type MediaFile,
  type Metrics,
  must,
  named,
  type OnAccount,
  PartGoneError,
  peekJson,
  pickMedia,
  type Platform,
  type PlatformCtx,
  pollOf,
  type RemoteReply,
  REPLY_PAGES,
  type ReplyFile,
  SetupError,
  tagOf,
  type TheirReply,
  uploadEach,
  votesOf,
} from './types'

/** The sign-in: it does not run out. Who it posts as, and what was asked for. */
type Token = { access: string; scopes: string[]; id?: string; name?: string }
/** One sign-in, until the person is back from it. */
type Session = { origin: string; id: string }

/** The most notes in one answer. */
const PAGE = 100
/** Misskey's limits for alt text and for a content warning. */
const MAX_ALT = 512
const MAX_CW = 100

/** Calls Misskey, where everything is a POST, and returns the answer's body. */
async function api(
  ctx: PlatformCtx,
  path: string,
  body: Record<string, unknown> | FormData,
  what?: string,
  /** A call made before there is a sign-in. */
  open = false,
): Promise<any> {
  const access = (ctx.token as Token | undefined)?.access
  if (!access && !open) throw new SetupError('Connect your Misskey account first')
  const isForm = body instanceof FormData
  const res = await ctx.fetch(`${server(ctx).origin}/api/${path}`, {
    method: 'POST',
    headers: {
      ...(!open && { authorization: `Bearer ${access}` }),
      ...(!isForm && { 'content-type': 'application/json' }),
    },
    body: isForm ? body : JSON.stringify(body),
  })
  const { code, info } = (res.ok ? undefined : (await peekJson(res))?.error) ?? {}
  if (res.status === 401 && !open)
    throw new AuthExpiredError('Misskey ended this sign-in. Reconnect the channel.')
  if (code === 'PERMISSION_DENIED')
    throw new ApiError(
      `Misskey ${what} failed: ${BRAND.name} was not allowed this. Reconnect the channel to allow it.`,
      403,
    )
  if (code === 'NO_FREE_SPACE')
    throw new SetupError(
      `Your Drive on ${server(ctx).host} is full. Delete files you no longer need there, then try again.`,
    )
  return jsonOrThrow(
    res,
    what ? `Misskey ${what}` : 'Misskey',
    info?.resetMs ? info.resetMs - Date.now() : 0,
  ).catch((e) => {
    // What its code says goes along: all of them have the status 400.
    throw e instanceof ApiError ? Object.assign(e, { code }) : e
  })
}
const is = (e: unknown, ...codes: string[]) =>
  e instanceof ApiError && codes.includes((e as { code?: string }).code ?? '')
const unless =
  (...codes: string[]) =>
  (e: unknown) => {
    if (!is(e, ...codes)) throw e
  }

const me = (ctx: PlatformCtx) => ctx.token as Token
const note = (ctx: PlatformCtx, noteId: string, what: string) =>
  api(ctx, 'notes/show', { noteId }, what)
const linkTo = (ctx: PlatformCtx, id: string) => `${server(ctx).origin}/notes/${id}`

/** The account's own notes, newest first. A plain repost is none. */
const own = (ctx: PlatformCtx, more: Record<string, unknown>, what: string): Promise<any[]> =>
  api(ctx, 'users/notes', { userId: me(ctx).id, limit: PAGE, withRenotes: false, ...more }, what)

async function upload(ctx: PlatformCtx, m: MediaFile, isSensitive = false): Promise<string> {
  const fd = new FormData()
  // Else it answers with the same file from before, which may have another alt text.
  fd.set('force', 'true')
  fd.set('isSensitive', String(isSensitive))
  if (m.alt) fd.set('comment', cut(m.alt, MAX_ALT))
  fd.set('name', m.name)
  fd.set('file', named(m))
  return must((await api(ctx, 'drive/files/create', fd, 'upload')).id, 'Misskey upload')
}

/** Its words without what only Misskey draws: $[tada yay], <center>, and marks such as **bold**. */
function drawn(text: string | null) {
  let words = text ?? ''
  // From the inside out: they may hold each other.
  for (let was = ''; was !== words;) {
    was = words
    words = words.replace(/\$\[[\w.,=-]+ ([^[\]]*)\]/g, '$1')
  }
  return words.replace(/<\/?(?:center|small|plain|b|s)>/g, '').replace(/<\/?i>/g, '_')
}

const handleOf = (ctx: PlatformCtx, u: any) => `${u.username}@${u.host ?? server(ctx).host}`
const filesOf = (n: any) =>
  (n.files ?? []).flatMap((f: any): ReplyFile[] => {
    const kind =
      f.type === 'image/gif'
        ? 'gif'
        : f.type.startsWith('image/')
          ? 'photo'
          : f.type.startsWith('video/') && 'video'
    const picture = (!f.isSensitive && f.thumbnailUrl) || undefined
    return kind ? [{ kind, picture, alt: f.comment || undefined }] : []
  })

/** What a reply needs to know of the note it answers. */
type Ref = {
  id: string
  by: string
  others: string[]
  visibility: string
  to: string[]
  cw?: string
}

/** Someone's note as the Inbox keeps it. */
function theirs(ctx: PlatformCtx, n: any): TheirReply {
  const { host } = server(ctx)
  const not = [`${me(ctx).name}@${host}`, handleOf(ctx, n.user)].map((x) => x.toLowerCase())
  // Everyone else it names: an answer reaches them all, as in Misskey.
  const others = [...(n.text ?? '').matchAll(/(?<![\w@/])@([\w-]+)(?:@([\w.-]+\w))?/g)]
    .map(([, name, at]) => `${name}@${at ?? host}`)
    .filter((x) => !not.includes(x.toLowerCase()))
  const about = n.replyId ?? n.renoteId ?? undefined
  return {
    remoteId: n.id,
    threadKey: `misskey:${n.userId}:${about ?? n.id}`,
    postRemoteId: about,
    authorName: n.user.name || n.user.username,
    authorHandle: `@${handleOf(ctx, n.user)}`,
    text: (n.cw ? `CW: ${n.cw}\n\n` : '') + withoutMarkdown(drawn(n.text)),
    createdAt: new Date(n.createdAt),
    replyRef: JSON.stringify({
      id: n.id,
      by: n.userId,
      others: [...new Set(others)],
      visibility: n.visibility,
      to: n.visibleUserIds ?? [],
      cw: n.cw || undefined,
    } satisfies Ref),
    url: n.url ?? n.uri ?? linkTo(ctx, n.id),
    files: filesOf(n),
  }
}

/** The note on this server that the first link in the text leads to: it goes out as a quote of it. */
async function quotedIn(ctx: PlatformCtx, text: string): Promise<string | undefined> {
  const id = misskeyNote(firstLink(text), server(ctx).host)
  if (!id) return
  // Never stops a post.
  const n = await note(ctx, id, 'quote').catch((e) => ctx.log('quote', errMsg(e)))
  return ['public', 'home'].includes(n?.visibility) ? id : undefined
}

export const misskey: Platform = {
  id: 'misskey',
  name: 'Misskey',
  short: 'Mi',
  // The default; test() reads the server's own.
  limit: 3000,
  about: 'Post to your account on any Misskey server.',
  hint: 'Type the server your account is on, then sign in there.',
  fields: [{ key: 'server', label: 'Server', placeholder: 'misskey.io', secret: false }],
  permissions: [
    {
      id: 'write:notes',
      label: 'write:notes',
      why: 'Publish, repost and delete posts, and send replies.',
      need: 'required',
    },
    {
      id: 'write:drive',
      label: 'write:drive',
      why: 'Upload photos and videos with their alt text.',
      need: 'required',
    },
    {
      id: 'read:account',
      label: 'read:account',
      why: 'Show which account it posts as.',
      need: 'required',
    },
    {
      id: 'write:reactions',
      label: 'write:reactions',
      why: 'Like replies from the inbox.',
      need: 'optional',
    },
    {
      id: 'write:account',
      label: 'write:account',
      why: 'Pin a post to your profile.',
      need: 'optional',
    },
    {
      id: 'read:notifications',
      label: 'read:notifications',
      why: 'Find replies and mentions for the inbox.',
      need: 'optional',
      feature: 'inbox',
    },
  ],
  // It takes no app: the server asks whether to let Wingpost in.
  guide: () => [],
  granted: (ctx) => (ctx.token as Token | undefined)?.scopes,
  oauth: true,
  threads: 'replies',
  poll: { options: 10, option: 50, files: true },
  firstComment: true,
  warning: 'own',
  maxWarning: MAX_CW,
  sensitive: true,
  visibility: {
    unlisted: 'everyone, but it is only in the home timeline of your followers.',
    private: 'your followers.',
  },
  media: {
    maxImages: 16,
    mixed: true,
    maxAlt: MAX_ALT,
    maxImageBytes: 30 * 1024 ** 2,
    maxVideoBytes: 30 * 1024 ** 2,
  },
  impressions: false,

  async test(ctx) {
    let keepLimits = false
    const [my, site] = await Promise.all([
      api(ctx, 'i', {}, 'sign-in'),
      // Some servers allow longer posts. One briefly down keeps the limit saved before.
      api(ctx, 'meta', { detail: false }, 'server').catch(() => {
        keepLimits = true
        return null
      }),
    ])
    const { access, scopes } = me(ctx)
    must(my.id, 'Misskey sign-in')
    ctx.saveToken({ access, scopes, id: my.id, name: my.username } satisfies Token)
    const { host } = server(ctx)
    const mb = my.policies?.maxFileSizeMb
    const bytes = mb > 0 ? mb * 1024 ** 2 : undefined
    return {
      // An id is only unique on its own server.
      id: `${my.id}@${host}`,
      name: my.name || my.username,
      handle: `@${my.username}@${host}`,
      picture: my.avatarUrl ?? undefined,
      held: my.isSilenced
        ? `The moderators of ${host} limited this account: only people who follow it see its posts.`
        : my.movedTo
          ? 'This account moved to another one, and its followers with it. Connect that one instead.'
          : null,
      limit: site?.maxNoteTextLength > 0 ? site.maxNoteTextLength : undefined,
      keepLimits,
      media: { maxImageBytes: bytes, maxVideoBytes: bytes },
    }
  },

  /** Misskey's own way to sign in (MiAuth): no app is made, the person lets in this one session. */
  async authorize(ctx, redirectUri, state) {
    const { origin, host } = server(ctx)
    const site = await api(ctx, 'meta', { detail: false }, 'sign-in', true).catch((e) => {
      if (e instanceof ApiError && e.status < 500) return null
      throw e
    })
    if (!site?.version)
      throw new SetupError(
        `${host} is not a Misskey server. Check its address, or add it as a Mastodon account if it is one.`,
      )
    const id = crypto.randomUUID()
    const back = new URL(redirectUri)
    back.searchParams.set('state', state)
    const u = new URL(`/miauth/${id}`, origin)
    u.search = new URLSearchParams({
      name: BRAND.name,
      callback: back.href,
      permission: ctx.scopes.join(','),
    }).toString()
    return { url: u.href, keep: { origin, id } satisfies Session }
  },

  async callback(ctx, _params, _redirectUri, keep) {
    const { origin, id } = keep as Session
    if (server(ctx).origin !== origin)
      throw new Error('The server was changed during this sign-in. Connect again.')
    const got = await api(ctx, `miauth/${id}/check`, {}, 'sign-in', true)
    if (!got.ok) throw new Error('Misskey sign-in was cancelled. Connect again to finish.')
    ctx.saveToken({
      access: must(got.token, 'Misskey sign-in'),
      scopes: ctx.scopes,
    } satisfies Token)
    return this.test(ctx)
  },

  async publish(ctx, parts, progress) {
    const ids = [...progress.done]
    for (const [i, part] of parts.entries()) {
      if (ids[i]) continue // already live from an earlier try
      const files = await uploadEach(pickMedia(part.media, this.media), (m) =>
        upload(ctx, m, !!part.sensitive),
      )
      const renoteId = await quotedIn(ctx, part.text)
      progress.sending(i)
      const { createdNote } = await api(
        ctx,
        'notes/create',
        {
          text: misskeyText(part.text) || null,
          cw: part.warning,
          visibility:
            part.visibility && { unlisted: 'home', private: 'followers' }[part.visibility],
          fileIds: files.length ? files : undefined,
          replyId: ids[i - 1],
          renoteId,
          poll: part.poll && {
            choices: part.poll.options,
            expiredAfter: part.poll.days * 86400_000,
          },
        },
        'post',
      ).catch((e) => {
        // The post it replies to was deleted there: every try would fail the same way.
        if (is(e, 'NO_SUCH_REPLY_TARGET'))
          throw new PartGoneError(
            'The post was deleted on Misskey, so the rest has nothing to go under. Take Misskey off this post, or delete the post.',
          )
        throw e
      })
      ids[i] = must(createdNote?.id, 'Misskey post')
      progress.created(i, ids[i])
    }
    return { id: ids[0], url: linkTo(ctx, ids[0]) }
  },

  async find(ctx, { text, since, done }) {
    const list = await own(ctx, { withReplies: true, sinceDate: +since - 1 }, 'posts')
    const words = misskeyText(text).trim()
    const it = list.find(
      (n) =>
        new Date(n.createdAt) >= since && !done.includes(n.id) && (n.text ?? '').trim() === words,
    )
    // One with no words may be another post with no words.
    if (it) return words ? it.id : undefined
    // More were made since than one page holds.
    return list.length >= PAGE ? undefined : null
  },

  async remove(ctx, { id }) {
    await api(ctx, 'notes/delete', { noteId: id }, 'delete').catch(unless('NO_SUCH_NOTE'))
  },

  async repost(ctx, id) {
    // A second one would stand beside the first.
    const list = await own(ctx, { withRenotes: true }, 'repost')
    if (!list.some((n) => n.renoteId === id && !n.text && !n.files?.length))
      await api(ctx, 'notes/create', { renoteId: id }, 'repost')
  },

  async pin(ctx, id) {
    await api(ctx, 'i/pin', { noteId: id }, 'pin').catch((e) => {
      if (is(e, 'PIN_LIMIT_EXCEEDED'))
        throw new SetupError(
          `No more posts can be pinned on ${server(ctx).host}. Unpin an older one there, then pin this one there too.`,
        )
      unless('ALREADY_PINNED')(e)
    })
  },

  async fetchReplies(ctx, since) {
    const out: RemoteReply[] = []
    let untilId: string | undefined
    for (let page = 0; page < REPLY_PAGES; page++) {
      const list: any[] = await api(
        ctx,
        'i/notifications',
        {
          limit: PAGE,
          untilId,
          // They stay unread there.
          markAsRead: false,
          includeTypes: ['reply', 'mention', 'quote'],
        },
        'notifications',
      )
      const fresh = list.filter((n) => new Date(n.createdAt) >= since)
      for (const { note: n, createdAt } of fresh)
        if (n?.user && n.userId !== me(ctx).id)
          out.push({ ...theirs(ctx, n), createdAt: new Date(createdAt) })
      const last = list.at(-1)?.id
      // A page may have fewer: those of people you muted are left out.
      if (!last || fresh.length < list.length || last === untilId) break
      untilId = last
    }
    // Your own answers are in no notification.
    const mine = await own(ctx, { withReplies: true }, 'replies').catch(
      (e) => (ctx.log('own replies', errMsg(e)), []),
    )
    for (const n of mine)
      if (n.replyId && new Date(n.createdAt) >= since)
        out.push({
          mine: true,
          remoteId: n.id,
          postRemoteId: n.replyId,
          text: withoutMarkdown(drawn(n.text)),
          createdAt: new Date(n.createdAt),
          url: linkTo(ctx, n.id),
          files: filesOf(n),
        })
    return out
  },

  async watch(ctx, word, since) {
    const list: any[] = await api(
      ctx,
      'notes/search-by-tag',
      { tag: tagOf(word), limit: 40 },
      'posts to watch',
    )
    return list
      .filter((n) => n.userId !== me(ctx).id && new Date(n.createdAt) >= since)
      .map((n) => theirs(ctx, n))
  },

  // Whom it answers hears of it without being named.
  replyMention: (replyRef) =>
    (JSON.parse(replyRef) as Ref).others.map((a) => `@${a}`).join(' ') || undefined,
  replyWarning: (replyRef) => (JSON.parse(replyRef) as Ref).cw,
  replyPrivate: (replyRef) => (JSON.parse(replyRef) as Ref).visibility === 'specified',

  replyPhoto: (ctx, m) => upload(ctx, m),
  async reply(ctx, replyRef, text, photo) {
    const ref: Ref = JSON.parse(replyRef)
    const { createdNote } = await api(
      ctx,
      'notes/create',
      {
        text: withMention(this.replyMention!(replyRef), text, server(ctx).host).trim() || null,
        replyId: ref.id,
        fileIds: photo && [photo],
        // As private as theirs, behind the same content warning.
        visibility: ref.visibility,
        visibleUserIds:
          ref.visibility === 'specified'
            ? [...new Set([ref.by, ...ref.to])].filter((id) => id !== me(ctx).id)
            : undefined,
        cw: ref.cw && cut(ref.cw, MAX_CW),
      },
      'reply',
    )
    return { id: must(createdNote?.id, 'Misskey reply') }
  },

  async like(ctx, { id }, on) {
    await (
      on
        ? api(ctx, 'notes/reactions/create', { noteId: id, reaction: '❤️' }, 'like')
        : api(ctx, 'notes/reactions/delete', { noteId: id }, 'like')
    ).catch(unless('ALREADY_REACTED', 'NOT_REACTED'))
  },

  async votes(ctx, id) {
    const { poll } = await note(ctx, id, 'poll')
    return poll ? votesOf(poll.choices.map((c: any) => c.votes ?? 0)) : null
  },

  async people(ctx, words) {
    const [username, host] = words.split('@')
    const list: any[] = await api(
      ctx,
      'users/search-by-username-and-host',
      { username, host: host || undefined, limit: 5, detail: false },
      'people',
    )
    return list.map((u) => ({ handle: handleOf(ctx, u), name: u.name || u.username }))
  },

  async compare(ctx, handle) {
    const [username, at] = handle.split('@')
    const host = at && at.toLowerCase() !== server(ctx).host ? at : null
    const u = await api(ctx, 'users/show', { username, host }, 'account').catch((e) => {
      throw is(e, 'NO_SUCH_USER') ? new ApiError(e.message, 404) : e
    })
    const list: any[] = await api(
      ctx,
      'users/notes',
      { userId: u.id, limit: PAGE, withRenotes: false },
      'posts',
    )
    return {
      id: `${u.id}@${server(ctx).host}`,
      name: u.name || u.username,
      handle: handleOf(ctx, u),
      url: u.url ?? u.uri ?? `${server(ctx).origin}/@${u.username}`,
      followers: u.followersCount,
      back: list.length < PAGE ? undefined : new Date(list.at(-1).createdAt),
      posts: list
        .filter((n) => !n.replyId)
        .map((n) => ({
          at: new Date(n.createdAt),
          url: n.url ?? n.uri ?? linkTo(ctx, n.id),
          text: withoutMarkdown(drawn(n.text)),
          engagements: engaged(n),
        })),
    }
  },

  followers: async (ctx) => (await api(ctx, 'i', {}, 'followers')).followersCount,

  async posts(ctx) {
    const list = await own(ctx, {}, 'posts')
    return list
      .filter((n) => n.visibility !== 'specified' && !n.channelId)
      .map((n): OnAccount => {
        const [file, more] = n.files ?? []
        // Pictures of the server's own (:blobcat:) are only their names elsewhere.
        const marked = drawn(n.text)
          .replace(/ ?:[a-z][\w+-]*:/gi, '')
          .trim()
        return {
          id: n.id,
          url: linkTo(ctx, n.id),
          at: new Date(n.createdAt),
          text: withoutMarkdown(marked),
          marked,
          names: Object.fromEntries(
            [...marked.matchAll(/(?<![\w@/])@([\w-]+)(?![\w-]*@)/g)].map(([, name]) => [
              name,
              `${name}@${server(ctx).host}`,
            ]),
          ),
          // A quote is not in its words.
          link: n.renoteId ? linkTo(ctx, n.renoteId) : undefined,
          files: file && (file.type.startsWith('video/') ? 'video' : more ? 'photos' : 'photo'),
          warning: n.cw || undefined,
          // It does not say why they are covered.
          sensitive: file?.isSensitive ? 'suggestive' : undefined,
          closed: n.visibility === 'followers',
          after: n.replyId ?? undefined,
          poll: n.poll
            ? pollOf(
                n.poll.choices.map((c: any) => c.text),
                n.createdAt,
                n.poll.expiresAt ?? undefined,
              )
            : undefined,
        }
      })
  },

  filesOn: async (ctx, id) =>
    ((await note(ctx, id, 'posts')).files ?? []).map((f: any) => ({
      url: f.url ?? undefined,
      alt: f.comment ?? undefined,
    })),

  async metrics(ctx, ids) {
    const out: Record<string, Metrics> = {}
    await fewAtATime(ids, async (id) => {
      const n = await note(ctx, id, 'metrics').catch(unless('NO_SUCH_NOTE'))
      if (n)
        out[id] = {
          impressions: 0,
          likes: n.reactionCount ?? 0,
          reposts: n.renoteCount ?? 0,
          replies: n.repliesCount ?? 0,
          clicks: 0,
        }
    })
    return out
  },
}

const engaged = (n: any) => (n.reactionCount ?? 0) + (n.renoteCount ?? 0) + (n.repliesCount ?? 0)
