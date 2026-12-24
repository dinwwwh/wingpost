import { errMsg } from '../../core/errors'
import { cut } from './count'
import { oauth1Header, type OAuth1Keys } from './oauth1'
import {
  ApiError,
  AuthExpiredError,
  jsonOrThrow,
  type MediaFile,
  type Metrics,
  PartGoneError,
  PartlyRead,
  peekJson,
  pickMedia,
  type Platform,
  type PlatformCtx,
  type RemoteReply,
  REPLY_PAGES,
  SetupError,
} from './types'

const API = 'https://api.x.com/2'

/** What X sign-in keeps: the account's token, and the account itself once tested. */
type Token = {
  token?: string
  tokenSecret?: string
  userId?: string
  username?: string
  /** A sign-in in progress (OAuth 1 request token). */
  request?: { token: string; secret: string }
}
const tokenOf = (ctx: PlatformCtx) => (ctx.token ?? {}) as Token

const appKeys = (ctx: PlatformCtx) => {
  const k = ctx.keys
  if (!k.apiKey || !k.apiSecret) throw new SetupError('Add the X API key and secret')
  return { consumerKey: k.apiKey.trim(), consumerSecret: k.apiSecret.trim() }
}

/** The app's keys, with the signed-in account's token, else the pasted one (the app owner's). */
const keysOf = (ctx: PlatformCtx): OAuth1Keys => {
  const k = ctx.keys
  const t = tokenOf(ctx)
  const token = t.token ?? k.accessToken?.trim()
  const tokenSecret = t.tokenSecret ?? k.accessSecret?.trim()
  if (!token || !tokenSecret)
    throw new SetupError('Sign in with X, or paste the access token and secret')
  return { ...appKeys(ctx), token, tokenSecret }
}

/** OAuth 1 sign-in calls answer with form fields. */
async function formOrThrow(res: Response, what: string) {
  if (res.ok) return new URLSearchParams(await res.text())
  const e: Error = await jsonOrThrow(res, what).catch((x: Error) => x)
  // A 401 is wrong keys, or (on the way back) a sign-in token X no longer takes.
  if (res.status === 401)
    throw new Error(
      /expired token/i.test(e.message)
        ? 'This X sign-in expired. Start it again.'
        : `${what} failed: X refused the API key. Check the key and secret, and that the callback URL is in the app's User authentication settings.`,
    )
  if (/callback url/i.test(e.message))
    throw new Error(
      `${what} failed: X does not know this callback URL. Add it to the app's User authentication settings.`,
    )
  throw e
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

const REJECTED = 'X rejected the keys. Check them or regenerate the access token.'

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
  return answer(ctx, res, what, method)
}

/** X's answer to any call: what to fix for a refused key, a read-only token or no credits. */
async function answer(ctx: PlatformCtx, res: Response, what: string, method: string): Promise<any> {
  if (res.status === 401)
    throw new AuthExpiredError(
      tokenOf(ctx).token ? 'X refused the sign-in. Reconnect X.' : REJECTED,
    )
  if (res.status === 403 && method !== 'GET') {
    const body = await peekJson(res)
    if (String(body?.type ?? '').includes('oauth1-permissions')) {
      // Only the app owner's token is made in the portal: an account signed in with X signs in again.
      throw new ApiError(
        tokenOf(ctx).token
          ? 'X refused: this sign-in is read-only. Set App permissions to Read and write at console.x.com, then reconnect X.'
          : 'X refused: the access token is read-only. Set App permissions to Read and write, then regenerate the access token and secret and paste them here.',
        403,
      )
    }
  }
  if (res.status === 402)
    throw new ApiError(
      `${what} failed: your X API credits are used up. Add credits at console.x.com.`,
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
  return answer(ctx, res, what, 'POST')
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
    // Never past the end: Bun reports such a slice of a file on disk at the full chunk size.
    fd.append('media', m.file.slice(i, Math.min(i + CHUNK, m.size)), m.name)
    await send(ctx, `${API}/media/upload/${id}/append`, fd, 'X media upload')
  }
  let info = (await call(ctx, 'X media upload', 'POST', `${API}/media/upload/${id}/finalize`)).data
    ?.processing_info
  // At most 10 minutes, whatever X says to wait: posts after this one on X wait for it.
  const until = Date.now() + 10 * 60_000
  while (info && info.state !== 'succeeded') {
    // A file X turns down fails the same way every time, so it is not tried again. Mostly it is the
    // video's format (iPhones film in HEVC, X takes H.264), and X does not say what to do.
    if (info.state === 'failed')
      throw new ApiError(
        `X could not process ${m.name}: ${(info.error?.message ?? 'unknown error').replace(/\.$/, '')}.` +
          (m.kind === 'video' ? ' Save it again as MP4 (H.264) and replace it.' : ''),
        400,
      )
    const secs = Math.min(Math.max(Number(info.check_after_secs) || 2, 1), 10)
    if (Date.now() + secs * 1000 > until)
      throw new Error(`X is still processing ${m.name}. Try again later.`)
    await Bun.sleep(secs * 1000)
    info = (
      await call(ctx, 'X media status', 'GET', `${API}/media/upload?command=STATUS&media_id=${id}`)
    ).data?.processing_info
  }
  if (m.alt) {
    // Tried twice: a photo without its alt text goes out anyway, and is not sent again for it.
    const alt = () =>
      call(ctx, 'X alt text', 'POST', `${API}/media/metadata`, {
        id,
        metadata: { alt_text: { text: cut(m.alt, 1000) } },
      })
    await alt()
      .catch(() => Bun.sleep(1000).then(alt))
      .catch((e) => ctx.log('X alt text', errMsg(e)))
  }
  return id
}

