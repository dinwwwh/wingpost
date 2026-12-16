import { graphJson, NotThere, stillThere } from './meta'
import {
  ApiError,
  fewAtATime,
  jsonOrThrow,
  type MediaFile,
  type Metrics,
  named,
  PartGoneError,
  PartlyRead,
  type Platform,
  type PlatformCtx,
  type RemoteReply,
  REPLY_PAGES,
  SetupError,
  signInRefused,
} from './types'

// Each Graph version works for about two years: v25.0 until July 2028.
const V = 'v25.0'
export const GRAPH = `https://graph.facebook.com/${V}`

type Token = {
  userToken: string
  pageId: string
  pageName: string
  pageToken: string
  pages?: { id: string; name: string }[]
  granted?: string[]
}

/**
 * The Pages this login manages, with their tokens: every one, past Facebook's first page of 25.
 * `fields`: what to read of each.
 */
export async function pagesOf(
  ctx: PlatformCtx,
  userToken: string,
  fields = 'id,name,username,access_token,picture{url}',
): Promise<any[]> {
  const all: any[] = []
  let after: string | undefined
  for (let i = 0; i < 20; i++) {
    const r = await graph(ctx, 'me/accounts', {
      token: userToken,
      params: {
        fields,
        limit: '100',
        ...(after && { after }),
      },
    })
    all.push(...(r.data ?? []))
    const next = r.paging?.next ? r.paging?.cursors?.after : undefined
    if (!next || next === after) break
    after = next
  }
  return all
}
/** The token fields for posting as Page `p`, and the Pages to choose from. */
const onPage = (p: any, list: any[]) => ({
  pageId: p.id as string,
  pageName: p.name as string,
  pageToken: p.access_token as string,
  pages: list.map((x) => ({ id: x.id as string, name: x.name as string })),
})

/** A Page as the channel shows it: the same whether it was signed in, picked or tested. */
const asAccount = (p: any) => ({
  id: p.id as string,
  name: p.name as string,
  handle: p.username ? `@${p.username}` : undefined,
  picture: p.picture?.data?.url as string | undefined,
})

function page(ctx: PlatformCtx): Token {
  const t = ctx.token as Token | undefined
  if (!t?.pageToken) throw new SetupError('Connect your Facebook Page first')
  return t
}

async function graph(
  ctx: PlatformCtx,
  path: string,
  opts: {
    method?: string
    params?: Record<string, string>
    form?: FormData
    token?: string
    /** What the call does, in an error ("Facebook upload of beach.png failed"). */
    what?: string
  } = {},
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
  return graphJson(res, opts.what ?? 'Facebook', 'The Facebook token expired. Reconnect Facebook.')
}

async function uploadPhoto(ctx: PlatformCtx, pageId: string, m: MediaFile): Promise<string> {
  const fd = new FormData()
  fd.set('source', named(m))
  fd.set('published', 'false')
  if (m.alt) fd.set('alt_text_custom', m.alt)
  return (await graph(ctx, `${pageId}/photos`, { form: fd, what: `Facebook upload of ${m.name}` }))
    .id
}

/** Where to sign in with Facebook, asking for `ctx.scopes`. */
export async function facebookAuthorize(ctx: PlatformCtx, redirectUri: string, state: string) {
  if (!ctx.keys.appId) throw new SetupError('Add the App ID first')
  const u = new URL(`https://www.facebook.com/${V}/dialog/oauth`)
  u.searchParams.set('client_id', ctx.keys.appId.trim())
  u.searchParams.set('redirect_uri', redirectUri)
  u.searchParams.set('state', state)
  u.searchParams.set('scope', ctx.scopes.join(','))
  u.searchParams.set('response_type', 'code')
  return { url: u.toString() }
}

/** Trades the sign-in's code for a 60-day user token, and says what the person allowed. */
export async function facebookSignIn(
  ctx: PlatformCtx,
  params: URLSearchParams,
  redirectUri: string,
): Promise<{ userToken: string; granted?: string[] }> {
  signInRefused(params, 'Facebook')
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
  if (!long.access_token) throw new Error('Facebook did not send a sign-in token. Try again.')
  // What the user actually allowed: the dialog lets them untick permissions.
  const perms = await graph(ctx, 'me/permissions', { token: long.access_token }).catch(() => null)
  const granted = perms?.data
    ? perms.data.filter((x: any) => x.status === 'granted').map((x: any) => x.permission as string)
    : undefined
  return { userToken: long.access_token, granted }
}

