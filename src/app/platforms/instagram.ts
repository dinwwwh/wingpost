import { graphJson, mediaLink, stopsSync } from './meta'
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

// The Instagram API with Instagram Login: a Business or Creator account, no Facebook Page.
const GRAPH = 'https://graph.instagram.com'
const API = `${GRAPH}/v26.0`
const DAY = 24 * 3600_000
const EXPIRED = 'The Instagram sign-in expired. Reconnect Instagram.'

/** The long-lived token (60 days, renewed weekly while in use) and who it posts as. */
type Token = { token: string; userId: string; username: string; at: number }

function tokenOf(ctx: PlatformCtx): Token {
  const t = ctx.token as Token | undefined
  if (!t?.token) throw new SetupError('Connect your Instagram account first')
  return t
}

/** Renews the token when it is a week old, so it never reaches its 60 days while in use. */
async function fresh(ctx: PlatformCtx): Promise<Token> {
  const t = tokenOf(ctx)
  if (Date.now() - t.at < 7 * DAY) return t
  const q = new URLSearchParams({ grant_type: 'ig_refresh_token', access_token: t.token })
  const res = await ctx.fetch(`${GRAPH}/refresh_access_token?${q}`)
  if (!res.ok) {
    // Past 60 days it can only be signed in again; anything else waits for the next call.
    if ((await peekJson(res))?.error?.code === 190) throw new AuthExpiredError(EXPIRED)
    return t
  }
  const next = { ...t, token: (await res.json()).access_token, at: Date.now() }
  ctx.saveToken(next)
  return next
}

/** Calls the Instagram API: GET with `params` in the URL, or POST with them as a form. */
async function api(
  ctx: PlatformCtx,
  path: string,
  params: Record<string, string | undefined> = {},
  method: 'GET' | 'POST' = 'GET',
  what = 'Instagram',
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
  return graphJson(res, what, EXPIRED)
}

/** Waits until Instagram has fetched and processed a media container (a video takes a while). */
async function ready(ctx: PlatformCtx, id: string) {
  // After 1, 2, 4, then every 5 seconds: about 10 minutes in all.
  for (let n = 0; n < 122; n++) {
    const c = await api(ctx, id, { fields: 'status_code,status' }, 'GET', 'Instagram upload')
    if (c.status_code === 'FINISHED' || c.status_code === 'PUBLISHED') return
    if (c.status_code === 'ERROR' || c.status_code === 'EXPIRED')
      throw new ApiError(`Instagram could not use the file: ${c.status ?? c.status_code}`, 400)
    await Bun.sleep(Math.min(1000 * 2 ** n, 5000))
  }
  throw new Error('Instagram is still processing the file. Try again later.')
}

/** A photo's container fields: its JPEG copy, and its alt text. */
const photo = (m: MediaFile) => ({
  image_url: mediaLink(m, 'Instagram', true),
  alt_text: m.alt.slice(0, 1000) || undefined,
})

/** Creates a media container; returns its id. */
const container = async (
  ctx: PlatformCtx,
  user: string,
  params: Record<string, string | undefined>,
): Promise<string> => (await api(ctx, `${user}/media`, params, 'POST', 'Instagram upload')).id

