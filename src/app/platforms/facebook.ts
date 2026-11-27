import {
  AuthExpiredError,
  graphemes,
  jsonOrThrow,
  type MediaFile,
  type Metrics,
  type Platform,
  type PlatformCtx,
  type RemoteReply,
} from './types'

const V = 'v21.0'
const GRAPH = `https://graph.facebook.com/${V}`

type Token = {
  userToken: string
  pageId: string
  pageName: string
  pageToken: string
  pages?: { id: string; name: string }[]
  granted?: string[]
}

function page(ctx: PlatformCtx): Token {
  const t = ctx.token as Token | undefined
  if (!t?.pageToken) throw new AuthExpiredError('Connect your Facebook Page first')
  return t
}

async function graph(
  ctx: PlatformCtx,
  path: string,
  opts: { method?: string; params?: Record<string, string>; form?: FormData; token?: string } = {},
): Promise<any> {
  const url = new URL(path.startsWith('http') ? path : `${GRAPH}/${path.replace(/^\//, '')}`)
  const token = opts.token ?? page(ctx).pageToken
  const method = opts.method ?? (opts.form ? 'POST' : 'GET')
  let body: BodyInit | undefined = opts.form
  if (method === 'GET')
    for (const [k, v] of Object.entries(opts.params ?? {})) url.searchParams.set(k, v)
  else if (!opts.form) body = new URLSearchParams(opts.params ?? {})
  // The token goes in a header, never in the URL, where proxies and logs would keep it.
  const res = await ctx.fetch(url, { method, body, headers: { authorization: `Bearer ${token}` } })
  if (!res.ok) {
    const err = await res
      .clone()
      .json()
      .catch(() => ({}))
    if (err?.error?.code === 190 || (err?.error?.type === 'OAuthException' && res.status === 401))
      throw new AuthExpiredError('The Facebook token expired. Reconnect Facebook.')
    // 4, 17, 32, 613: Graph API rate limits (sent as 400 or 403). Treated as a 429, so background
    // syncs rest instead of trying again every few minutes.
    if ([4, 17, 32, 613].includes(err?.error?.code)) {
      try {
        await jsonOrThrow(res, 'Facebook')
      } catch (e: any) {
        e.status = 429
        e.retryable = true
        e.retryAfterMs = Math.max(e.retryAfterMs ?? 0, 15 * 60_000)
        throw e
      }
    }
    // 368: "temporarily blocked from posting", 1390008: "posting too fast". Both pass with time.
    if (
      [368, 1390008].includes(err?.error?.code) ||
      [368, 1390008].includes(err?.error?.error_subcode)
    ) {
      try {
        await jsonOrThrow(res, 'Facebook')
      } catch (e: any) {
        e.retryable = true
        e.retryAfterMs = Math.max(e.retryAfterMs ?? 0, 10 * 60_000)
        throw e
      }
    }
  }
  return jsonOrThrow(res, 'Facebook')
}

async function uploadPhoto(ctx: PlatformCtx, pageId: string, m: MediaFile): Promise<string> {
  const fd = new FormData()
  fd.set('source', m.file, m.name)
  fd.set('published', 'false')
  if (m.alt) fd.set('alt_text_custom', m.alt)
  return (await graph(ctx, `${pageId}/photos`, { form: fd })).id
}