export const facebook: Platform = {
  id: 'facebook',
  name: 'Facebook',
  short: 'f',
  limit: 63206,
  docs: 'https://developers.facebook.com/apps',
  about: 'Publish to a Facebook Page you manage.',
  hint: 'Create a Business app in Meta for Developers and add Facebook Login for Business. Wingpost asks for the permissions below when you connect; you only need the required ones to post.',
  fields: [
    { key: 'appId', label: 'App ID', placeholder: '1234567890', secret: false, app: true },
    { key: 'appSecret', label: 'App secret', secret: true, app: true },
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
      why: 'Post thread parts and the first comment, and answer comments.',
      need: 'required',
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
  httpsCallback: true,
  threads: 'comments',
  commentLimit: 8000,
  firstComment: true,
  // Page photos: JPEG, PNG or GIF (shown still), up to 10 MB.
  media: {
    maxImages: 10,
    imageTypes: ['image/jpeg', 'image/png', 'image/gif'],
    maxImageBytes: 10_000_000,
  },

  authorize: facebookAuthorize,

  async callback(ctx, params, redirectUri) {
    const { userToken, granted } = await facebookSignIn(ctx, params, redirectUri)
    const list = await pagesOf(ctx, userToken)
    if (!list.length)
      throw new Error(
        'This Facebook account does not manage any Pages, or you did not grant access to one.',
      )
    // Keep the Page chosen before, when signing in again: never post as another one unasked.
    const was = ctx.token as Token | undefined
    const p = was?.pageId ? list.find((x: any) => x.id === was.pageId) : list[0]
    if (!p)
      throw new Error(
        `This Facebook sign-in does not include the Page ${was!.pageName ?? was!.pageId}. Connect again and tick it.`,
      )
    ctx.saveToken({ userToken, ...onPage(p, list), granted } satisfies Token)
    return asAccount(p)
  },

  choices(ctx) {
    const t = ctx.token as Token | undefined
    return t?.pages && t.pages.length > 1 ? t.pages : []
  },

  async choose(ctx, id) {
    const t = page(ctx)
    // Page tokens are not stored for Pages not in use: ask Facebook for this one's now.
    const list = await pagesOf(ctx, t.userToken)
    const p = list.find((x) => x.id === id)
    if (!p)
      throw new Error(
        'This Page is no longer available to your Facebook account. Reconnect Facebook to see your Pages.',
      )
    ctx.saveToken({ ...t, ...onPage(p, list) })
    return asAccount(p)
  },

  async test(ctx) {
    const t = page(ctx)
    return asAccount(
      await graph(ctx, t.pageId, { params: { fields: 'id,name,username,picture{url}' } }),
    )
  },

  async publish(ctx, parts, progress) {
    const t = page(ctx)
    const { text, media } = parts[0]
    // Item 0 is the post; each thread post, then the first comment, is a comment under it.
    let postId = progress.done[0]
    if (!postId) {
      const video = media.find((m) => m.kind === 'video')
      if (video) {
        const fd = new FormData()
        fd.set('source', named(video))
        fd.set('description', text)
        progress.sending(0)
        const url = `https://graph-video.facebook.com/${V}/${t.pageId}/videos`
        postId = `${t.pageId}_${(await graph(ctx, url, { form: fd })).id}`
      } else {
        // Photos go up unpublished, then one feed post carries them: one path for one image or ten,
        // and the post id is always a feed post (a published photo's id is not).
        const ids = await Promise.all(
          media.slice(0, this.media.maxImages).map((m) => uploadPhoto(ctx, t.pageId, m)),
        )
        const params: Record<string, string> = { message: text }
        for (const [i, id] of ids.entries())
          params[`attached_media[${i}]`] = JSON.stringify({ media_fbid: id })
        progress.sending(0)
        postId = (await graph(ctx, `${t.pageId}/feed`, { method: 'POST', params })).id as string
      }
      progress.created(0, postId)
    }
    for (const [i, part] of parts.entries()) {
      if (!i || progress.done[i]) continue
      progress.sending(i)
      const params = { message: part.text }
      const r = await graph(ctx, `${postId}/comments`, { method: 'POST', params }).catch((e) => {
        // The post they go under was deleted on Facebook: every try would fail the same way.
        if (e instanceof NotThere)
          throw new PartGoneError(
            'The post was deleted on Facebook, so the rest has nothing to go under. Take Facebook off this post, or delete the post.',
          )
        throw e
      })
      progress.created(i, r.id)
    }
    const [pg, pid] = postId.includes('_') ? postId.split('_') : [t.pageId, postId]
    return { id: postId, url: `https://www.facebook.com/${pg}/posts/${pid}` }
  },

  async remove(ctx, { id, i }) {
    // Its comments (the thread, the first comment) go with the post.
    if (i) return
    await graph(ctx, id, { method: 'DELETE', what: 'Facebook delete' }).catch(async (e) => {
      if (!(e instanceof NotThere)) throw e
      // Facebook says the same for a post deleted already and for one this login may not delete:
      // only one it cannot find either is gone.
      if (await stillThere(graph(ctx, id, { params: { fields: 'id' } })))
        throw new ApiError(
          'Facebook would not delete the post. Check that Wingpost may still manage your Page, or delete it on Facebook.',
          403,
        )
    })
  },

  async fetchReplies(ctx, since) {
    const t = page(ctx)
    // The 25 newest posts, whatever their age (`since` would filter posts, not comments),
    // with their newest comments first so a busy post is not cut off at the oldest ones, and
    // replies under comments too (`stream`), so an answer to your reply arrives.
    const comments = 'filter(stream).order(reverse_chronological).limit(100)'
    const fields = 'id,from,message,created_time,parent{id}'
    const r = await graph(ctx, `${t.pageId}/feed`, {
      params: { fields: `id,message,comments.${comments}{${fields}}`, limit: '25' },
    })
    const out: RemoteReply[] = []
    for (const post of r.data ?? []) {
      // More than a page since the last check (a giveaway, a day offline): read on, newest first,
      // until a page reaches back past `since`, or the rest would never arrive.
      const list: any[] = [...(post.comments?.data ?? [])]
      let next = post.comments?.paging?.next && post.comments.paging.cursors?.after
      for (let n = 1; next && n < REPLY_PAGES; n++) {
        if (!list.length || new Date(list.at(-1).created_time) < since) break
        const more = await graph(ctx, `${post.id}/comments`, {
          params: {
            filter: 'stream',
            order: 'reverse_chronological',
            limit: '100',
            fields,
            after: next,
          },
        })
        list.push(...(more.data ?? []))
        const after = more.data?.length && more.paging?.next && more.paging.cursors?.after
        // The same cursor again would read the same page over and over.
        next = after !== next && after
      }
      for (const c of list) {
        const at = new Date(c.created_time)
        if (at < since || c.from?.id === t.pageId) continue
        out.push({
          remoteId: c.id,
          threadKey: `facebook:${c.from?.id ?? c.id}:${post.id}`,
          postRemoteId: post.id,
          authorName: c.from?.name ?? 'Facebook user',
          text: c.message ?? '',
          createdAt: at,
          // Facebook threads one level deep: an answer to a reply goes under its comment.
          replyRef: c.parent?.id ?? c.id,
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
    // A few at a time: one by one, a few hundred posts take minutes.
    await fewAtATime(ids, async (id) => {
      try {
        const r = await graph(ctx, id, {
          params: {
            fields:
              'reactions.summary(total_count),comments.summary(total_count),shares,insights.metric(post_media_view,post_clicks)',
          },
        })
        const ins = Object.fromEntries(
          (r.insights?.data ?? []).map((m: any) => [m.name, m.values?.[0]?.value ?? 0]),
        )
        out[id] = {
          // Views: Meta retired post_impressions in November 2025, and asking for it fails the call.
          impressions: ins.post_media_view ?? 0,
          likes: r.reactions?.summary?.total_count ?? 0,
          reposts: r.shares?.count ?? 0,
          replies: r.comments?.summary?.total_count ?? 0,
          clicks: ins.post_clicks ?? 0,
        }
      } catch (e) {
        // A post deleted on Meta only skips that post. Anything else (a retired metric, a
        // permission taken away, a lost login, a rate limit) stops the read and is shown: never
        // zeros that look fresh.
        if (!(e instanceof NotThere)) throw e
        ctx.log('facebook metrics', e)
      }
    }).catch((e) => {
      throw new PartlyRead(out, e)
    })
    return out
  },
}