export const instagram: Platform = {
  id: 'instagram',
  name: 'Instagram',
  short: 'I',
  limit: 2200,
  maxHashtags: 30,
  docs: 'https://developers.facebook.com/docs/instagram-platform/instagram-api-with-instagram-login',
  about: 'Post to an Instagram Business or Creator account.',
  hint: 'No review needed. Create a Meta app with the Instagram use case, add your account as an Instagram tester, and paste its Instagram App ID and secret.',
  fields: [
    {
      key: 'appId',
      label: 'Instagram App ID',
      placeholder: '1234567890',
      secret: false,
      app: true,
    },
    { key: 'appSecret', label: 'Instagram App secret', secret: true, app: true },
  ],
  permissions: [
    {
      id: 'instagram_business_basic',
      label: 'instagram_business_basic',
      why: 'Show which account Wingpost posts as.',
      need: 'required',
    },
    {
      id: 'instagram_business_content_publish',
      label: 'instagram_business_content_publish',
      why: 'Publish photos, carousels and reels.',
      need: 'required',
    },
    {
      id: 'instagram_business_manage_comments',
      label: 'instagram_business_manage_comments',
      why: 'Post the first comment, and read and answer comments for the inbox.',
      need: 'required',
    },
    {
      id: 'instagram_business_manage_insights',
      label: 'instagram_business_manage_insights',
      why: 'Views, likes and shares for analytics.',
      need: 'optional',
      feature: 'analytics',
    },
    {
      id: 'other',
      label: 'instagram_business_manage_messages and the rest',
      why: 'Wingpost does not use them. Leave them off.',
      need: 'no',
    },
  ],
  guide: ({ callbackUrl, scopes }) => [
    {
      title: 'Switch to a professional account',
      text: 'In the Instagram app, open Settings, then Account type and tools, and switch to a Business or Creator account. Personal accounts cannot post through the API.',
    },
    {
      title: 'Create a Meta app for Instagram',
      text: 'Open My Apps, then Create app. Pick the use case Manage messaging and content on Instagram. You do not need a business portfolio or a Facebook Page.',
      link: { href: 'https://developers.facebook.com/apps/', label: 'Open Meta for Developers' },
    },
    {
      title: 'Choose the permissions',
      text: `In the Instagram use case, open Permissions and add these: ${scopes.join(', ')}. Optional ones follow the switches in Wingpost.`,
      perms: true,
    },
    {
      title: 'Add the callback URL',
      text: 'Open API setup with Instagram login, then Set up Instagram business login, and paste this under Redirect URL. Then save.',
      copy: { label: 'Redirect URL', value: callbackUrl },
    },
    {
      title: 'Add yourself as a tester',
      text: 'Open App roles, then Roles, then Add people, and choose Instagram Tester with your Instagram username. Then in Instagram open Settings, Website permissions, Apps and websites, Tester invites, and accept. The app stays in development mode, so it needs no review.',
    },
    {
      title: 'Copy the Instagram App ID and secret',
      text: 'On the API setup with Instagram login page, copy the Instagram App ID and Instagram App secret (not the Meta App ID). Paste both under Paste your keys, then Connect.',
    },
  ],
  oauth: true,
  threads: false,
  firstComment: true,
  // Photos go as JPEG copies Instagram can take; a video goes alone, as a reel.
  media: {
    maxImages: 10,
    imageTypes: ['image/jpeg', 'image/png', 'image/webp'],
    videoTypes: ['video/mp4', 'video/quicktime'],
    maxVideoBytes: 300_000_000,
    byUrl: true,
    jpeg: true,
    needed: true,
    aspect: [4 / 5, 1.91],
  },
  inboxEvery: 15,

  async authorize(ctx, redirectUri, state) {
    if (!ctx.keys.appId) throw new SetupError('Add the Instagram App ID first')
    const u = new URL('https://www.instagram.com/oauth/authorize')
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
    // Instagram adds "#_" to the code.
    const code = params.get('code')?.replace(/#_$/, '')
    if (!code) throw new Error('Instagram did not return a code')
    const secret = ctx.keys.appSecret.trim()
    const short = await jsonOrThrow(
      await ctx.fetch('https://api.instagram.com/oauth/access_token', {
        method: 'POST',
        body: new URLSearchParams({
          client_id: ctx.keys.appId.trim(),
          client_secret: secret,
          grant_type: 'authorization_code',
          redirect_uri: redirectUri,
          code,
        }),
      }),
      'Instagram sign-in',
    )
    const q = new URLSearchParams({
      grant_type: 'ig_exchange_token',
      client_secret: secret,
      access_token: (short.data?.[0] ?? short).access_token,
    })
    const long = await jsonOrThrow(
      await ctx.fetch(`${GRAPH}/access_token?${q}`),
      'Instagram long-lived token',
    )
    ctx.saveToken({ token: long.access_token, userId: '', username: '', at: Date.now() })
    return this.test(ctx)
  },

  async test(ctx) {
    const r = await api(ctx, 'me', { fields: 'user_id,username,name' }, 'GET', 'Instagram sign-in')
    const me = r.data?.[0] ?? r
    ctx.saveToken({ ...tokenOf(ctx), userId: me.user_id, username: me.username } satisfies Token)
    return { id: me.user_id, name: me.name || me.username, handle: `@${me.username}` }
  },

  async publish(ctx, parts, progress) {
    // Renew a week-old token once here, not once per carousel item sent at the same time.
    const { userId } = await fresh(ctx)
    const ids = [...progress.done]
    const [post, comment] = parts
    if (!ids[0]) {
      const media = pickMedia(post.media, this.media.maxImages)
      if (!media.length) throw new ApiError('Instagram needs a photo or video.', 400)
      const caption = post.text || undefined
      const [one] = media
      let id: string
      if (media.length > 1) {
        // A carousel: each photo is its own item first.
        const items = await Promise.all(
          media.map((m) => container(ctx, userId, { ...photo(m), is_carousel_item: 'true' })),
        )
        await Promise.all(items.map((x) => ready(ctx, x)))
        id = await container(ctx, userId, {
          media_type: 'CAROUSEL',
          children: items.join(','),
          caption,
        })
      } else if (one.kind === 'image') id = await container(ctx, userId, { ...photo(one), caption })
      else
        id = await container(ctx, userId, {
          media_type: 'REELS',
          video_url: mediaLink(one, 'Instagram'),
          caption,
        })
      await ready(ctx, id)
      progress.sending(0)
      const r = await api(
        ctx,
        `${userId}/media_publish`,
        { creation_id: id },
        'POST',
        'Instagram post',
      )
      ids[0] = r.id
      progress.created(0, ids[0])
    }
    // The first comment, under the post.
    if (comment && !ids[1]) {
      progress.sending(1)
      const r = await api(
        ctx,
        `${ids[0]}/comments`,
        { message: comment.text },
        'POST',
        'Instagram comment',
      )
      ids[1] = r.id
      progress.created(1, ids[1])
    }
    const link = await api(ctx, ids[0], { fields: 'permalink' }).catch(() => null)
    return { id: ids[0], url: link?.permalink }
  },

  async renew(ctx) {
    await fresh(ctx)
  },

  async fetchReplies(ctx, since) {
    const { userId, username } = tokenOf(ctx)
    // Comments come per post: look at the 10 newest posts that have any, with each comment's replies.
    const posts = await api(ctx, `${userId}/media`, { fields: 'id,comments_count', limit: '10' })
    const fields = 'id,text,timestamp,username'
    const out: RemoteReply[] = []
    for (const post of posts.data ?? []) {
      if (!post.comments_count) continue
      const r = await api(ctx, `${post.id}/comments`, {
        fields: `${fields},replies{${fields}}`,
        limit: '50',
      })
      for (const top of r.data ?? []) {
        for (const c of [top, ...(top.replies?.data ?? [])]) {
          const at = new Date(c.timestamp)
          if (at < since || c.username === username) continue
          out.push({
            remoteId: c.id,
            threadKey: `instagram:${c.username}:${post.id}`,
            postRemoteId: post.id,
            authorName: c.username,
            authorHandle: `@${c.username}`,
            text: c.text ?? '',
            createdAt: at,
            // Instagram threads one level deep: an answer to a reply goes under its comment.
            replyRef: top.id,
          })
        }
      }
    }
    return out
  },

  async reply(ctx, replyRef, text) {
    const r = await api(ctx, `${replyRef}/replies`, { message: text }, 'POST', 'Instagram reply')
    return { id: r.id }
  },

  async metrics(ctx, ids) {
    const out: Record<string, Metrics> = {}
    for (const id of ids) {
      try {
        const r = await api(ctx, `${id}/insights`, { metric: 'views,likes,comments,shares' })
        const n = (name: string) => {
          const m = (r.data ?? []).find((x: any) => x.name === name)
          return Number(m?.total_value?.value ?? m?.values?.[0]?.value ?? 0)
        }
        out[id] = {
          impressions: n('views'),
          likes: n('likes'),
          reposts: n('shares'),
          replies: n('comments'),
          clicks: 0,
        }
      } catch (e) {
        // A deleted post only skips that post; a lost login or a rate limit stops the sync.
        if (stopsSync(e)) throw e
        ctx.log('instagram metrics', e)
      }
    }
    return out
  },
}
