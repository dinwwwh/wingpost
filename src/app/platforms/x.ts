import { errMsg } from '../../core/errors'
import { countX } from './count'
import { oauth1Header, type OAuth1Keys } from './oauth1'
import {
  ApiError,
  AuthExpiredError,
  jsonOrThrow,
  type MediaFile,
  type Metrics,
  peekJson,
  type Platform,
  type PlatformCtx,
  type RemoteReply,
  withComment,
} from './types'

const API = 'https://api.x.com/2'

const keysOf = (ctx: PlatformCtx): OAuth1Keys => {
  const k = ctx.keys
  if (!k.apiKey || !k.apiSecret || !k.accessToken || !k.accessSecret)
    throw new AuthExpiredError('Add all four X keys')
  return {
    consumerKey: k.apiKey.trim(),
    consumerSecret: k.apiSecret.trim(),
    token: k.accessToken.trim(),
    tokenSecret: k.accessSecret.trim(),
  }
}

/** When X says a limit resets (epoch seconds): per 15-minute window, and per day. */
function resetWait(res: Response) {
  let wait = 0
  if (res.status === 429)
    for (const h of ['x-user-limit-24hour', 'x-app-limit-24hour', 'x-rate-limit']) {
      const reset = Number(res.headers.get(`${h}-reset`))
      if (res.headers.get(`${h}-remaining`) === '0' && reset > 0)
        wait = Math.max(wait, reset * 1000 - Date.now())
    }
  return wait
}

