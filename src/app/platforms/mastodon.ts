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
  PartGoneError,
  peekJson,
  pickMedia,
  type Platform,
  type PlatformCtx,
  POLLS_10_MIN,
  pollWait,
  type RemoteReply,
  REPLY_PAGES,
  SetupError,
  votesOf,
} from './types'

/**
 * What test() keeps: who the token posts as and the scopes it has (Mastodon 4.3+ says), and
 * `oneByOne` once the server turns out to have no batch lookup of posts (before 4.3).
 */
type Token = { id: string; acct: string; scopes?: string[]; oneByOne?: boolean }
const tokenOf = (ctx: PlatformCtx) => ctx.token as Token | undefined

/** The server address as https://host, from "mastodon.social" or a pasted link. */
function server(ctx: PlatformCtx): URL {
  let s = (ctx.keys.server ?? '').trim().replace(/\/+$/, '')
  if (!s) throw new SetupError('Add your Mastodon server, such as mastodon.social')
  if (!/^https?:\/\//i.test(s)) s = `https://${s}`
  const u = URL.parse(s)
  if (!u || u.protocol !== 'https:' || !u.hostname.includes('.'))
    throw new SetupError('The Mastodon server should look like mastodon.social')
  return u
}

/** Calls the Mastodon API and returns the answer's body. */
async function api(
  ctx: PlatformCtx,
  path: string,
  opts: { json?: unknown; form?: FormData; key?: string; what?: string; method?: string } = {},
): Promise<any> {
  const token = (ctx.keys.token ?? '').trim()
  if (!token) throw new SetupError('Add your Mastodon access token')
  const what = opts.what ?? 'Mastodon'
  const headers: Record<string, string> = { authorization: `Bearer ${token}` }
  if (opts.json !== undefined) headers['content-type'] = 'application/json'
  // Mastodon keeps a create's answer for an hour under this key: sending it again posts nothing new.
  if (opts.key) headers['idempotency-key'] = opts.key
  const res = await ctx.fetch(`${server(ctx).origin}${path}`, {
    method: opts.method ?? (opts.json !== undefined || opts.form ? 'POST' : 'GET'),
    headers,
    body: opts.form ?? (opts.json === undefined ? undefined : JSON.stringify(opts.json)),
  })
  if (res.status === 401)
    throw new AuthExpiredError('Mastodon rejected the access token. Paste a new one.')
  if (res.status === 403 && String((await peekJson(res))?.error).includes('scope'))
    throw new ApiError(
      `${what} failed: the access token is missing a scope. Tick the scopes in the guide, then paste the new token.`,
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
  let media = await api(ctx, '/api/v2/media', { form: fd, what: 'Mastodon upload' })
  const id: string = must(media.id, 'Mastodon upload')
  // No url yet means still processing.
  for (let n = 0; !media.url; n++) {
    if (n >= POLLS_10_MIN)
      throw new Error(`Mastodon is still processing ${m.name}. Try again later.`)
    await pollWait(ctx, n)
    media = await api(ctx, `/api/v1/media/${id}`, { what: 'Mastodon upload' })
  }
  return id
}

/** Post text from Mastodon's HTML: paragraphs and line breaks kept, tags dropped. */
function plain(html: string): string {
  // A tag ends somewhere in here: a "<" after the last end is text (and slow to look past each time).
  const end = html.lastIndexOf('>') + 1
  const text = html
    .slice(0, end)
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/p>\s*<p[^>]*>/gi, '\n\n')
    .replace(/<[^>]+>/g, '')
  return decode(text + html.slice(end)).trim()
}

const metricsOf = (s: any): Metrics => ({
  impressions: 0,
  likes: s.favourites_count ?? 0,
  reposts: (s.reblogs_count ?? 0) + (s.quotes_count ?? 0),
  replies: s.replies_count ?? 0,
  clicks: 0,
})

const gone = (e: unknown) => e instanceof ApiError && e.status === 404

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

export const mastodon: Platform = {
  id: 'mastodon',
  name: 'Mastodon',
  short: 'M',
  // The default; test() reads the server's own. Links count as 23, and @name@server as @name.
  limit: 500,
  about: 'Post to your Mastodon account on any server.',
  hint: 'No review needed. Create an application in your Mastodon settings and copy its access token.',
  fields: [
    { key: 'server', label: 'Server', placeholder: 'mastodon.social', secret: false },
    { key: 'token', label: 'Access token', secret: true },
  ],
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
      id: 'read:accounts',
      label: 'read:accounts',
      why: 'Check the token, show which account it posts as, and find people to mention.',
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
    {
      id: 'broad',
      label: 'read, write, follow, push and admin',
      why: 'They allow far more than Wingpost needs. Leave them unticked.',
      need: 'no',
    },
  ],
  guide: ({ scopes }) => [
    {
      title: 'Create an application',
      text: 'On your Mastodon server, open Preferences, then Development, then New application. Any name works:',
      copy: { label: 'Application name', value: 'Wingpost' },
    },
    {
      title: 'Choose the scopes',
      text: `Untick any scope that is ticked, then tick only these: ${scopes.join(', ')}. Optional ones follow the switches in Wingpost. Leave the redirect URI as it is, then submit.`,
      perms: true,
    },
    {
      title: 'Copy the access token',
      text: 'Open the new application and copy Your access token. Paste it with your server under Paste your keys.',
    },
  ],
  granted(ctx) {
    const scopes = tokenOf(ctx)?.scopes
    return scopes && this.permissions.map((p) => p.id).filter((id) => covers(scopes, id))
  },
  oauth: false,
  threads: 'replies',
  poll: { options: 4, option: 50 },
  covers: true,
  firstComment: true,
  warning: 'own',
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
    const [me, app, site] = await Promise.all([
      api(ctx, '/api/v1/accounts/verify_credentials', { what: 'Mastodon sign-in' }).catch((e) => {
        throw e instanceof ApiError && e.status === 404
          ? new SetupError(`${server(ctx).host} is not a Mastodon server. Check its address.`)
          : e
      }),
      // Mastodon 4.3+ says which scopes the token has; older servers do not.
      api(ctx, '/api/v1/apps/verify_credentials').catch(() => null),
      // Some servers allow longer posts, or more or larger files. Only an older server has no such page: one
      // briefly down keeps the limits saved before.
      api(ctx, '/api/v2/instance').catch((e) => {
        keepLimits = !(e instanceof ApiError && e.status === 404)
        return null
      }),
    ])
    const n = (x: unknown) => (Number.isInteger(x) && (x as number) > 0 ? (x as number) : undefined)
    const files = site?.configuration?.media_attachments
    const scopes = Array.isArray(app?.scopes) ? (app.scopes as string[]) : undefined
    must(me.id, 'Mastodon sign-in')
    ctx.saveToken({ id: me.id, acct: me.acct, scopes } satisfies Token)
    // Your own account's acct is the bare name: add the server.
    return {
      // An id is only unique on its own server.
      id: `${me.id}@${server(ctx).host}`,
      name: me.display_name || me.username,
      handle: `@${me.acct}@${server(ctx).host}`,
      picture: me.avatar_static,
      limit: n(site?.configuration?.statuses?.max_characters),
      keepLimits,
      media: {
        maxImages: n(site?.configuration?.statuses?.max_media_attachments),
        maxImageBytes: n(files?.image_size_limit),
        maxVideoBytes: n(files?.video_size_limit),
        maxPixels: n(files?.image_matrix_limit),
        maxVideoPixels: n(files?.video_matrix_limit),
      },
    }
  },

  async publish(ctx, parts, progress) {
    const ids = [...progress.done]
    for (const [i, part] of parts.entries()) {
      if (ids[i]) continue // already live from an earlier try
      // As many as its server takes, checked when the post was saved.
      const media = pickMedia(part.media, { maxImages: Infinity })
      const mediaIds = await Promise.all(media.map((m) => upload(ctx, m)))
      const quoted = await quotedIn(ctx, part.text)
      progress.sending(i)
      const { id } = await api(ctx, '/api/v1/statuses', {
        // Unset fields are left out of the JSON.
        json: {
          status: part.text,
          spoiler_text: part.warning,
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
        what: 'Mastodon post',
      }).catch((e) => {
        // The post it replies to was deleted on Mastodon: every try would fail the same way.
        if (i && e instanceof ApiError && e.status === 404)
          throw new PartGoneError(
            'The post was deleted on Mastodon, so the rest has nothing to go under. Take Mastodon off this post, or delete the post.',
          )
        throw e
      })
      ids[i] = id
      progress.created(i, id)
    }
    const acct = tokenOf(ctx)?.acct
    return { id: ids[0], url: acct && `${server(ctx).origin}/@${acct}/${ids[0]}` }
  },

  /** Mastodon is asked for the words of each post made since, as they were typed. */
  async find(ctx, { text, since, done }) {
    const { id: me, scopes } = tokenOf(ctx) ?? {}
    if (!me || (scopes && !covers(scopes, 'read:statuses'))) return undefined
    const what = 'Mastodon posts'
    const q = 'exclude_reblogs=true&limit=20'
    const list: any[] = await api(ctx, `/api/v1/accounts/${me}/statuses?${q}`, { what })
    for (const { id, created_at } of list) {
      if (new Date(created_at) < since || done.includes(id)) continue
      const source = await api(ctx, `/api/v1/statuses/${id}/source`, { what })
      if (source.text.trim() === text.trim()) return id
    }
    // More were made since than one page holds: it may be further down.
    return list.length >= 20 && new Date(list.at(-1).created_at) >= since ? undefined : null
  },

  async edit(ctx, { ids: [id], text }) {
    const what = 'Mastodon edit'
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
    await api(ctx, `/api/v1/statuses/${id}`, { method: 'DELETE', what: 'Mastodon delete' }).catch(
      (e) => {
        // Deleted on Mastodon already.
        if (!(e instanceof ApiError && e.status === 404)) throw e
      },
    )
  },

  async repost(ctx, id) {
    const path = `/api/v1/statuses/${id}`
    // Mastodon keeps one boost, but GoToSocial adds a second. A token may not read it: go on then.
    const seen = await api(ctx, path, { what: 'Mastodon boost' }).catch(() => null)
    if (!seen?.reblogged)
      await api(ctx, `${path}/reblog`, { method: 'POST', what: 'Mastodon boost' })
  },

  async fetchReplies(ctx, since) {
    const me = tokenOf(ctx)?.id
    const out: RemoteReply[] = []
    // Newest first, in pages: keep going until a page reaches back past `since`.
    let maxId: string | undefined
    for (let page = 0; page < REPLY_PAGES; page++) {
      const q = new URLSearchParams({ 'types[]': 'mention', 'limit': '40' })
      if (maxId) q.set('max_id', maxId)
      const list: any[] = await api(ctx, `/api/v1/notifications?${q}`, {
        what: 'Mastodon notifications',
      })
      const fresh = list.filter((n) => new Date(n.created_at) >= since)
      for (const n of fresh) {
        const st = n.status
        if (!st || !n.account || n.account.id === me) continue
        out.push({
          remoteId: st.id,
          threadKey: `mastodon:${n.account.id}:${st.in_reply_to_id ?? st.id}`,
          postRemoteId: st.in_reply_to_id ?? undefined,
          authorName: n.account.display_name || n.account.username,
          authorHandle: '@' + n.account.acct,
          // A content warning is shown first, as Mastodon shows it over the post.
          text: (st.spoiler_text ? `CW: ${st.spoiler_text}\n\n` : '') + plain(st.content ?? ''),
          createdAt: new Date(n.created_at),
          replyRef: JSON.stringify({
            id: st.id,
            acct: n.account.acct,
            // Everyone else it names (a group message): an answer reaches them all, as in Mastodon.
            others: (st.mentions ?? [])
              .filter((m: any) => m.id !== me && m.id !== n.account.id)
              .map((m: any) => m.acct),
            visibility: st.visibility,
            cw: st.spoiler_text || undefined,
          }),
        })
      }
      const last = list.at(-1)?.id
      if (fresh.length < list.length || list.length < 40 || last === maxId) break
      maxId = last
    }
    return out
  },

  replyMention(replyRef) {
    const ref = JSON.parse(replyRef)
    return [ref.acct, ...(ref.others ?? [])].map((a: string) => `@${a}`).join(' ')
  },
  replyWarning: (replyRef) => JSON.parse(replyRef).cw,

  async reply(ctx, replyRef, text) {
    const ref = JSON.parse(replyRef)
    // As private as theirs.
    const { id } = await api(ctx, '/api/v1/statuses', {
      json: {
        status: withMention(this.replyMention!(replyRef), text, server(ctx).host),
        language: languageOf(text),
        in_reply_to_id: ref.id,
        visibility: ref.visibility === 'public' ? undefined : ref.visibility,
        // Behind the same content warning, as Mastodon's own app answers.
        spoiler_text: ref.cw,
      },
      what: 'Mastodon reply',
    })
    return { id }
  },

  async like(ctx, { id }, on) {
    const path = `/api/v1/statuses/${id}/${on ? 'favourite' : 'unfavourite'}`
    await api(ctx, path, { method: 'POST', what: 'Mastodon like' })
  },

  async votes(ctx, id) {
    const { poll } = await api(ctx, `/api/v1/statuses/${id}`, { what: 'Mastodon poll' })
    return poll ? votesOf(poll.options.map((o: any) => o.votes_count ?? 0)) : null
  },

  people: async (ctx, words) =>
    (
      await api(ctx, `/api/v1/accounts/search?${new URLSearchParams({ q: words, limit: '5' })}`, {
        what: 'Mastodon people',
      })
    ).map((a: { acct: string; display_name: string }) => ({
      // Someone on this server comes as the bare name, which is another person on the next one.
      handle: a.acct.includes('@') ? a.acct : `${a.acct}@${server(ctx).host}`,
      name: a.display_name,
    })),

  followers: async (ctx) =>
    (await api(ctx, '/api/v1/accounts/verify_credentials', { what: 'Mastodon followers' }))
      .followers_count,

  async metrics(ctx, ids) {
    const out: Record<string, Metrics> = {}
    // One request per 20 posts (Mastodon 4.3+); older servers get one request per post.
    for (let i = 0; i < ids.length; i += 20) {
      const batch = ids.slice(i, i + 20)
      const token = tokenOf(ctx)
      if (!token?.oneByOne) {
        const q = new URLSearchParams(batch.map((id) => ['id[]', id]))
        const list = await api(ctx, `/api/v1/statuses?${q}`, { what: 'Mastodon metrics' }).catch(
          (e) => {
            if (gone(e)) return null
            throw e
          },
        )
        if (list) {
          for (const st of list) out[st.id] = metricsOf(st)
          continue
        }
        // No batch lookup on this server: remember, so later reads go straight to one by one.
        if (token) ctx.saveToken({ ...token, oneByOne: true })
      }
      await Promise.all(
        batch.map((id) =>
          api(ctx, `/api/v1/statuses/${id}`, { what: 'Mastodon metrics' }).then(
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
