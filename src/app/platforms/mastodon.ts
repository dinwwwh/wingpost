import { countMastodon } from './count'
import {
  ApiError,
  AuthExpiredError,
  jsonOrThrow,
  type MediaFile,
  type Metrics,
  type Platform,
  type PlatformCtx,
  type RemoteReply,
} from './types'

/** What test() keeps: who the token posts as, and the scopes it has (Mastodon 4.3+ says). */
type Token = { id: string; acct: string; scopes?: string[] }

/** The server address as https://host, from "mastodon.social" or a pasted link. */
function server(ctx: PlatformCtx): string {
  let s = (ctx.keys.server ?? '').trim().replace(/\/+$/, '')
  if (!s) throw new AuthExpiredError('Add your Mastodon server, such as mastodon.social')
  if (!/^https?:\/\//i.test(s)) s = `https://${s}`
  const u = URL.parse(s)
  if (!u || u.protocol !== 'https:' || !u.hostname.includes('.'))
    throw new AuthExpiredError('The Mastodon server should look like mastodon.social')
  return u.origin
}

async function api(
  ctx: PlatformCtx,
  path: string,
  opts: { method?: string; json?: unknown; form?: FormData; key?: string; what?: string } = {},
): Promise<{ status: number; body: any }> {
  const token = (ctx.keys.token ?? '').trim()
  if (!token) throw new AuthExpiredError('Add your Mastodon access token')
  const what = opts.what ?? 'Mastodon'
  const headers: Record<string, string> = { authorization: `Bearer ${token}` }
  if (opts.json !== undefined) headers['content-type'] = 'application/json'
  // Mastodon keeps a create's answer for an hour under this key: sending it again posts nothing new.
  if (opts.key) headers['idempotency-key'] = opts.key
  const res = await ctx.fetch(`${server(ctx)}${path}`, {
    method: opts.method ?? (opts.json !== undefined || opts.form ? 'POST' : 'GET'),
    headers,
    body: opts.form ?? (opts.json === undefined ? undefined : JSON.stringify(opts.json)),
  })
  if (res.status === 401)
    throw new AuthExpiredError('Mastodon rejected the access token. Paste a new one.')
  if (res.status === 403) {
    const msg = String(
      (
        await res
          .clone()
          .json()
          .catch(() => ({}))
      )?.error ?? '',
    )
    if (msg.includes('scope'))
      throw new ApiError(
        `${what} failed: the access token is missing a scope. Tick the scopes in the guide, then paste the new token.`,
        403,
      )
  }
  if (res.status === 429) {
    const e: ApiError = await jsonOrThrow(res, what).catch((x) => x)
    const reset = Date.parse(res.headers.get('x-ratelimit-reset') ?? '')
    if (reset > Date.now()) e.retryAfterMs = Math.max(e.retryAfterMs ?? 0, reset - Date.now())
    throw e
  }
  return { status: res.status, body: await jsonOrThrow(res, what) }
}

/** Uploads a file with its alt text and waits until Mastodon has processed it (video takes a while). */
async function upload(ctx: PlatformCtx, m: MediaFile): Promise<string> {
  const fd = new FormData()
  fd.set('file', m.file, m.name)
  if (m.alt) fd.set('description', m.alt.slice(0, 1500))
  const r = await api(ctx, '/api/v2/media', { form: fd, what: 'Mastodon upload' })
  const id: string = r.body.id
  // 202 means still processing; GET answers 206 until it is done.
  for (let n = 0, status = r.status; status !== 200; n++) {
    if (n >= 90) throw new Error(`Mastodon is still processing ${m.name}. Try again later.`)
    await Bun.sleep(1000)
    status = (await api(ctx, `/api/v1/media/${id}`, { what: 'Mastodon upload' })).status
  }
  return id
}

/** Post text from Mastodon's HTML: paragraphs and line breaks kept, tags dropped. */
function plain(html: string): string {
  return html
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/p>\s*<p[^>]*>/gi, '\n\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&(amp|lt|gt|quot|#39|apos|nbsp);/g, (_, e: string) =>
      e === 'nbsp'
        ? ' '
        : { 'amp': '&', 'lt': '<', 'gt': '>', 'quot': '"', '#39': "'", 'apos': "'" }[e]!,
    )
    .trim()
}

const metricsOf = (s: any): Metrics => ({
  impressions: 0,
  likes: s.favourites_count ?? 0,
  reposts: (s.reblogs_count ?? 0) + (s.quotes_count ?? 0),
  replies: s.replies_count ?? 0,
  clicks: 0,
})

/** Broad scopes cover every scope under them ("read" covers "read:statuses"). */
const covers = (granted: string[], scope: string) =>
  granted.includes(scope) || granted.includes(scope.split(':')[0])

