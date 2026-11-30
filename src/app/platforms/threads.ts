import { isIP } from 'node:net'

import { isPrivateAddress } from '../../core/public-fetch'
import { graphJson, stopsSync } from './meta'
import {
  ApiError,
  AuthExpiredError,
  jsonOrThrow,
  type MediaFile,
  type Metrics,
  peekJson,
  pickMedia,
  type Platform,
  type PlatformCtx,
  type RemoteReply,
  SetupError,
} from './types'

const GRAPH = 'https://graph.threads.net'
const API = `${GRAPH}/v1.0`
const DAY = 24 * 3600_000

/** The long-lived token (60 days, renewed weekly while in use) and who it posts as. */
type Token = { token: string; userId: string; username: string; at: number }

function tokenOf(ctx: PlatformCtx): Token {
  const t = ctx.token as Token | undefined
  if (!t?.token) throw new SetupError('Connect your Threads account first')
  return t
}

/** Renews the token when it is a week old, so it never reaches its 60 days while in use. */
async function fresh(ctx: PlatformCtx): Promise<Token> {
  const t = tokenOf(ctx)
  if (Date.now() - t.at < 7 * DAY) return t
  const q = new URLSearchParams({ grant_type: 'th_refresh_token', access_token: t.token })
  const res = await ctx.fetch(`${GRAPH}/refresh_access_token?${q}`)
  if (!res.ok) {
    // Past 60 days it can only be signed in again; anything else waits for the next call.
    if ((await peekJson(res))?.error?.code === 190)
      throw new AuthExpiredError('The Threads sign-in expired. Reconnect Threads.')
    return t
  }
  const next = { ...t, token: (await res.json()).access_token, at: Date.now() }
  ctx.saveToken(next)
  return next
}

/** Calls the Threads API: GET with `params` in the URL, or POST with them as a form. */
async function api(
  ctx: PlatformCtx,
  path: string,
  params: Record<string, string | undefined> = {},
  method: 'GET' | 'POST' = 'GET',
  what = 'Threads',
): Promise<any> {
  const t = await fresh(ctx)
  const url = new URL(`${API}/${path}`)
  const set = Object.entries(params).filter((e): e is [string, string] => e[1] !== undefined)
  if (method === 'GET') for (const [k, v] of set) url.searchParams.set(k, v)
  // The token goes in a header, never in the URL, where proxies and logs would keep it.
  const res = await ctx.fetch(url, {
    method,
    body: method === 'POST' ? new URLSearchParams(set) : undefined,
    headers: { authorization: `Bearer ${t.token}` },
  })
  return graphJson(res, what, 'The Threads sign-in expired. Reconnect Threads.')
}

/** A name only this machine or network can reach. */
const LOCAL_NAME = /^(localhost|.+\.(local|localhost|internal|lan|home))$/i

/** Threads downloads media from a link, so this server must be reachable from the internet. */
function publicUrl(m: MediaFile): string {
  const url = m.publicUrl()
  const host = new URL(url).hostname.replace(/^\[|\]$/g, '')
  if (isIP(host) ? isPrivateAddress(host) : LOCAL_NAME.test(host) || !host.includes('.'))
    throw new ApiError(
      'Threads downloads images and video from this server, so it needs a public address. Set the public URL in Settings, General.',
      400,
    )
  return url
}

/** Waits until Threads has fetched and processed a media container (video takes a while). */
async function ready(ctx: PlatformCtx, id: string) {
  // After 1, 2, 4, then every 5 seconds: about 5 minutes in all.
  for (let n = 0; n < 62; n++) {
    const c = await api(ctx, id, { fields: 'status,error_message' }, 'GET', 'Threads upload')
    if (c.status === 'FINISHED' || c.status === 'PUBLISHED') return
    if (c.status === 'ERROR' || c.status === 'EXPIRED')
      throw new ApiError(`Threads could not use the file: ${c.error_message ?? c.status}`, 400)
    await Bun.sleep(Math.min(1000 * 2 ** n, 5000))
  }
  throw new Error('Threads is still processing the file. Try again later.')
}

/** One media container: an image or a video, with its alt text. */
async function mediaContainer(
  ctx: PlatformCtx,
  user: string,
  m: MediaFile,
  extra: Record<string, string | undefined>,
): Promise<string> {
  const kind = m.kind === 'video' ? 'VIDEO' : 'IMAGE'
  const { id } = await api(
    ctx,
    `${user}/threads`,
    {
      media_type: kind,
      [kind === 'VIDEO' ? 'video_url' : 'image_url']: publicUrl(m),
      alt_text: m.alt ? m.alt.slice(0, 1000) : undefined,
      ...extra,
    },
    'POST',
    'Threads upload',
  )
  return id
}