async function call(
  ctx: PlatformCtx,
  what: string,
  method: string,
  url: string,
  body?: unknown,
): Promise<any> {
  const headers: Record<string, string> = { authorization: oauth1Header(method, url, keysOf(ctx)) }
  if (body !== undefined) headers['content-type'] = 'application/json'
  const res = await ctx.fetch(url, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  if (res.status === 401)
    throw new AuthExpiredError('X rejected the keys. Check them or regenerate the access token.')
  if (res.status === 403 && method !== 'GET') {
    const body = await peekJson(res)
    if (String(body?.type ?? '').includes('oauth1-permissions')) {
      throw new ApiError(
        'X refused: the access token is read-only. Set App permissions to Read and write, then regenerate the access token and secret and paste them here.',
        403,
      )
    }
  }
  if (res.status === 402)
    throw new ApiError(
      `${what} failed: your X API credits are used up. Add credits in the X developer portal.`,
      402,
    )
  return jsonOrThrow(res, what, resetWait(res))
}

// Media goes up through the v2 chunked endpoints (v1.1 upload is deprecated): initialize,
// append each piece, finalize, then wait while X processes it.
async function send(ctx: PlatformCtx, url: string, body: FormData, what: string): Promise<any> {
  const res = await ctx.fetch(url, {
    method: 'POST',
    headers: { authorization: oauth1Header('POST', url, keysOf(ctx)) },
    body,
  })
  if (res.status === 401) throw new AuthExpiredError('X rejected the keys')
  return jsonOrThrow(res, what, resetWait(res))
}

const categoryOf = (m: MediaFile) =>
  m.kind === 'video' ? 'tweet_video' : m.mime === 'image/gif' ? 'tweet_gif' : 'tweet_image'

async function uploadMedia(ctx: PlatformCtx, m: MediaFile): Promise<string> {
  const init = await call(ctx, 'X media upload', 'POST', `${API}/media/upload/initialize`, {
    media_type: m.mime,
    total_bytes: m.size,
    media_category: categoryOf(m),
  })
  const id: string = init.data.id
  const CHUNK = 4 * 1024 * 1024
  for (let i = 0, seg = 0; i < m.size; i += CHUNK, seg++) {
    const fd = new FormData()
    fd.append('segment_index', String(seg))
    fd.append('media', m.file.slice(i, i + CHUNK), m.name)
    await send(ctx, `${API}/media/upload/${id}/append`, fd, 'X media upload')
  }
  let info = (await call(ctx, 'X media upload', 'POST', `${API}/media/upload/${id}/finalize`)).data
    ?.processing_info
  for (let n = 0; info && info.state !== 'succeeded' && n < 60; n++) {
    if (info.state === 'failed')
      throw new Error(`X could not process ${m.name}: ${info.error?.message ?? 'unknown error'}`)
    await Bun.sleep((info.check_after_secs ?? 2) * 1000)
    info = (
      await call(ctx, 'X media status', 'GET', `${API}/media/upload?command=STATUS&media_id=${id}`)
    ).data?.processing_info
  }
  if (m.alt)
    await call(ctx, 'X alt text', 'POST', `${API}/media/metadata`, {
      id,
      metadata: { alt_text: { text: m.alt.slice(0, 1000) } },
    }).catch((e) => ctx.log('X alt text', errMsg(e)))
  return id
}

/** X counts every URL as 23 characters. */
export const x: Platform = {
  id: 'x',
  name: 'X',
  short: 'X',
  limit: 280,
  count: countX,
  inboxEvery: 30,
  inboxNote:
    'Each check spends X API credits, so checks slow down (to every 4 hours at most) while no replies come in, and go back to this setting when one does or you post on X.',
  inboxBackoff: true,
  docs: 'https://developer.x.com/en/portal/dashboard',
  about: 'Post text, images and threads to your X account.',
  hint: 'Create an app in the X developer portal. In User authentication settings, set App permissions to Read and write, then generate the access token and secret (in that order).',
  fields: [
    { key: 'apiKey', label: 'API key', secret: true },
    { key: 'apiSecret', label: 'API key secret', secret: true },
    { key: 'accessToken', label: 'Access token', secret: true },
    { key: 'accessSecret', label: 'Access token secret', secret: true },
  ],
  permissions: [
    {
      id: 'read-write',
      label: 'App permissions: Read and write',
      why: 'Publish posts and threads. Regenerate the access token after changing this, or it stays read-only.',
      need: 'required',
    },
    {
      id: 'dm',
      label: 'Direct messages',
      why: 'Wingpost never reads or sends DMs. Leave it off.',
      need: 'no',
    },
  ],
  guide: ({ baseUrl }) => [
    {
      title: 'Create an app',
      text: 'Sign in at console.x.com with the X account you post from. The X API is pay-per-use, so buy a few credits under Credits: posts, reply checks and analytics spend them (you can turn reply checks off in Wingpost). Then open Apps and create one. Any name works:',
      copy: { label: 'App name', value: 'Wingpost' },
      link: { href: 'https://console.x.com', label: 'Open console.x.com' },
    },
    {
      title: 'Set up user authentication',
      text: 'In the app, open User authentication settings, then Set up. Choose Web App, Automated App or Bot, and set App permissions to Read and write. X asks for a Callback URI and a Website URL: Wingpost does not use them, so paste this address in both (https://example.com works if it is not public yet).',
      copy: { label: 'Callback URI and Website URL', value: baseUrl },
      perms: true,
    },
    {
      title: 'Make the keys',
      text: 'Open Keys and tokens. Generate the API key and secret, then the access token and secret. Do this after step 2, or the tokens stay read-only. X shows each one once. Then paste all four under Paste your keys.',
    },
  ],
  oauth: false,
  threads: true,
  firstComment: true,
  media: { maxImages: 4, video: true, maxImageBytes: 5_000_000 },

  async test(ctx) {
    const r = await call(ctx, 'X account check', 'GET', `${API}/users/me`)
    ctx.saveToken({ userId: r.data.id, username: r.data.username })
    return { id: r.data.id, name: r.data.name, handle: '@' + r.data.username }
  },

  async publish(ctx, parts, firstComment, progress) {
    const ids = [...progress.done]
    for (const [i, part] of withComment(parts, firstComment).entries()) {
      if (ids[i]) continue // already live from an earlier try
      const body: any = { text: part.text }
      if (part.media.length) {
        const videos = part.media.filter((m) => m.kind === 'video')
        const chosen = videos.length ? videos.slice(0, 1) : part.media.slice(0, 4)
        body.media = { media_ids: await Promise.all(chosen.map((m) => uploadMedia(ctx, m))) }
      }
      if (i > 0) body.reply = { in_reply_to_tweet_id: ids[i - 1] }
      progress.sending(i)
      const r = await call(ctx, 'X post', 'POST', `${API}/tweets`, body)
      ids[i] = r.data.id
      progress.created(i, r.data.id)
    }
    const user = ctx.token?.username ?? 'i'
    return { id: ids[0], url: `https://x.com/${user}/status/${ids[0]}`, parts: ids }
  },

  async fetchReplies(ctx, since) {
    const uid = ctx.token?.userId ?? (await this.test(ctx)).id
    const base = `${API}/users/${uid}/mentions?max_results=100&tweet.fields=created_at,conversation_id,in_reply_to_user_id,referenced_tweets&expansions=author_id&user.fields=name,username&start_time=${new Date(Math.max(since.getTime(), Date.now() - 6 * 86400_000)).toISOString()}`
    const out: RemoteReply[] = []
    // Newest first, in pages: follow them so a busy day is not cut off at the first page.
    let token: string | undefined
    for (let page = 0; page < 10; page++) {
      const url = token ? `${base}&pagination_token=${encodeURIComponent(token)}` : base
      const r = await call(ctx, 'X mentions', 'GET', url)
      const users = new Map<string, any>((r.includes?.users ?? []).map((u: any) => [u.id, u]))
      for (const t of r.data ?? []) {
        const u = users.get(t.author_id) ?? {}
        out.push({
          remoteId: t.id,
          threadKey: `x:${t.author_id}:${t.conversation_id}`,
          postRemoteId: t.conversation_id,
          authorName: u.name ?? 'Someone',
          authorHandle: u.username ? '@' + u.username : undefined,
          text: t.text,
          createdAt: new Date(t.created_at),
          replyRef: t.id,
        })
      }
      token = r.meta?.next_token
      if (!token) break
    }
    return out
  },

  async reply(ctx, replyRef, text) {
    const r = await call(ctx, 'X reply', 'POST', `${API}/tweets`, {
      text,
      reply: { in_reply_to_tweet_id: replyRef },
    })
    return { id: r.data.id }
  },

  async metrics(ctx, ids) {
    const out: Record<string, Metrics> = {}
    for (let i = 0; i < ids.length; i += 100) {
      const url = `${API}/tweets?ids=${ids.slice(i, i + 100).join(',')}&tweet.fields=public_metrics`
      const r = await call(ctx, 'X metrics', 'GET', url)
      for (const t of r.data ?? []) {
        const m = t.public_metrics ?? {}
        out[t.id] = {
          impressions: m.impression_count ?? 0,
          likes: m.like_count ?? 0,
          reposts: (m.retweet_count ?? 0) + (m.quote_count ?? 0),
          replies: m.reply_count ?? 0,
          clicks: 0,
        }
      }
    }
    return out
  },
}