export const mastodon: Platform = {
  id: 'mastodon',
  name: 'Mastodon',
  short: 'M',
  // The default on most servers. Links count as 23, and @name@server as @name.
  limit: 500,
  count: countMastodon,
  docs: 'https://docs.joinmastodon.org/client/token/',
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
      id: 'read:accounts',
      label: 'read:accounts',
      why: 'Check the token and show which account it posts as.',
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
      why: 'Read likes, boosts and replies for analytics.',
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
    const scopes = (ctx.token as Token | undefined)?.scopes
    return scopes && this.permissions.map((p) => p.id).filter((id) => covers(scopes, id))
  },
  oauth: false,
  threads: true,
  firstComment: true,
  media: { maxImages: 4, video: true, maxImageBytes: 10_000_000 },
  impressions: false,

  async test(ctx) {
    const me = (await api(ctx, '/api/v1/accounts/verify_credentials', { what: 'Mastodon sign-in' }))
      .body
    // Mastodon 4.3+ says which scopes the token has; older servers do not.
    const app = await api(ctx, '/api/v1/apps/verify_credentials').catch(() => null)
    const scopes = Array.isArray(app?.body?.scopes) ? (app.body.scopes as string[]) : undefined
    ctx.saveToken({ id: me.id, acct: me.acct, scopes } satisfies Token)
    const host = new URL(server(ctx)).host
    return {
      id: me.id,
      name: me.display_name || me.username,
      handle: `@${me.acct.includes('@') ? me.acct : `${me.acct}@${host}`}`,
    }
  },

  async publish(ctx, parts, firstComment, progress) {
    const ids = [...progress.done]
    let url: string | undefined
    const all = [...parts, ...(firstComment ? [{ text: firstComment, media: [] }] : [])]
    for (const [i, part] of all.entries()) {
      if (ids[i]) continue // already live from an earlier try
      const videos = part.media.filter((m) => m.kind === 'video')
      const chosen = videos.length ? videos.slice(0, 1) : part.media.slice(0, 4)
      const mediaIds: string[] = []
      for (const m of chosen) mediaIds.push(await upload(ctx, m))
      progress.sending(i)
      const r = await api(ctx, '/api/v1/statuses', {
        json: {
          status: part.text,
          ...(mediaIds.length ? { media_ids: mediaIds } : {}),
          ...(i > 0 ? { in_reply_to_id: ids[i - 1] } : {}),
        },
        key: progress.key(i),
        what: 'Mastodon post',
      })
      ids[i] = r.body.id
      if (i === 0) url = r.body.url
      progress.created(i, r.body.id)
    }
    if (!url) {
      const acct = (ctx.token as Token | undefined)?.acct
      url = acct ? `${server(ctx)}/@${acct}/${ids[0]}` : undefined
    }
    return { id: ids[0], url, parts: ids }
  },

  async fetchReplies(ctx, since) {
    const me = (ctx.token as Token | undefined)?.id
    const out: RemoteReply[] = []
    // Newest first, in pages: keep going until a page reaches back past `since`.
    let maxId: string | undefined
    for (let page = 0; page < 10; page++) {
      const q = new URLSearchParams({ 'types[]': 'mention', 'limit': '40' })
      if (maxId) q.set('max_id', maxId)
      const list: any[] = (
        await api(ctx, `/api/v1/notifications?${q}`, { what: 'Mastodon notifications' })
      ).body
      let older = false
      for (const n of list) {
        const at = new Date(n.created_at)
        if (at < since) {
          older = true
          continue
        }
        const st = n.status
        if (n.type !== 'mention' || !st || n.account?.id === me) continue
        out.push({
          remoteId: st.id,
          threadKey: `mastodon:${n.account.id}:${st.in_reply_to_id ?? st.id}`,
          postRemoteId: st.in_reply_to_id ?? undefined,
          authorName: n.account.display_name || n.account.username,
          authorHandle: '@' + n.account.acct,
          text: plain(st.content ?? ''),
          createdAt: at,
          replyRef: JSON.stringify({ id: st.id, acct: n.account.acct, visibility: st.visibility }),
        })
      }
      maxId = list.at(-1)?.id
      if (older || list.length < 40) break
    }
    return out
  },

  async reply(ctx, replyRef, text) {
    const ref = JSON.parse(replyRef)
    // Mastodon only tells people about a reply that mentions them, and keeps it as private as theirs.
    const mention = `@${ref.acct}`
    const status = text.includes(mention) ? text : `${mention} ${text}`
    const r = await api(ctx, '/api/v1/statuses', {
      json: {
        status,
        in_reply_to_id: ref.id,
        ...(ref.visibility && ref.visibility !== 'public' ? { visibility: ref.visibility } : {}),
      },
      what: 'Mastodon reply',
    })
    return { id: r.body.id }
  },

  async metrics(ctx, ids) {
    const out: Record<string, Metrics> = {}
    // One request per 20 posts (Mastodon 4.3+); older servers get one request per post.
    for (let i = 0; i < ids.length; i += 20) {
      const batch = ids.slice(i, i + 20)
      const q = new URLSearchParams(batch.map((id) => ['id[]', id]))
      try {
        for (const st of (await api(ctx, `/api/v1/statuses?${q}`, { what: 'Mastodon metrics' }))
          .body)
          out[st.id] = metricsOf(st)
      } catch (e) {
        if (!(e instanceof ApiError && e.status === 404)) throw e
        for (const id of batch) {
          try {
            out[id] = metricsOf((await api(ctx, `/api/v1/statuses/${id}`)).body)
          } catch (e) {
            // A deleted post only skips that post.
            if (!(e instanceof ApiError && e.status === 404)) throw e
          }
        }
      }
    }
    return out
  },
}