/** Creates the container for one post (text, one file or a carousel), ready to publish. */
async function container(
  ctx: PlatformCtx,
  user: string,
  text: string,
  media: MediaFile[],
  replyTo?: string,
): Promise<string> {
  const base = { text: text || undefined, reply_to_id: replyTo }
  if (!media.length) {
    const { id } = await api(ctx, `${user}/threads`, { media_type: 'TEXT', ...base }, 'POST')
    return id
  }
  if (media.length === 1) {
    const id = await mediaContainer(ctx, user, media[0], base)
    await ready(ctx, id)
    return id
  }
  const items = await Promise.all(
    media.map((m) => mediaContainer(ctx, user, m, { is_carousel_item: 'true' })),
  )
  await Promise.all(items.map((id) => ready(ctx, id)))
  const { id } = await api(
    ctx,
    `${user}/threads`,
    { media_type: 'CAROUSEL', children: items.join(','), ...base },
    'POST',
  )
  await ready(ctx, id)
  return id
}

const publish = async (ctx: PlatformCtx, user: string, creationId: string): Promise<string> =>
  (await api(ctx, `${user}/threads_publish`, { creation_id: creationId }, 'POST', 'Threads post'))
    .id

export const threads: Platform = {
  id: 'threads',
  name: 'Threads',
  short: '@',
  limit: 500,
  maxLinks: 5,
  docs: 'https://developers.facebook.com/docs/threads',
  about: 'Post to your Threads profile.',
  hint: 'No review needed. Create a Meta app with the Threads use case, add yourself as a Threads tester, and paste its Threads App ID and secret.',
  fields: [
    { key: 'appId', label: 'Threads App ID', placeholder: '1234567890', secret: false, app: true },
    { key: 'appSecret', label: 'Threads App secret', secret: true, app: true },
  ],
  permissions: [
    {
      id: 'threads_basic',
      label: 'threads_basic',
      why: 'Show which profile Wingpost posts as.',
      need: 'required',
    },
    {
      id: 'threads_content_publish',
      label: 'threads_content_publish',
      why: 'Publish posts with images and video.',
      need: 'required',
    },
    {
      id: 'threads_manage_replies',
      label: 'threads_manage_replies',
      why: 'Post threads and the first comment as replies, and answer replies.',
      need: 'required',
    },
    {
      id: 'threads_read_replies',
      label: 'threads_read_replies',
      why: 'Read replies to your posts for the inbox.',
      need: 'optional',
      feature: 'inbox',
    },
    {
      id: 'threads_manage_insights',
      label: 'threads_manage_insights',
      why: 'Views, likes and reposts for analytics.',
      need: 'optional',
      feature: 'analytics',
    },
    {
      id: 'other',
      label: 'threads_delete, threads_keyword_search, threads_manage_mentions and the rest',
      why: 'Wingpost does not use them. Leave them off.',
      need: 'no',
    },
  ],
  guide: ({ callbackUrl, scopes }) => [
    {
      title: 'Create a Meta app for Threads',
      text: 'Open My Apps, then Create app. Pick the use case Access the Threads API. You do not need a business portfolio.',
      link: { href: 'https://developers.facebook.com/apps/', label: 'Open Meta for Developers' },
    },
    {
      title: 'Choose the permissions',
      text: `In the Threads use case, open Permissions and add these: ${scopes.join(', ')}. Optional ones follow the switches in Wingpost.`,
      perms: true,
    },
    {
      title: 'Add the callback URL',
      text: 'Open the Threads use case Settings and paste this under Redirect Callback URLs. Paste it too under Uninstall and Delete callback URLs if Meta asks for them, then save.',
      copy: { label: 'Redirect Callback URL', value: callbackUrl },
    },
    {
      title: 'Add yourself as a tester',
      text: 'Open App roles, then Roles, then Add people, and choose Threads Tester with your Threads username. Then in the Threads app open Settings, Account, Website permissions, Invites, and accept. The app stays in development mode, so it needs no review.',
    },
    {
      title: 'Copy the Threads App ID and secret',
      text: 'In the Threads use case Settings, copy the Threads App ID and Threads App secret (not the Meta App ID). Paste both under Paste your keys, then Connect.',
    },
  ],
  oauth: true,
  threads: 'replies',
  firstComment: true,
  media: {
    maxImages: 20,
    imageTypes: ['image/jpeg', 'image/png'],
    videoTypes: ['video/mp4', 'video/quicktime'],
    maxImageBytes: 8_000_000,
    maxVideoBytes: 1_000_000_000,
    byUrl: true,
  },
  inboxEvery: 15,

  async authorize(ctx, redirectUri, state) {
    if (!ctx.keys.appId) throw new SetupError('Add the Threads App ID first')
    const u = new URL('https://threads.net/oauth/authorize')
    u.searchParams.set('client_id', ctx.keys.appId.trim())
    u.searchParams.set('redirect_uri', redirectUri)
    u.searchParams.set('scope', ctx.scopes.join(','))
    u.searchParams.set('response_type', 'code')
    u.searchParams.set('state', state)
    return { url: u.toString() }
  },

  async callback(ctx, params, redirectUri) {
    if (params.get('error'))
      throw new Error(params.get('error_description') ?? params.get('error')!)
    const code = params.get('code')
    if (!code) throw new Error('Threads did not return a code')
    const secret = ctx.keys.appSecret.trim()
    const short = await jsonOrThrow(
      await ctx.fetch(`${GRAPH}/oauth/access_token`, {
        method: 'POST',
        body: new URLSearchParams({
          client_id: ctx.keys.appId.trim(),
          client_secret: secret,
          grant_type: 'authorization_code',
          redirect_uri: redirectUri,
          code,
        }),
      }),
      'Threads sign-in',
    )
    const q = new URLSearchParams({
      grant_type: 'th_exchange_token',
      client_secret: secret,
      access_token: short.access_token,
    })
    const long = await jsonOrThrow(
      await ctx.fetch(`${GRAPH}/access_token?${q}`),
      'Threads long-lived token',
    )
    ctx.saveToken({ token: long.access_token, userId: '', username: '', at: Date.now() })
    return this.test(ctx)
  },

  async test(ctx) {
    const me = await api(ctx, 'me', { fields: 'id,username,name' }, 'GET', 'Threads sign-in')
    ctx.saveToken({ ...tokenOf(ctx), userId: me.id, username: me.username } satisfies Token)
    return { id: me.id, name: me.name || me.username, handle: `@${me.username}` }
  },

  async publish(ctx, parts, progress) {
    // Renew a week-old token once here, not once per carousel item sent at the same time.
    const { userId } = await fresh(ctx)
    const ids = [...progress.done]
    for (const [i, part] of parts.entries()) {
      if (ids[i]) continue // already live from an earlier try
      const media = pickMedia(part.media, this.media.maxImages)
      const c = await container(ctx, userId, part.text, media, ids[i - 1])
      progress.sending(i)
      ids[i] = await publish(ctx, userId, c)
      progress.created(i, ids[i])
    }
    const link = await api(ctx, ids[0], { fields: 'permalink' }).catch(() => null)
    return { id: ids[0], url: link?.permalink }
  },

  async renew(ctx) {
    await fresh(ctx)
  },

  async fetchReplies(ctx, since) {
    const { username } = tokenOf(ctx)
    // Replies come per post: look at the 10 newest posts, each with its replies at any depth.
    const posts = await api(ctx, 'me/threads', { fields: 'id,timestamp', limit: '10' })
    const out: RemoteReply[] = []
    for (const post of posts.data ?? []) {
      // Newest first, in pages: keep going until a page reaches back past `since`.
      const replies: any[] = []
      let after: string | undefined
      for (let page = 0; page < 10; page++) {
        const r = await api(ctx, `${post.id}/conversation`, {
          fields: 'id,text,username,timestamp',
          after,
        })
        const list: any[] = r.data ?? []
        replies.push(...list)
        after = r.paging?.next && r.paging.cursors?.after
        if (!after || !list.length || new Date(list.at(-1).timestamp) < since) break
      }
      for (const c of replies) {
        const at = new Date(c.timestamp)
        if (at < since || c.username === username) continue
        out.push({
          remoteId: c.id,
          threadKey: `threads:${c.username}:${post.id}`,
          postRemoteId: post.id,
          authorName: c.username,
          authorHandle: `@${c.username}`,
          text: c.text ?? '',
          createdAt: at,
          replyRef: c.id,
        })
      }
    }
    return out
  },

  async reply(ctx, replyRef, text) {
    const { userId } = tokenOf(ctx)
    const c = await container(ctx, userId, text, [], replyRef)
    return { id: await publish(ctx, userId, c) }
  },

  async metrics(ctx, ids) {
    const out: Record<string, Metrics> = {}
    for (const id of ids) {
      try {
        const r = await api(ctx, `${id}/insights`, {
          metric: 'views,likes,replies,reposts,quotes',
        })
        const n = (name: string) => {
          const m = (r.data ?? []).find((x: any) => x.name === name)
          return Number(m?.total_value?.value ?? m?.values?.[0]?.value ?? 0)
        }
        out[id] = {
          impressions: n('views'),
          likes: n('likes'),
          reposts: n('reposts') + n('quotes'),
          replies: n('replies'),
          clicks: 0,
        }
      } catch (e) {
        // A deleted post only skips that post; a lost login or a rate limit stops the sync.
        if (stopsSync(e)) throw e
        ctx.log('threads metrics', e)
      }
    }
    return out
  },
}
