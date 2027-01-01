import { BRAND } from '../../brand'
import { errMsg } from '../../core/errors'
import { cut, firstLink, mastodonPost, withMention } from './count'
import { languageOf } from './language'
import {
  ApiError,
  AuthExpiredError,
  decode,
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
  POLLS_10_MIN,
  pollWait,
  type RemoteReply,
  REPLY_PAGES,
  type ReplyFile,
  SetupError,
  signInRefused,
  tagOf,
  type TheirReply,
  votesOf,
} from './types'

/**
 * The sign-in: its access token and when it runs out (Mastodon's does not), who it posts as and the
 * scopes it has, and `oneByOne` once the server turns out to have no batch lookup of posts (before 4.3).
 */
type Token = {
  access: string
  ends?: number
  id?: string
  acct?: string
  scopes?: string[]
  oneByOne?: boolean
}
/** The app made on a server for one sign-in, until the person is back from it. */
type App = { origin: string; id: string; secret: string }
export const tokenOf = (ctx: PlatformCtx) => ctx.token as Token | undefined

/** The server address as https://host, from "mastodon.social" or a pasted link. */
export function server(ctx: PlatformCtx): URL {
  let s = (ctx.keys.server ?? '').trim().replace(/\/+$/, '')
  const such = ctx.name === 'Misskey' ? 'misskey.io' : `${ctx.name.toLowerCase()}.social`
  if (!s) throw new SetupError(`Add your ${ctx.name} server, such as ${such}`)
  if (!/^https?:\/\//i.test(s)) s = `https://${s}`
  const u = URL.parse(s)
  if (!u || u.protocol !== 'https:' || !u.hostname.includes('.'))
    throw new SetupError(`The ${ctx.name} server should look like ${such}`)
  return u
}

const notMastodon = (ctx: PlatformCtx) =>
  new SetupError(
    `${server(ctx).host} is not a ${ctx.name} server. Check its address${ctx.name === 'Mastodon' ? ', or add it as a Misskey account if it is one' : ''}.`,
  )

/** Calls the Mastodon API and returns the answer's body. `open`: a call made before there is a sign-in. */
export async function api(
  ctx: PlatformCtx,
  path: string,
  opts: {
    json?: unknown
    form?: FormData
    key?: string
    what?: string
    method?: string
    open?: boolean
  } = {},
): Promise<any> {
  const token = tokenOf(ctx)?.access
  if (!token && !opts.open) throw new SetupError(`Connect your ${ctx.name} account first`)
  const what = opts.what ? `${ctx.name} ${opts.what}` : ctx.name
  const headers: Record<string, string> = opts.open ? {} : { authorization: `Bearer ${token}` }
  if (opts.json !== undefined) headers['content-type'] = 'application/json'
  // Mastodon keeps a create's answer for an hour under this key: sending it again posts nothing new.
  if (opts.key) headers['idempotency-key'] = opts.key
  const res = await ctx.fetch(`${server(ctx).origin}${path}`, {
    method: opts.method ?? (opts.json !== undefined || opts.form ? 'POST' : 'GET'),
    headers,
    body: opts.form ?? (opts.json === undefined ? undefined : JSON.stringify(opts.json)),
  })
  if (res.status === 401 && !opts.open)
    throw new AuthExpiredError(`${ctx.name} ended this sign-in. Reconnect the channel.`)
  if (res.status === 403 && String((await peekJson(res))?.error).includes('scope'))
    throw new ApiError(
      `${what} failed: ${BRAND.name} was not allowed this. Reconnect the channel to allow it.`,
      403,
    )
  // A limit says when it resets, as a date.
  const reset = Date.parse(res.headers.get('x-ratelimit-reset') ?? '')
  const wait = res.status === 429 && reset ? reset - Date.now() : 0
  return jsonOrThrow(res, what, wait)
}

/** Uploads a file with its alt text and waits until Mastodon has processed it (video takes a while). */
async function upload(ctx: PlatformCtx, m: MediaFile): Promise<string> {
  const fd = new FormData()
  fd.set('file', named(m))
  if (m.alt) fd.set('description', cut(m.alt, 1500))
  const cover = m.kind === 'video' && (await m.still())
  if (cover) fd.set('thumbnail', cover, 'cover.jpg')
  let media = await api(ctx, '/api/v2/media', { form: fd, what: 'upload' })
  const id: string = must(media.id, `${ctx.name} upload`)
  // No url yet means still processing.
  for (let n = 0; !media.url; n++) {
    if (n >= POLLS_10_MIN)
      throw new Error(`${ctx.name} is still processing ${m.name}. Try again later.`)
    await pollWait(ctx, n)
    media = await api(ctx, `/api/v1/media/${id}`, { what: 'upload' })
  }
  return id
}

/** Post text from Mastodon's HTML: paragraphs and line breaks kept, tags dropped. */
export function plain(html: string): string {
  // A tag ends somewhere in here: a "<" after the last end is text (and slow to look past each time).
  const end = html.lastIndexOf('>') + 1
  const text = html
    .slice(0, end)
    // The link to a quoted post, for apps that show no quotes.
    .replace(/<p class="quote-inline">.*?<\/p>/s, '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/p>\s*<p[^>]*>/gi, '\n\n')
    .replace(/<[^>]+>/g, '')
  return decode(text + html.slice(end)).trim()
}

/** Links behind words (GoToSocial, Sharkey) with their address after the words. */
const withLinks = (html: string) =>
  html.replace(/<a\s([^>]*)>([^]*?)<\/a>/gi, (link, about: string, inside: string) => {
    const to = /href="(https?:[^"]+)"/i.exec(about)?.[1]
    const words = inside.replace(/<[^>]+>/g, '')
    // People and hashtags are links too.
    if (!to || !words || /^[@#]|^https?:/.test(words) || /mention|hashtag|"tag"/.test(about))
      return link
    return to.replace(/^https?:\/\/(www\.)?/, '').startsWith(words) ? to : `${link} (${to})`
  })

/** The photos and videos of a reply. */
const filesOf = (st: any) =>
  (st.media_attachments ?? []).flatMap((m: any): ReplyFile[] => {
    const kind = ({ image: 'photo', video: 'video', gifv: 'gif' } as const)[m.type as string]
    const picture = (!st.sensitive && m.preview_url) || undefined
    return kind ? [{ kind, picture, alt: m.description || undefined }] : []
  })

const metricsOf = (s: any): Metrics => ({
  impressions: 0,
  likes: s.favourites_count ?? 0,
  reposts: (s.reblogs_count ?? 0) + (s.quotes_count ?? 0),
  replies: s.replies_count ?? 0,
  clicks: 0,
})

const gone = (e: unknown) => e instanceof ApiError && e.status === 404

/** What a server says of itself. Older ones, and relatives such as Sharkey, only do so in the first place. */
const instance = (ctx: PlatformCtx, opts?: Parameters<typeof api>[2]) =>
  api(ctx, '/api/v2/instance', opts).catch((e) => {
    if (gone(e)) return api(ctx, '/api/v1/instance', opts)
    throw e
  })

/** Broad scopes cover every scope under them ("read" covers "read:statuses"). */
const covers = (granted: string[], scope: string) =>
  granted.includes(scope) || granted.includes(scope.split(':')[0])

/**
 * The post on this server that the first link in the text leads to: it goes out as a quote, if its
 * author lets this account quote it (Mastodon 4.5+ says). Never stops a post.
 */
async function quotedIn(ctx: PlatformCtx, text: string): Promise<string | undefined> {
  const id = mastodonPost(firstLink(text), server(ctx).host)
  if (!id) return
  const st = await api(ctx, `/api/v1/statuses/${id}`).catch((e) => ctx.log('quote', errMsg(e)))
  return st?.quote_approval?.current_user === 'automatic' ? id : undefined
}

/** Someone's post as the Inbox keeps it. */
const theirs = (st: any, by: any, where: string, me?: string): Omit<TheirReply, 'threadKey'> => ({
  remoteId: st.id,
  authorName: by.display_name || by.username,
  authorHandle: '@' + by.acct,
  // A content warning is shown first, as Mastodon shows it over the post.
  text: (st.spoiler_text ? `CW: ${st.spoiler_text}\n\n` : '') + plain(st.content ?? ''),
  createdAt: new Date(st.created_at),
  replyRef: JSON.stringify({
    id: st.id,
    acct: by.acct,
    // Everyone else it names (a group message): an answer reaches them all, as in Mastodon.
    others: (st.mentions ?? [])
      .filter((m: any) => m.id !== me && m.id !== by.id)
      .map((m: any) => m.acct),
    visibility: st.visibility,
    cw: st.spoiler_text || undefined,
  }),
  url: st.url ?? undefined,
  files: filesOf(st),
  // The person's own filters: the server only says that one applies.
  unwanted: st.filtered?.some((f: any) => f.filter.context.includes(where)),
})

export const mastodon: Platform = {
  id: 'mastodon',
  name: 'Mastodon',
  short: 'M',
  // The default; test() reads the server's own. Links count as 23, and @name@server as @name.
  limit: 500,
  about: 'Post to your Mastodon account on any server.',
  hint: 'Type the server your account is on, then sign in there.',
  fields: [{ key: 'server', label: 'Server', placeholder: 'mastodon.social', secret: false }],
  permissions: [
    {
      id: 'write:statuses',
      label: 'write:statuses',
      why: 'Publish posts and threads, and send replies.',
      need: 'required',
    },
    {
      id: 'write:media',
      label: 'write:media',
      why: 'Upload images and video with their alt text.',
      need: 'required',
    },
    {
      id: 'write:favourites',
      label: 'write:favourites',
      why: 'Like replies from the inbox.',
      need: 'optional',
    },
    {
      id: 'write:accounts',
      label: 'write:accounts',
      why: 'Pin a post to your profile.',
      need: 'optional',
    },
    {
      id: 'read:accounts',
      label: 'read:accounts',
      why: 'Show which account it posts as, and find people to mention.',
      need: 'required',
    },
    {
      id: 'read:notifications',
      label: 'read:notifications',
      why: 'Find replies and mentions for the inbox.',
      need: 'optional',
      feature: 'inbox',
    },
    {
      id: 'read:statuses',
      label: 'read:statuses',
      why: 'Read likes, boosts and replies for analytics, quote posts, and check if a post went out when no answer came.',
      need: 'optional',
      feature: 'analytics',
    },
  ],
  // Wingpost makes its own app on the server, so there is nothing to set up by hand.
  guide: () => [],
  granted(ctx) {
    const scopes = tokenOf(ctx)?.scopes
    return scopes && this.permissions.map((p) => p.id).filter((id) => covers(scopes, id))
  },
  oauth: true,
  threads: 'replies',
  poll: { options: 4, option: 50 },
  covers: true,
  firstComment: true,
  warning: 'own',
  sensitive: true,
  visibility: {
    unlisted: 'everyone, but it is not in public timelines, in searches or under hashtags.',
    private: 'your followers.',
  },
  // Mastodon 4's limits (3.x took 10 MB images and 40 MB video).
  media: {
    maxImages: 4,
    maxImageBytes: 16_000_000,
    maxVideoBytes: 99_000_000,
    maxPixels: 7680 * 4320,
    maxGifPixels: 1280 * 720,
    maxVideoPixels: 3840 * 2160,
  },
  impressions: false,

  async test(ctx) {
    let keepLimits = false
    const [me, site] = await Promise.all([
      api(ctx, '/api/v1/accounts/verify_credentials', { what: 'sign-in' }).catch((e) => {
        throw e instanceof ApiError && e.status === 404 ? notMastodon(ctx) : e
      }),
      // Some servers allow longer posts, or more or larger files. One briefly down keeps the limits
      // saved before.
      instance(ctx).catch((e) => {
        keepLimits = !gone(e)
        return null
      }),
    ])
    const n = (x: unknown) => (Number.isInteger(x) && (x as number) > 0 ? (x as number) : undefined)
    const files = site?.configuration?.media_attachments
    must(me.id, `${ctx.name} sign-in`)
    const { access, ends, scopes } = tokenOf(ctx)!
    ctx.saveToken({
      access,
      ends,
      id: me.id,
      acct: me.acct,
      scopes,
    } satisfies Token)
    // Your own account's acct is the bare name: add the server.
    return {
      // An id is only unique on its own server.
      id: `${me.id}@${server(ctx).host}`,
      name: me.display_name || me.username,
      handle: `@${me.acct}@${server(ctx).host}`,
      picture: me.avatar_static,
      held: me.limited
        ? `The moderators of ${server(ctx).host} limited this account: only people who follow it see its posts. To read why, or to appeal, open Preferences › Account there.`
        : me.moved
          ? `This account moved to @${me.moved.acct}, and its followers with it. Connect that one instead.`
          : null,
      // Akkoma and Pleroma have names of their own for both.
      limit: n(site?.configuration?.statuses?.max_characters ?? site?.max_toot_chars),
      keepLimits,
      media: {
        maxImages: n(site?.configuration?.statuses?.max_media_attachments),
        maxImageBytes: n(files?.image_size_limit ?? site?.upload_limit),
        maxVideoBytes: n(files?.video_size_limit ?? site?.upload_limit),
        maxPixels: n(files?.image_matrix_limit),
        maxVideoPixels: n(files?.video_matrix_limit),
      },
    }
  },

  /** Makes an app on the person's server, which then asks them to let it in. */
  async authorize(ctx, redirectUri, state) {
    // Each would only show an error of its own when signed in to as the other.
    const site = await instance(ctx, { open: true }).catch(() => null)
    const kind = /pixelfed/i.test(site?.version) ? 'Pixelfed' : 'Mastodon'
    if (site && kind !== ctx.name)
      throw new SetupError(
        `${server(ctx).host} is a ${kind} server. Add it as a ${kind} account instead.`,
      )
    const scope = ctx.scopes.join(' ')
    const app = await api(ctx, '/api/v1/apps', {
      open: true,
      what: 'sign-in',
      json: {
        client_name: BRAND.name,
        redirect_uris: redirectUri,
        scopes: scope,
        website: BRAND.site,
      },
    }).catch((e) => {
      throw e instanceof ApiError && [404, 405].includes(e.status) ? notMastodon(ctx) : e
    })
    if (!app.client_id || !app.client_secret) throw notMastodon(ctx)
    const { origin } = server(ctx)
    const u = new URL('/oauth/authorize', origin)
    u.search = new URLSearchParams({
      response_type: 'code',
      client_id: app.client_id,
      redirect_uri: redirectUri,
      scope,
      state,
    }).toString()
    const keep: App = { origin, id: app.client_id, secret: app.client_secret }
    return { url: u.toString(), keep }
  },

  async callback(ctx, params, redirectUri, keep) {
    signInRefused(params, ctx.name)
    const app = keep as App
    // The code and the secret are for the server that made them.
    if (server(ctx).origin !== app.origin)
      throw new Error('The server was changed during this sign-in. Connect again.')
    const got = await api(ctx, '/oauth/token', {
      open: true,
      what: 'sign-in',
      json: {
        grant_type: 'authorization_code',
        code: params.get('code'),
        client_id: app.id,
        client_secret: app.secret,
        redirect_uri: redirectUri,
      },
    })
    const access: string = must(got.access_token, `${ctx.name} sign-in`)
    ctx.saveToken({
      access,
      ends: got.expires_in ? Date.now() + got.expires_in * 1000 : undefined,
      scopes: got.scope?.split(' '),
    } satisfies Token)
    return this.test(ctx)
  },

  async publish(ctx, parts, progress) {
    const ids = [...progress.done]
    let link: string | undefined
    for (const [i, part] of parts.entries()) {
      if (ids[i]) continue // already live from an earlier try
      // As many as its server takes, checked when the post was saved.
      const media = pickMedia(part.media, { ...this.media, maxImages: Infinity })
      const mediaIds = await Promise.all(media.map((m) => upload(ctx, m)))
      const quoted = await quotedIn(ctx, part.text)
      progress.sending(i)
      const { id, url } = await api(ctx, '/api/v1/statuses', {
        // Unset fields are left out of the JSON.
        json: {
          status: part.text,
          spoiler_text: part.warning,
          // Mastodon takes it from the warning; Pixelfed needs it said.
          sensitive: part.warning || part.sensitive ? true : undefined,
          visibility: part.visibility,
          language: languageOf(part.text),
          media_ids: mediaIds.length ? mediaIds : undefined,
          in_reply_to_id: ids[i - 1],
          quoted_status_id: quoted,
          poll: part.poll && {
            options: part.poll.options,
            expires_in: part.poll.days * 86400,
          },
        },
        key: progress.key(i),
        what: 'post',
      }).catch((e) => {
        // The post it replies to was deleted on Mastodon: every try would fail the same way.
        if (i && e instanceof ApiError && e.status === 404)
          throw new PartGoneError(
            `The post was deleted on ${ctx.name}, so the rest has nothing to go under. Take ${ctx.name} off this post, or delete the post.`,
          )
        throw e
      })
      ids[i] = id
      if (!i) link = url
      progress.created(i, id)
    }
    // Each kind of server has links of its own shape.
    link ||= (await api(ctx, `/api/v1/statuses/${ids[0]}`, { what: 'post' }).catch(() => null))?.url
    const acct = tokenOf(ctx)?.acct
    return { id: ids[0], url: link || (acct && `${server(ctx).origin}/@${acct}/${ids[0]}`) }
  },

  /** Mastodon is asked for the words of each post made since, as they were typed. */
  async find(ctx, { text, since, done }) {
    const { id: me, scopes } = tokenOf(ctx) ?? {}
    if (!me || (scopes && !covers(scopes, 'read:statuses'))) return undefined
    const what = 'posts'
    const q = 'exclude_reblogs=true&limit=20'
    const list: any[] = await api(ctx, `/api/v1/accounts/${me}/statuses?${q}`, { what })
    for (const { id, created_at } of list) {
      if (new Date(created_at) < since || done.includes(id)) continue
      const source = await api(ctx, `/api/v1/statuses/${id}/source`, { what })
      // One with no words may be another post with no words.
      if (source.text.trim() === text.trim()) return text.trim() ? id : undefined
    }
    // More were made since than one page holds: it may be further down.
    return list.length >= 20 && new Date(list.at(-1).created_at) >= since ? undefined : null
  },

  async edit(ctx, { ids: [id], text }) {
    const what = 'edit'
    const st = await api(ctx, `/api/v1/statuses/${id}`, { what })
    // What is left out of an edit is taken off the post: its files and warning are sent back.
    await api(ctx, `/api/v1/statuses/${id}`, {
      method: 'PUT',
      json: {
        status: text,
        media_ids: st.media_attachments?.map((m: any) => m.id),
        sensitive: st.sensitive,
        spoiler_text: st.spoiler_text,
        language: st.language ?? undefined,
      },
      what,
    })
  },

  async remove(ctx, { id }) {
    await api(ctx, `/api/v1/statuses/${id}`, { method: 'DELETE', what: 'delete' }).catch((e) => {
      // Deleted on Mastodon already.
      if (!(e instanceof ApiError && e.status === 404)) throw e
    })
  },

  async repost(ctx, id) {
    const path = `/api/v1/statuses/${id}`
    // Mastodon keeps one boost, but GoToSocial adds a second. A token may not read it: go on then.
    const seen = await api(ctx, path, { what: 'boost' }).catch(() => null)
    if (!seen?.reblogged) await api(ctx, `${path}/reblog`, { method: 'POST', what: 'boost' })
  },

  pin: (ctx, id) =>
    api(ctx, `/api/v1/statuses/${id}/pin`, { method: 'POST', what: 'pin' }).catch((e) => {
      if (/maximum number/.test(errMsg(e)))
        throw new SetupError(
          `No more posts can be pinned on ${server(ctx).host}. Unpin an older one there, then pin this one there too.`,
        )
      throw e
    }),

  async fetchReplies(ctx, since) {
    const me = tokenOf(ctx)?.id
    const out: RemoteReply[] = []
    // Newest first, in pages: keep going until a page reaches back past `since`.
    let maxId: string | undefined
    for (let page = 0; page < REPLY_PAGES; page++) {
      // Quotes come from Mastodon 4.5 on; an older server passes over a type it does not know.
      const types = ['mention', 'quote'].map((t) => ['types[]', t])
      const q = new URLSearchParams([...types, ['limit', '40'], ['include_filtered', 'true']])
      if (maxId) q.set('max_id', maxId)
      const list: any[] = await api(ctx, `/api/v1/notifications?${q}`, {
        what: 'notifications',
      })
      const fresh = list.filter((n) => new Date(n.created_at) >= since)
      for (const n of fresh) {
        const st = n.status
        // Akkoma sends likes and boosts of your own posts along.
        if (!st || !['mention', 'quote'].includes(n.type) || !n.account || n.account.id === me)
          continue
        // Mastodon sets private messages from strangers aside. One about a post of yours is a
        // question to answer; the rest, and whoever else you set aside there, stay out.
        if (n.filtered && !(st.visibility === 'direct' && st.in_reply_to_account_id === me))
          continue
        // What it answers, or quotes.
        const about = st.in_reply_to_id ?? st.quote?.quoted_status?.id ?? undefined
        out.push({
          ...theirs(st, n.account, 'notifications', me),
          threadKey: `mastodon:${n.account.id}:${about ?? st.id}`,
          postRemoteId: about,
          createdAt: new Date(n.created_at),
        })
      }
      const last = list.at(-1)?.id
      if (fresh.length < list.length || list.length < 40 || last === maxId) break
      maxId = last
    }
    // Your own answers are in no notification.
    const own: any[] = await api(
      ctx,
      `/api/v1/accounts/${me}/statuses?exclude_reblogs=true&limit=40`,
      { what: 'replies' },
    ).catch((e) => (ctx.log('own replies', errMsg(e)), []))
    for (const st of own)
      if (st.in_reply_to_id && !st.reblog && new Date(st.created_at) >= since)
        out.push({
          mine: true,
          remoteId: st.id,
          postRemoteId: st.in_reply_to_id,
          text: plain(st.content ?? ''),
          createdAt: new Date(st.created_at),
          url: st.url ?? undefined,
          files: filesOf(st),
        })
    return out
  },

  // A server finds posts by a word only if it was set up to, and only of those who allow it. By a
  // hashtag every one does.
  async watch(ctx, word, since) {
    const me = tokenOf(ctx)?.id
    const path = `/api/v1/timelines/tag/${encodeURIComponent(tagOf(word))}?limit=40`
    const list: any[] = await api(ctx, path, { what: 'posts to watch' })
    return list
      .filter((st) => !st.reblog && new Date(st.created_at) >= since)
      .map((st) => ({
        ...theirs(st, st.account, 'public', me),
        threadKey: `mastodon:${st.account.id}:${st.in_reply_to_id ?? st.id}`,
      }))
  },

  replyMention(replyRef) {
    const ref = JSON.parse(replyRef)
    return [ref.acct, ...(ref.others ?? [])].map((a: string) => `@${a}`).join(' ')
  },
  replyWarning: (replyRef) => JSON.parse(replyRef).cw,
  replyPrivate: (replyRef) => JSON.parse(replyRef).visibility === 'direct',

  replyPhoto: upload,
  async reply(ctx, replyRef, text, photo) {
    const ref = JSON.parse(replyRef)
    // As private as theirs.
    const { id } = await api(ctx, '/api/v1/statuses', {
      json: {
        status: withMention(this.replyMention!(replyRef), text, server(ctx).host),
        language: languageOf(text),
        in_reply_to_id: ref.id,
        media_ids: photo && [photo],
        visibility: ref.visibility === 'public' ? undefined : ref.visibility,
        // Behind the same content warning, as Mastodon's own app answers.
        spoiler_text: ref.cw && cut(ref.cw, this.maxWarning ?? 500),
        sensitive: ref.cw ? true : undefined,
      },
      what: 'reply',
    })
    return { id }
  },

  async like(ctx, { id }, on) {
    const path = `/api/v1/statuses/${id}/${on ? 'favourite' : 'unfavourite'}`
    await api(ctx, path, { method: 'POST', what: 'like' })
  },

  async votes(ctx, id) {
    const { poll } = await api(ctx, `/api/v1/statuses/${id}`, { what: 'poll' })
    return poll ? votesOf(poll.options.map((o: any) => o.votes_count ?? 0)) : null
  },

  people: async (ctx, words) =>
    (
      await api(ctx, `/api/v1/accounts/search?${new URLSearchParams({ q: words, limit: '5' })}`, {
        what: 'people',
      })
    ).map((a: { acct: string; display_name: string }) => ({
      // Someone on this server comes as the bare name, which is another person on the next one.
      handle: a.acct.includes('@') ? a.acct : `${a.acct}@${server(ctx).host}`,
      name: a.display_name,
    })),

  async compare(ctx, handle) {
    const { host } = server(ctx)
    const acct = handle.replace(new RegExp(`@${host}$`, 'i'), '')
    const what = 'account'
    const a = await api(ctx, `/api/v1/accounts/lookup?${new URLSearchParams({ acct })}`, { what })
    const q = 'exclude_reblogs=true&exclude_replies=true&limit=40'
    const list: any[] = await api(ctx, `/api/v1/accounts/${a.id}/statuses?${q}`, { what: 'posts' })
    return {
      id: `${a.id}@${host}`,
      name: a.display_name || a.username,
      handle: a.acct.includes('@') ? a.acct : `${a.acct}@${host}`,
      url: a.url,
      followers: a.followers_count,
      back: list.length < 40 ? undefined : new Date(list.at(-1).created_at),
      posts: list
        .filter((s) => s.visibility !== 'direct' && !s.reblog)
        .map((s) => ({
          at: new Date(s.created_at),
          url: s.url,
          text: plain(s.content ?? ''),
          engagements: (s.favourites_count ?? 0) + (s.reblogs_count ?? 0) + (s.replies_count ?? 0),
        })),
    }
  },

  followers: async (ctx) =>
    (await api(ctx, '/api/v1/accounts/verify_credentials', { what: 'followers' })).followers_count,

  async posts(ctx) {
    const out: OnAccount[] = []
    let last = ''
    // At most 40 a page.
    for (let page = 0; page < 3; page++) {
      const list: any[] = await api(
        ctx,
        `/api/v1/accounts/${tokenOf(ctx)?.id}/statuses?exclude_reblogs=true&exclude_replies=true&limit=40${last && `&max_id=${last}`}`,
        { what: 'posts' },
      )
      for (const s of list) {
        // A message to some people is no post. Pixelfed lists boosts all the same.
        if (s.visibility === 'direct' || s.reblog) continue
        const [file, more] = s.media_attachments ?? []
        out.push({
          id: s.id,
          url: s.url,
          at: new Date(s.created_at),
          // Pictures of the server's own (:blobcat:) are only their names elsewhere.
          text: (s.emojis ?? [])
            .reduce(
              (text: string, e: any) =>
                text.replaceAll(` :${e.shortcode}:`, '').replaceAll(`:${e.shortcode}:`, ''),
              plain(withLinks(s.content ?? '')),
            )
            .trim(),
          names: Object.fromEntries(
            (s.mentions ?? []).map((m: any) => [
              m.username,
              m.acct.includes('@') ? m.acct : `${m.acct}@${server(ctx).host}`,
            ]),
          ),
          files: file && (file.type !== 'image' ? 'video' : more ? 'photos' : 'photo'),
          warning: s.spoiler_text || undefined,
          // It does not say why they are covered.
          sensitive: file && s.sensitive && !s.spoiler_text ? 'suggestive' : undefined,
          closed: s.visibility === 'private',
          after: s.in_reply_to_id ?? undefined,
          poll: s.poll
            ? pollOf(
                s.poll.options.map((o: any) => o.title),
                s.created_at,
                s.poll.expires_at ?? undefined,
              )
            : undefined,
        })
      }
      const next = list.at(-1)?.id
      if (!next || next === last) break
      last = next
    }
    return out
  },

  async filesOn(ctx, id) {
    const s = await api(ctx, `/api/v1/statuses/${id}`, { what: 'posts' })
    return (s.media_attachments ?? []).map((m: any) => ({
      url: m.url ?? undefined,
      alt: m.description ?? undefined,
    }))
  },

  async metrics(ctx, ids) {
    const out: Record<string, Metrics> = {}
    // One request per 20 posts (Mastodon 4.3+); older servers get one request per post.
    for (let i = 0; i < ids.length; i += 20) {
      const batch = ids.slice(i, i + 20)
      const token = tokenOf(ctx)
      if (!token?.oneByOne) {
        const q = new URLSearchParams(batch.map((id) => ['id[]', id]))
        const list = await api(ctx, `/api/v1/statuses?${q}`, { what: 'metrics' }).catch((e) => {
          // Akkoma answers 400, and Pixelfed 405.
          if (e instanceof ApiError && [400, 404, 405].includes(e.status)) return null
          throw e
        })
        if (list) {
          for (const st of list) out[st.id] = metricsOf(st)
          continue
        }
        // No batch lookup on this server: remember, so later reads go straight to one by one.
        if (token) ctx.saveToken({ ...token, oneByOne: true })
      }
      await Promise.all(
        batch.map((id) =>
          api(ctx, `/api/v1/statuses/${id}`, { what: 'metrics' }).then(
            (st) => void (out[id] = metricsOf(st)),
            (e) => {
              if (!gone(e)) throw e // a deleted post only skips that post
            },
          ),
        ),
      )
    }
    return out
  },
}