/** X sends post text with &, < and > as HTML entities. */
const unescape = (s: string) => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&')
/**
 * A post's words. One over 280 characters comes cut off, with its whole text in note_tweet
 * (note_post in X's newest API description, which says post for tweet).
 */
const fullText = (t: any): string => unescape((t.note_tweet ?? t.note_post)?.text ?? t.text)

/** X counts every URL as 23 characters. */
export const x: Platform = {
  id: 'x',
  name: 'X',
  short: 'X',
  limit: 280,
  maxCashtags: 1,
  inboxEvery: 30,
  inboxNote:
    'Each check spends X API credits, so checks slow down (to every 4 hours at most) while no replies come in, and go back to this setting when one does or you post on X.',
  inboxBackoff: true,
  docs: 'https://console.x.com',
  about: 'Post text, images and threads to your X account.',
  hint: 'Create an app at console.x.com. In User authentication settings, set App permissions to Read and write. For the account that owns the app, paste its access token and secret; any other account signs in with X.',
  fields: [
    { key: 'apiKey', label: 'API key', secret: true, app: true },
    { key: 'apiSecret', label: 'API key secret', secret: true, app: true },
    { key: 'accessToken', label: 'Access token', secret: true, optional: true },
    { key: 'accessSecret', label: 'Access token secret', secret: true, optional: true },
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
  guide: ({ baseUrl, callbackUrl }) => [
    {
      title: 'Create an app',
      text: 'Sign in at console.x.com with the X account you post from. The X API is pay-per-use, so buy a few credits under Credits: posts (one with a link costs far more), reply checks and analytics spend them (you can turn reply checks off in Wingpost). Then open Apps and create one. Any name works:',
      copy: { label: 'App name', value: 'Wingpost' },
      link: { href: 'https://console.x.com', label: 'Open console.x.com' },
    },
    {
      title: 'Set up user authentication',
      text: `In the app, open User authentication settings, then Set up. Choose Web App, Automated App or Bot, and set App permissions to Read and write. Paste this Callback URI, which signs other accounts in, and your Wingpost address (${baseUrl}) as the Website URL.`,
      copy: { label: 'Callback URI', value: callbackUrl },
      perms: true,
    },
    {
      title: 'Make the keys',
      text: 'Open Keys and tokens and generate the API key and secret. To post as the account that owns the app, also generate its access token and secret, after step 2 or they stay read-only. X shows each one once. Paste them under Paste your keys. Any other account leaves the access token empty and signs in with X.',
    },
  ],
  oauth: 'optional',
  noLocalhost: true,
  threads: 'replies',
  firstComment: true,
  // X takes MP4 and MOV video, not WebM.
  media: {
    maxAlt: 1000,
    maxImages: 20,
    maxImageBytes: 5_000_000,
    maxGifBytes: 15_000_000,
    gifAlone: true,
    videoTypes: ['video/mp4', 'video/quicktime'],
    // 6 hours on a paid account (see test).
    maxVideoSeconds: 1200,
  },

  async test(ctx) {
    const r = await call(
      ctx,
      'X account check',
      'GET',
      `${API}/users/me?user.fields=subscription_type,profile_image_url`,
    )
    const { request: _, ...t } = tokenOf(ctx)
    ctx.saveToken({ ...t, userId: r.data.id, username: r.data.username } satisfies Token)
    // A paid account (Basic, Premium, PremiumPlus) may post up to 25,000 characters and longer videos.
    const paid = !!r.data.subscription_type && r.data.subscription_type !== 'None'
    return {
      id: r.data.id,
      name: r.data.name,
      handle: '@' + r.data.username,
      // The link is to a 48 px copy; this size is 200 px.
      picture: r.data.profile_image_url?.replace('_normal.', '_200x200.'),
      limit: paid ? 25_000 : undefined,
      media: paid ? { maxVideoSeconds: 6 * 3600 } : undefined,
    }
  },

  // OAuth 1.0a: a request token, X's page, then the account's own token.
  async authorize(ctx, redirectUri) {
    const url = 'https://api.x.com/oauth/request_token'
    const keys = { ...appKeys(ctx), token: '', tokenSecret: '' }
    const q = await formOrThrow(
      await ctx.fetch(url, {
        method: 'POST',
        headers: {
          authorization: oauth1Header('POST', url, keys, { oauth_callback: redirectUri }),
        },
      }),
      'X sign-in',
    )
    const token = q.get('oauth_token')
    const secret = q.get('oauth_token_secret')
    if (!token || !secret) throw new Error('X sign-in failed: X sent no request token')
    ctx.saveToken({ ...tokenOf(ctx), request: { token, secret } } satisfies Token)
    return {
      url: `https://api.x.com/oauth/authorize?oauth_token=${encodeURIComponent(token)}`,
      key: token,
    }
  },

  async callback(ctx, params) {
    const req = tokenOf(ctx).request
    if (params.get('denied')) throw new Error('X sign-in was cancelled. Connect again to finish.')
    const verifier = params.get('oauth_verifier')
    if (!req || req.token !== params.get('oauth_token') || !verifier)
      throw new Error('This X sign-in expired. Start it again.')
    const url = 'https://api.x.com/oauth/access_token'
    const keys = { ...appKeys(ctx), token: req.token, tokenSecret: req.secret }
    const q = await formOrThrow(
      await ctx.fetch(url, {
        method: 'POST',
        headers: { authorization: oauth1Header('POST', url, keys, { oauth_verifier: verifier }) },
      }),
      'X sign-in',
    )
    const token = q.get('oauth_token')
    const tokenSecret = q.get('oauth_token_secret')
    if (!token || !tokenSecret) throw new Error('X sign-in failed: X sent no access token')
    ctx.saveToken({ token, tokenSecret } satisfies Token)
    return this.test(ctx)
  },

  async publish(ctx, parts, progress) {
    const ids = [...progress.done]
    for (const [i, part] of parts.entries()) {
      if (ids[i]) continue // already live from an earlier try
      const body: any = { text: part.text }
      if (part.media.length) {
        const media = pickMedia(part.media, this.media)
        body.media = { media_ids: await Promise.all(media.map((m) => uploadMedia(ctx, m))) }
      }
      if (i > 0) body.reply = { in_reply_to_tweet_id: ids[i - 1] }
      progress.sending(i)
      const r = await call(ctx, 'X post', 'POST', `${API}/tweets`, body).catch((e) => {
        // The part it replies to was deleted on X: every try would fail the same way.
        if (i && e instanceof ApiError && /deleted or not visible/i.test(e.message))
          throw new PartGoneError(
            `${i > 1 ? `Part ${i}` : 'The post'} was deleted on X, so the rest has nothing to reply to. Take X off this post, or delete the post.`,
          )
        throw e
      })
      ids[i] = r.data?.id
      progress.created(i, ids[i])
    }
    const user = tokenOf(ctx).username ?? 'i'
    return { id: ids[0], url: `https://x.com/${user}/status/${ids[0]}` }
  },

  async find(ctx, { text, files, since, done }) {
    const { userId } = tokenOf(ctx)
    // X makes links short and adds one for the files: each counts as the same mark.
    const plain = (t: string) =>
      t
        .replace(/\S+\.\S+/g, '🔗')
        .split(/\s+/)
        .join(' ')
        .trim()
    const words = plain(text)
    if (!userId || !words.replace(/[🔗\s]/gu, '')) return undefined
    const url = `${API}/users/${userId}/tweets?max_results=10&exclude=retweets&tweet.fields=note_tweet&start_time=${since.toISOString()}`
    const { data = [] } = await call(ctx, 'X posts', 'GET', url)
    const same = (t: string) => t === words || (files && t === `${words} 🔗`)
    return data.find((t: any) => !done.includes(t.id) && same(plain(fullText(t))))?.id
  },

  async remove(ctx, { id }) {
    const r = await call(ctx, 'X delete', 'DELETE', `${API}/tweets/${id}`).catch((e) => {
      // Deleted on X already.
      if (e instanceof ApiError && e.status === 404) return null
      throw e
    })
    if (r?.data?.deleted === false) throw new ApiError('X did not delete the post', 400)
  },

  async fetchReplies(ctx, since) {
    const uid = tokenOf(ctx).userId ?? (await this.test(ctx)).id
    const base = `${API}/users/${uid}/mentions?max_results=100&tweet.fields=author_id,created_at,conversation_id,note_tweet&start_time=${new Date(Math.max(since.getTime(), Date.now() - 6 * 86400_000)).toISOString()}`
    const out: RemoteReply[] = []
    // X bills each person's name ($0.010 in December 2026, ten times the reply itself), so names are
    // kept, and only people not seen before are asked for.
    const people = ctx.memo.get<Record<string, { name: string; username: string }>>() ?? {}
    const meet = async (ids: string[]) => {
      if (!ids.length) return
      const r = await call(ctx, 'X names', 'GET', `${API}/users?ids=${ids.join(',')}`)
      for (const u of r.data ?? []) people[u.id] = { name: u.name, username: u.username }
      ctx.memo.set(Object.fromEntries(Object.entries(people).slice(-1000)))
    }
    // Newest first, in pages: follow them so a busy day is not cut off at the first page.
    let token: string | undefined
    for (let page = 0; page < REPLY_PAGES; page++) {
      const url = token ? `${base}&pagination_token=${encodeURIComponent(token)}` : base
      let r: any
      let theirs: any[]
      try {
        r = await call(ctx, 'X mentions', 'GET', url)
        // Not its own posts that name it.
        theirs = (r.data ?? []).filter((t: any) => t.author_id !== uid)
        await meet([...new Set(theirs.map((t) => t.author_id))].filter((id) => !people[id]))
      } catch (e) {
        throw out.length ? new PartlyRead(out, e) : e
      }
      for (const t of theirs) {
        const u = people[t.author_id]
        out.push({
          remoteId: t.id,
          threadKey: `x:${t.author_id}:${t.conversation_id}`,
          postRemoteId: t.conversation_id,
          authorName: u?.name ?? 'Someone',
          authorHandle: u?.username ? '@' + u.username : undefined,
          text: fullText(t),
          createdAt: new Date(t.created_at),
          replyRef: t.id,
        })
      }
      // The same token again ends it (X charges for every read); an empty page with a new token
      // may still have more after it.
      const next = r.meta?.next_token
      if (!next || next === token) break
      token = next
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

  /**
   * The app owner's posts come from their own timeline: X bills a post there a fifth of one asked
   * for by its id ($0.001 and $0.005 in December 2026). Any it leaves out are asked for by id.
   */
  async metrics(ctx, ids) {
    const out: Record<string, Metrics> = {}
    const keep = (posts: any[] = []) => {
      for (const t of posts) {
        const m = t.public_metrics ?? {}
        out[t.id] = {
          impressions: m.impression_count ?? 0,
          likes: m.like_count ?? 0,
          reposts: (m.retweet_count ?? m.repost_count ?? 0) + (m.quote_count ?? 0),
          replies: m.reply_count ?? 0,
          clicks: 0,
        }
      }
    }
    const left = () => ids.filter((id) => !out[id])
    try {
      const { token, userId } = tokenOf(ctx)
      // An account that signed in does not own the app, so X bills it the full price either way.
      if (!token && userId) {
        const order = ids.map(BigInt).toSorted((a, b) => (a < b ? -1 : 1))
        const base = `${API}/users/${userId}/tweets?max_results=100&exclude=replies,retweets&tweet.fields=public_metrics&since_id=${order[0] - 1n}&until_id=${order.at(-1)! + 1n}`
        let next: string | undefined
        // At most 5 pages: with more posts made elsewhere between them, asking by id costs less.
        for (let page = 0; page < 5 && left().length; page++) {
          const url = next ? `${base}&pagination_token=${encodeURIComponent(next)}` : base
          const r = await call(ctx, 'X metrics', 'GET', url).catch((e) => {
            // The timeline is not to be had, but the posts may be. Told to wait, it waits.
            if (e instanceof ApiError && [400, 403, 404].includes(e.status)) return null
            throw e
          })
          keep(r?.data)
          next = r?.meta?.next_token
          if (!next) break
        }
      }
      const rest = left()
      for (let i = 0; i < rest.length; i += 100) {
        const url = `${API}/tweets?ids=${rest.slice(i, i + 100).join(',')}&tweet.fields=public_metrics`
        keep((await call(ctx, 'X metrics', 'GET', url)).data)
      }
    } catch (e) {
      throw new PartlyRead(out, e)
    }
    return out
  },
}
