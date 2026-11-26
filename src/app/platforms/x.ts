import { countX } from './count'
import { oauth1Header, type OAuth1Keys } from './oauth1'
import {
  AuthExpiredError,
  jsonOrThrow,
  type MediaFile,
  type Metrics,
  type Platform,
  type PlatformCtx,
  type RemoteReply,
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

async function call(
  ctx: PlatformCtx,
  method: string,
  url: string,
  body?: unknown,
  what = 'X request',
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
    const body = await res
      .clone()
      .json()
      .catch(() => ({}))
    if (String(body?.type ?? '').includes('oauth1-permissions')) {
      throw new Error(
        'X refused: the access token is read-only. Set App permissions to Read and write, then regenerate the access token and secret and paste them here.',
      )
    }
  }
  if (res.status === 402) {
    const e: any = new Error(
      `${what} failed: your X API credits are used up. Add credits in the X developer portal.`,
    )
    e.status = 402
    throw e
  }
  return jsonOrThrow(res, what)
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
  return jsonOrThrow(res, what)
}

const categoryOf = (m: MediaFile) =>
  m.kind === 'video' ? 'tweet_video' : m.mime === 'image/gif' ? 'tweet_gif' : 'tweet_image'

async function uploadMedia(ctx: PlatformCtx, m: MediaFile): Promise<string> {
  const init = await call(
    ctx,
    'POST',
    `${API}/media/upload/initialize`,
    { media_type: m.mime, total_bytes: m.size, media_category: categoryOf(m) },
    'X media upload',
  )
  const id: string = init.data.id
  const CHUNK = 4 * 1024 * 1024
  for (let i = 0, seg = 0; i < m.size; i += CHUNK, seg++) {
    const fd = new FormData()
    fd.append('segment_index', String(seg))
    fd.append('media', m.file.slice(i, i + CHUNK), m.name)
    await send(ctx, `${API}/media/upload/${id}/append`, fd, 'X media upload')
  }
  let info = (
    await call(ctx, 'POST', `${API}/media/upload/${id}/finalize`, undefined, 'X media upload')
  ).data?.processing_info
  for (let n = 0; info && info.state !== 'succeeded' && n < 60; n++) {
    if (info.state === 'failed')
      throw new Error(`X could not process ${m.name}: ${info.error?.message ?? 'unknown error'}`)
    await Bun.sleep((info.check_after_secs ?? 2) * 1000)
    info = (
      await call(
        ctx,
        'GET',
        `${API}/media/upload?command=STATUS&media_id=${id}`,
        undefined,
        'X media status',
      )
    ).data?.processing_info
  }
  if (m.alt)
    await call(
      ctx,
      'POST',
      `${API}/media/metadata`,
      { id, metadata: { alt_text: { text: m.alt.slice(0, 1000) } } },
      'X alt text',
    ).catch((e) => ctx.log('X alt text', e instanceof Error ? e.message : e))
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
  inboxNote: 'Each check spends X API credits.',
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
      title: 'Open the X developer console',
      text: 'Sign in with the X account you want to post as and accept the developer agreement.',
      link: { href: 'https://console.x.com', label: 'Open console.x.com' },
    },
    {
      title: 'Add a few credits',
      text: 'The X API is pay-per-use: each post spends credits. Buy a small amount under Credits. Reply checks and analytics spend credits too; you can turn reply checks off in Wingpost.',
    },
    {
      title: 'Create an app',
      text: 'Open Apps and create one, or use the app X already made for you. Any name works.',
    },
    {
      title: 'Set it to Read and write',
      text: 'Under User authentication settings choose Set up. Set App permissions to Read and write. X also asks for a callback and website URL: Wingpost does not use them, so paste your Wingpost address in both (if it is not on a public https address yet, https://example.com works), then save.',
      copy: { label: 'Wingpost address', value: baseUrl },
      perms: true,
    },
    {
      title: 'Copy the four keys',
      text: 'Open Keys and tokens. Generate the API Key and Secret, then the Access Token and Secret. Generate the access token after the step above, or it will be read-only. X shows each value once.',
    },
    {
      title: 'Paste and test',
      text: 'Paste the four values on this page and press Save and test.',
    },
  ],
  oauth: false,
  threads: true,
  firstComment: true,
  media: { maxImages: 4, video: true, maxImageBytes: 5_000_000 },

  async test(ctx) {
    const r = await call(ctx, 'GET', `${API}/users/me`, undefined, 'X account check')
    ctx.saveToken({ userId: r.data.id, username: r.data.username })
    return { id: r.data.id, name: r.data.name, handle: '@' + r.data.username }
  },

  async publish(ctx, parts, firstComment, progress) {
    const ids = [...progress.done]
    const all = [...parts, ...(firstComment ? [{ text: firstComment, media: [] }] : [])]
    for (const [i, part] of all.entries()) {
      if (ids[i]) continue // already live from an earlier try
      const body: any = { text: part.text }
      if (part.media.length) {
        const videos = part.media.filter((m) => m.kind === 'video')
        const chosen = videos.length ? videos.slice(0, 1) : part.media.slice(0, 4)
        body.media = { media_ids: [] as string[] }
        for (const m of chosen) body.media.media_ids.push(await uploadMedia(ctx, m))
      }
      if (i > 0) body.reply = { in_reply_to_tweet_id: ids[i - 1] }
      progress.sending(i)
      const r = await call(ctx, 'POST', `${API}/tweets`, body, 'X post')
      ids[i] = r.data.id
      progress.created(i, r.data.id)
    }
    const user = ctx.token?.username ?? 'i'
    return { id: ids[0], url: `https://x.com/${user}/status/${ids[0]}`, parts: ids }
  },

  async fetchReplies(ctx, since) {
    let uid = ctx.token?.userId
    if (!uid) uid = (await this.test(ctx)).id
    const base = `${API}/users/${uid}/mentions?max_results=100&tweet.fields=created_at,conversation_id,in_reply_to_user_id,referenced_tweets&expansions=author_id&user.fields=name,username&start_time=${new Date(Math.max(since.getTime(), Date.now() - 6 * 86400_000)).toISOString()}`
    const out: RemoteReply[] = []
    // Newest first, in pages: follow them so a busy day is not cut off at the first page.
    let token: string | undefined
    for (let page = 0; page < 10; page++) {
      const r = await call(
        ctx,
        'GET',
        token ? `${base}&pagination_token=${encodeURIComponent(token)}` : base,
        undefined,
        'X mentions',
      )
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
    const r = await call(
      ctx,
      'POST',
      `${API}/tweets`,
      { text, reply: { in_reply_to_tweet_id: replyRef } },
      'X reply',
    )
    return { id: r.data.id }
  },

  async metrics(ctx, ids) {
    const out: Record<string, Metrics> = {}
    for (let i = 0; i < ids.length; i += 100) {
      const r = await call(
        ctx,
        'GET',
        `${API}/tweets?ids=${ids.slice(i, i + 100).join(',')}&tweet.fields=public_metrics`,
        undefined,
        'X metrics',
      )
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