export const facebook: Platform = {
  id: 'facebook',
  name: 'Facebook',
  short: 'f',
  limit: 63206,
  count: graphemes,
  docs: 'https://developers.facebook.com/apps',
  about: 'Publish to a Facebook Page you manage.',
  hint: 'Create a Business app in Meta for Developers and add Facebook Login for Business. Wingpost asks for the permissions below when you connect; you only need the required ones to post.',
  fields: [
    { key: 'appId', label: 'App ID', placeholder: '1234567890', secret: false },
    { key: 'appSecret', label: 'App secret', secret: true },
  ],
  permissions: [
    {
      id: 'pages_show_list',
      label: 'pages_show_list',
      why: 'Find the Pages you manage.',
      need: 'required',
    },
    {
      id: 'pages_manage_posts',
      label: 'pages_manage_posts',
      why: 'Publish posts to your Page.',
      need: 'required',
    },
    {
      id: 'pages_read_engagement',
      label: 'pages_read_engagement',
      why: "Read your Page's own posts. Facebook needs it for publishing too.",
      need: 'required',
    },
    {
      id: 'pages_read_user_content',
      label: 'pages_read_user_content',
      why: "Read people's comments for the inbox.",
      need: 'optional',
      feature: 'inbox',
    },
    {
      id: 'pages_manage_engagement',
      label: 'pages_manage_engagement',
      why: 'Reply to comments from the inbox.',
      need: 'optional',
      feature: 'inbox',
    },
    {
      id: 'read_insights',
      label: 'read_insights',
      why: 'Reach and clicks for analytics.',
      need: 'optional',
      feature: 'analytics',
    },
  ],
  guide: ({ callbackUrl, scopes }) => [
    {
      title: 'Create a Meta app',
      text: "Open My Apps, then Create app. Pick the use case Manage everything on your Page. You don't need a business portfolio for your own Page: choose I don't want to connect a business portfolio yet.",
      link: {
        href: 'https://developers.facebook.com/apps/',
        label: 'Open Meta for Developers',
      },
    },
    {
      title: 'Add Facebook Login for Business',
      text: 'In the app, open Facebook Login for Business, then Settings. Paste this under Valid OAuth Redirect URIs, then save.',
      copy: { label: 'Valid OAuth Redirect URI', value: callbackUrl },
    },
    {
      title: 'Choose the permissions',
      text: `In the use case choose Customize and add these: ${scopes.join(', ')}. Optional ones follow the switches in Wingpost, so turn off what you will not use.`,
    },
    {
      title: 'Copy the App ID and App secret',
      text: 'Open App settings, then Basic, and copy both (click Show for the secret). Leave the app in development mode: you are its only user, so it needs no App Review. Then paste both under Paste your keys.',
    },
  ],
  granted: (ctx) => (ctx.token as Token | undefined)?.granted,
  oauth: true,
  threads: false,
  firstComment: true,
  media: { maxImages: 10, video: true },

  authorizeUrl(ctx, redirectUri, state) {
    if (!ctx.keys.appId) throw new Error('Add the App ID first')
    const u = new URL(`https://www.facebook.com/${V}/dialog/oauth`)
    u.searchParams.set('client_id', ctx.keys.appId.trim())
    u.searchParams.set('redirect_uri', redirectUri)
    u.searchParams.set('state', state)
    u.searchParams.set('scope', ctx.scopes.join(','))
    u.searchParams.set('response_type', 'code')
    return u.toString()
  },

  async callback(ctx, params, redirectUri) {
    if (params.get('error'))
      throw new Error(params.get('error_description') ?? params.get('error')!)
    const code = params.get('code')
    if (!code) throw new Error('Facebook did not return a code')
    const id = ctx.keys.appId.trim(),
      secret = ctx.keys.appSecret.trim()
    const short = await jsonOrThrow(
      await ctx.fetch(
        `${GRAPH}/oauth/access_token?${new URLSearchParams({ client_id: id, client_secret: secret, redirect_uri: redirectUri, code })}`,
      ),
      'Facebook token exchange',
    )
    const long = await jsonOrThrow(
      await ctx.fetch(
        `${GRAPH}/oauth/access_token?${new URLSearchParams({ grant_type: 'fb_exchange_token', client_id: id, client_secret: secret, fb_exchange_token: short.access_token })}`,
      ),
      'Facebook long-lived token',
    )
    const pages = await graph(ctx, 'me/accounts', {
      token: long.access_token,
      params: { fields: 'id,name,access_token' },
    })
    const list = pages.data ?? []
    if (!list.length)
      throw new Error(
        'This Facebook account does not manage any Pages, or you did not grant access to one.',
      )
    // Keep the Page chosen before, when signing in again.
    const want = (ctx.token as Token | undefined)?.pageId
    const p = list.find((x: any) => x.id === want) ?? list[0]
    // What the user actually allowed: the dialog lets them untick permissions.
    const perms = await graph(ctx, 'me/permissions', { token: long.access_token }).catch(() => null)
    const granted = perms?.data
      ? perms.data
          .filter((x: any) => x.status === 'granted')
          .map((x: any) => x.permission as string)
      : undefined
    const token: Token = {
      userToken: long.access_token,
      pageId: p.id,
      pageName: p.name,
      pageToken: p.access_token,
      pages: list.map((x: any) => ({ id: x.id, name: x.name })),
      granted,
    }
    ctx.saveToken(token)
    return { id: p.id, name: p.name }
  },

  choices(ctx) {
    const t = ctx.token as Token | undefined
    return t?.pages && t.pages.length > 1 ? t.pages : []
  },

  async choose(ctx, id) {
    const t = page(ctx)
    // Page tokens are not stored for Pages not in use: ask Facebook for this one's now.
    const pages = await graph(ctx, 'me/accounts', {
      token: t.userToken,
      params: { fields: 'id,name,access_token' },
    })
    const list = pages.data ?? []
    const p = list.find((x: any) => x.id === id)
    if (!p)
      throw new Error(
        'This Page is no longer available to your Facebook account. Reconnect Facebook to see your Pages.',
      )
    ctx.saveToken({
      ...t,
      pageId: p.id,
      pageName: p.name,
      pageToken: p.access_token,
      pages: list.map((x: any) => ({ id: x.id, name: x.name })),
    })
    return { id: p.id, name: p.name }
  },

  async test(ctx) {
    const t = page(ctx)
    const r = await graph(ctx, t.pageId, { params: { fields: 'id,name,username' } })
    return { id: r.id, name: r.name, handle: r.username ? '@' + r.username : undefined }
  },

  async publish(ctx, parts, firstComment, progress) {
    const t = page(ctx)
    const text = parts
      .map((p) => p.text)
      .filter(Boolean)
      .join('\n\n')
    const media = parts.flatMap((p) => p.media)
    let postId = progress.done[0]
    // Item 0 is the post, item 1 the first comment.
    if (!postId)
      postId = await (async () => {
        const video = media.find((m) => m.kind === 'video')
        if (video) {
          const fd = new FormData()
          fd.set('source', video.file, video.name)
          fd.set('description', text)
          progress.sending(0)
          const r = await graph(ctx, `https://graph-video.facebook.com/${V}/${t.pageId}/videos`, {
            form: fd,
          })
          return `${t.pageId}_${r.id}`
        }
        if (media.length) {
          // Photos go up unpublished, then one feed post carries them: one path for one image or ten,
          // and the post id is always a feed post (a published photo's id is not).
          const ids: string[] = []
          for (const m of media.slice(0, 10)) ids.push(await uploadPhoto(ctx, t.pageId, m))
          const params: Record<string, string> = { message: text }
          ids.forEach(
            (id, i) => (params[`attached_media[${i}]`] = JSON.stringify({ media_fbid: id })),
          )
          progress.sending(0)
          return (await graph(ctx, `${t.pageId}/feed`, { method: 'POST', params })).id as string
        }
        progress.sending(0)
        return (await graph(ctx, `${t.pageId}/feed`, { method: 'POST', params: { message: text } }))
          .id as string
      })()
    if (!progress.done[0]) progress.created(0, postId)
    if (firstComment && !progress.done[1]) {
      progress.sending(1)
      progress.created(
        1,
        (
          await graph(ctx, `${postId}/comments`, {
            method: 'POST',
            params: { message: firstComment },
          })
        ).id,
      )
    }
    const [pg, pid] = postId.includes('_') ? postId.split('_') : [t.pageId, postId]
    return { id: postId, url: `https://www.facebook.com/${pg}/posts/${pid}` }
  },

  async fetchReplies(ctx, since) {
    const t = page(ctx)
    // The 25 newest posts, whatever their age (`since` would filter posts, not comments),
    // with their newest comments first so a busy post is not cut off at the oldest ones.
    const r = await graph(ctx, `${t.pageId}/feed`, {
      params: {
        fields:
          'id,message,comments.order(reverse_chronological).limit(100){id,from,message,created_time}',
        limit: '25',
      },
    })
    const out: RemoteReply[] = []
    for (const post of r.data ?? []) {
      for (const c of post.comments?.data ?? []) {
        const at = new Date(c.created_time)
        if (at < since || c.from?.id === t.pageId) continue
        out.push({
          remoteId: c.id,
          threadKey: `facebook:${c.from?.id ?? c.id}:${post.id}`,
          postRemoteId: post.id,
          authorName: c.from?.name ?? 'Facebook user',
          text: c.message ?? '',
          createdAt: at,
          replyRef: c.id,
        })
      }
    }
    return out
  },

  async reply(ctx, replyRef, text) {
    const r = await graph(ctx, `${replyRef}/comments`, {
      method: 'POST',
      params: { message: text },
    })
    return { id: r.id }
  },

  async metrics(ctx, ids) {
    const out: Record<string, Metrics> = {}
    for (const id of ids) {
      try {
        const r = await graph(ctx, id, {
          params: {
            fields:
              'reactions.summary(total_count),comments.summary(total_count),shares,insights.metric(post_impressions,post_clicks)',
          },
        })
        const ins = Object.fromEntries(
          (r.insights?.data ?? []).map((m: any) => [m.name, m.values?.[0]?.value ?? 0]),
        )
        out[id] = {
          impressions: ins.post_impressions ?? 0,
          likes: r.reactions?.summary?.total_count ?? 0,
          reposts: r.shares?.count ?? 0,
          replies: r.comments?.summary?.total_count ?? 0,
          clicks: ins.post_clicks ?? 0,
        }
      } catch (e: any) {
        // A deleted post only skips that post; a lost login or a rate limit stops the sync.
        if (e instanceof AuthExpiredError || e?.status === 429) throw e
        ctx.log('facebook metrics', e)
      }
    }
    return out
  },
}
