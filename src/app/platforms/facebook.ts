import { BRAND } from '../../brand'
import { errMsg } from '../../core/errors'
import { BACKGROUNDS } from '../backgrounds'
import { firstLink } from './count'
import {
  andTags,
  asMetaApp,
  asTester,
  claimed,
  CLAIMS,
  graphJson,
  insights,
  lostStory,
  metaDelete,
  metricsOf,
  NoInsights,
  NotThere,
  pagesTo,
  SHOWS,
  taggedYou,
  tagsFrom,
  watching,
} from './meta'
import {
  among,
  answersTo,
  ApiError,
  type FileThere,
  jsonOrThrow,
  type KeyField,
  type MediaFile,
  must,
  named,
  NO_SUBTITLES,
  type OnAccount,
  PartGoneError,
  type Place,
  type Platform,
  type PlatformCtx,
  pollWait,
  type Progress,
  type PublishPart,
  type PublishResult,
  refuseWrongApp,
  type RemoteReply,
  REPLY_PAGES,
  type ReplyFile,
  SetupError,
  signInRefused,
  tokenOrThrow,
  toRead,
  uploadEach,
} from './types'

// Each Graph version works for about two years: v25.0 until July 2028.
const V = 'v25.0'
export const GRAPH = `https://graph.facebook.com/${V}`
// The first version with the AI label.
const GRAPH_27 = 'https://graph.facebook.com/v27.0'
const EXPIRED = 'The Facebook token expired. Reconnect Facebook.'

type Token = {
  userToken: string
  pageId: string
  pageName: string
  pageToken: string
  pages?: { id: string; name: string }[]
  granted?: string[]
  endsAt?: number
}

/** Where a newer Meta app keeps the permissions to ask for, as it refuses them in the sign-in's link. */
export const CONFIG_FIELD: KeyField = {
  key: 'configId',
  label: 'Configuration ID (if your app has one)',
  placeholder: '1234567890',
  secret: false,
  app: true,
  optional: true,
}
const configOf = (ctx: PlatformCtx) => ctx.keys.configId?.trim()

/** What a role on a Page lets someone do there: one of these to post. Older and newer Pages name them apart. */
const POSTS = /CREATE_CONTENT$|FULL_CONTROL$|MANAGE$/

/**
 * The Pages this login can post on, with their tokens: every one, past Facebook's first page of 25.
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
        fields: `${fields},tasks`,
        limit: '100',
        ...(after && { after }),
      },
    })
    // Someone who only looks at a Page's numbers or runs its ads has it in the list too.
    all.push(
      ...(r.data ?? []).filter(
        (p: { tasks?: string[] }) => !p.tasks?.length || p.tasks.some((t) => POSTS.test(t)),
      ),
    )
    const next = r.paging?.next ? r.paging?.cursors?.after : undefined
    if (!next || next === after) break
    after = next
  }
  return all
}
/** The token fields for posting as Page `p`, and the Pages to choose from. */
/** The place a Page is: Meta takes only one with an address as a place. */
export const placeAt = (p: any): Place | null =>
  p?.location?.latitude != null
    ? { id: p.id, name: [p.name, p.location.city].filter(Boolean).join(', ') }
    : null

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

export async function graph(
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
  const read = graphJson(
    res,
    opts.what ?? 'Facebook',
    EXPIRED,
    method === 'POST' && SHOWS.test(path),
  )
  // The Page itself, not a post on it: Meta's words for it are "Unsupported post request".
  const t = ctx.token as Token | undefined
  if (!t?.pageId || path.split('/')[0] !== t.pageId) return read
  return read.catch((e) => {
    throw e instanceof NotThere ? new ApiError(noPage(t), e.status) : e
  })
}

const noPage = (t: Token) =>
  `Facebook does not let Wingpost use the Page ${t.pageName}. It may be deleted or not published, or you may have no role on it any more. Look at the Page on Facebook, then reconnect Facebook.`

async function uploadPhoto(ctx: PlatformCtx, pageId: string, m: MediaFile): Promise<string> {
  const fd = new FormData()
  fd.set('source', named(m))
  fd.set('published', 'false')
  if (m.alt) fd.set('alt_text_custom', m.alt)
  const what = `Facebook upload of ${m.name}`
  return must((await graph(ctx, `${pageId}/photos`, { form: fd, what })).id, what)
}

/**
 * Waits until Facebook has processed a video sent to a Page: the id of the post it is in. Facebook
 * takes any file at first; one it cannot use never shows, and only its status says so.
 */
async function processed(ctx: PlatformCtx, id: string, file: string): Promise<string | undefined> {
  let post: string | undefined
  let missed = 0
  // About 3 minutes: a long video still processing then is out all the same.
  for (let n = 0; n < 38; n++) {
    await pollWait(ctx, n)
    const v = await graph(ctx, id, { params: { fields: 'status,post_id' } }).catch(() => null)
    post = v?.post_id ?? post
    const phases = [v?.status?.uploading_phase, v?.status?.processing_phase]
    const state = v?.status?.video_status
    if (state === 'upload_failed')
      throw new ApiError(`Facebook lost ${file} on the way. Try again.`, 400)
    if (state === 'error' || phases.some((p) => p?.status === 'error')) {
      const why = phases.flatMap((p) => [p?.error, ...(p?.errors ?? [])]).find((e) => e?.message)
      throw new ApiError(
        `Facebook could not process ${file}: ${why?.message ?? 'save it again as MP4 (H.264) and replace it.'}`,
        400,
      )
    }
    // Not told now and then: the id is worth asking again for.
    if (state === 'ready' || (!state && ++missed > 3)) break
  }
  return post
}

/** Labels a post as made with AI: Facebook takes that only for a post already out. */
async function labelAi(ctx: PlatformCtx, id: string, progress: Progress) {
  const label = () =>
    graph(ctx, `${GRAPH_27}/${id}`, { method: 'POST', params: { is_ai_generated: 'true' } })
  try {
    await label().catch(() => pollWait(ctx, 1).then(label))
  } catch (e) {
    ctx.log('facebook ai label', e)
    progress.created(0, id, 'The “made with AI” label was left off. Add it on Facebook.')
  }
}

/** Gives a video its subtitles: Facebook takes them only for one it has. */
async function addSubtitles(
  ctx: PlatformCtx,
  { lang, srt }: NonNullable<MediaFile['subtitles']>,
  videoId: string,
  postId: string,
  progress: Progress,
) {
  // Facebook names a language with a country: the one with most speakers, but for these.
  const own = { ar: 'ar_AR', bn: 'bn_IN' }[lang]
  const locale = own ?? `${lang}_${new Intl.Locale(lang).maximize().region}`
  const fd = new FormData()
  fd.set('captions_file', new Blob([srt]), `subtitles.${locale}.srt`)
  fd.set('default_locale', locale)
  await graph(ctx, `${videoId}/captions`, { form: fd }).catch((e) => {
    ctx.log('facebook subtitles', errMsg(e))
    progress.created(0, postId, `${NO_SUBTITLES} Add them on Facebook.`)
  })
}

/** Posts each photo or video as a story of the Page: the file first, then the story that shows it. */
async function postStory(
  ctx: PlatformCtx,
  t: Token,
  parts: PublishPart[],
  progress: Progress,
): Promise<PublishResult> {
  const { done } = progress
  for (const [i, { media, ai }] of parts.entries()) {
    if (done[i]) continue
    const [m] = media
    let id: string
    const send = (path: string, params: Record<string, string>) =>
      graph(ctx, `${t.pageId}/${path}`, { method: 'POST', params, what: 'Facebook story' })
    if (m.kind === 'image') {
      const photo = await uploadPhoto(ctx, t.pageId, m)
      progress.sending(i)
      id = (await send('photo_stories', { photo_id: photo })).post_id
    } else {
      const up = await send('video_stories', { upload_phase: 'start' })
      await graphJson(
        await ctx.fetch(up.upload_url, {
          method: 'POST',
          headers: {
            authorization: `OAuth ${t.pageToken}`,
            offset: '0',
            file_size: String(m.file.size),
          },
          body: m.file,
        }),
        `Facebook upload of ${m.name}`,
        EXPIRED,
      )
      progress.sending(i)
      const r = await send('video_stories', {
        upload_phase: 'finish',
        video_id: up.video_id,
        ...(ai && { is_ai_generated: 'true' }),
      })
      id = (await processed(ctx, up.video_id, m.name)) ?? r.post_id
    }
    progress.created(i, id)
  }
  return { id: done[0], url: `https://www.facebook.com/stories/${t.pageId}` }
}

/**
 * Has Facebook read the page a text links to. It shows the first post with a new page (say an
 * article out today) without its picture otherwise. Never stops a post.
 */
async function readLink(ctx: PlatformCtx, text: string): Promise<string | undefined> {
  const id = firstLink(text, true)
  if (id)
    await graph(ctx, '', { method: 'POST', params: { id, scrape: 'true' } }).catch((e) =>
      ctx.log('link', errMsg(e)),
    )
  return id
}

/** Lets an app like comments on Instagram, since April 2026. */
export const LIKES = 'instagram_manage_engagement'

/** What its sign-in page may say, and what to do then. */
export const STUCK =
  '“URL Blocked”: the Callback URL is missing in the app under Facebook Login for Business, Settings, Valid OAuth Redirect URIs. “Invalid Scopes”, or “needs at least one supported permission”: a permission is not added yet, to the use case and to the configuration, if you use one. “App not active”: sign in as someone with a role in the app, or publish it.'
const KEYS = 'App ID or App secret. Copy both again from App settings, then Basic.'

/** Where to sign in with Facebook, asking for `ctx.scopes`. */
export async function facebookAuthorize(ctx: PlatformCtx, redirectUri: string, state: string) {
  if (!ctx.keys.appId) throw new SetupError('Add the App ID first')
  await refuseWrongApp(asMetaApp(ctx, GRAPH), 'Facebook', KEYS)
  const u = new URL(`https://www.facebook.com/${V}/dialog/oauth`)
  u.searchParams.set('client_id', ctx.keys.appId.trim())
  u.searchParams.set('redirect_uri', redirectUri)
  u.searchParams.set('state', state)
  const config = configOf(ctx)
  if (config) u.searchParams.set('config_id', config)
  // An app from before configurations may lack the one for likes, and then could not sign in at all.
  else u.searchParams.set('scope', ctx.scopes.filter((x) => x !== LIKES).join(','))
  u.searchParams.set('response_type', 'code')
  // Without this, Facebook never asks again for a permission that was turned down once.
  u.searchParams.set('auth_type', 'rerequest')
  return u.toString()
}

/** What a sign-in gave: its token, and what the person allowed. */
export type SignedIn = {
  userToken: string
  granted?: string[]
  /** The Instagram accounts the token names, when it does. */
  instagram?: string[]
  /** When the token runs out, if it does and cannot be renewed. */
  endsAt?: number
}

/** Trades the sign-in's code for a token that lasts, and says what the person allowed. */
export async function facebookSignIn(
  ctx: PlatformCtx,
  params: URLSearchParams,
  redirectUri: string,
): Promise<SignedIn> {
  signInRefused(params, 'Facebook')
  const code = params.get('code')
  if (!code) throw new Error('Facebook did not return a code')
  const id = ctx.keys.appId.trim(),
    secret = ctx.keys.appSecret.trim()
  const short = await tokenOrThrow(
    await ctx.fetch(
      `${GRAPH}/oauth/access_token?${new URLSearchParams({ client_id: id, client_secret: secret, redirect_uri: redirectUri, code })}`,
    ),
    'Facebook',
    KEYS,
  )
  if (configOf(ctx)) {
    const { data } = await graph(ctx, 'debug_token', {
      token: `${id}|${secret}`,
      params: { input_token: short.access_token },
    })
    // A configuration gives the business's own token as a rule: it lasts as long as was set there.
    if (data?.type === 'SYSTEM_USER' || data?.expires_at === 0) {
      const each: { scope: string; target_ids?: string[] }[] = data.granular_scopes ?? []
      const granted = [...new Set([...(data.scopes ?? []), ...each.map((x) => x.scope)])]
      return {
        userToken: short.access_token,
        granted: granted.length ? granted : undefined,
        instagram: each.find((x) => x.scope === 'instagram_basic')?.target_ids,
        endsAt: data.expires_at ? data.expires_at * 1000 : undefined,
      }
    }
  }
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

/**
 * When Meta stops letting the app reach what is the person's own: 90 days after they last signed in
 * here, though the token still works. A Page is not theirs in that sense, their Instagram is.
 */
export async function dataEnds(ctx: PlatformCtx, userToken: string): Promise<number | undefined> {
  const { data } = await graph(ctx, 'debug_token', {
    token: `${ctx.keys.appId.trim()}|${ctx.keys.appSecret.trim()}`,
    params: { input_token: userToken },
  }).catch(() => ({ data: null }))
  return data?.data_access_expires_at ? data.data_access_expires_at * 1000 : undefined
}

export function signInEnds(ctx: PlatformCtx) {
  const at = (ctx.token as SignedIn | undefined)?.endsAt
  return at ? new Date(at) : undefined
}

/** The photo, sticker, GIF or video in a comment. A link is one too, but its words have it already. */
function filesOf(a?: { type?: string; media?: { image?: { src?: string } } }): ReplyFile[] {
  const kind =
    a?.type === 'photo' || a?.type === 'sticker'
      ? 'photo'
      : a?.type?.startsWith('animated_image')
        ? 'gif'
        : a?.type === 'video_inline' || a?.type === 'video'
          ? 'video'
          : undefined
  return kind ? [{ kind, picture: a?.media?.image?.src }] : []
}

export const FEW_LIKES = 'Facebook counts views only on a Page with 100 likes or more'

/** How often to look under each photo, as every one counts as a question to Facebook. */
const PHOTOS_MS = 60 * 60_000

/**
 * The newest photos that share a post with others: what people say under one of them is not among
 * the comments of the post.
 */
async function photosOfAlbums(ctx: PlatformCtx) {
  const fields = 'id,attachments{subattachments.limit(50){media_type,target{id}}}'
  const { data = [] } = await graph(ctx, `${page(ctx).pageId}/feed`, {
    params: { fields, limit: '25' },
  })
  const photos: { id: string; on: string }[] = data.flatMap((post: any) =>
    (post.attachments?.data ?? [])
      .flatMap((a: any) => a.subattachments?.data ?? [])
      .filter((x: any) => x.media_type === 'photo' && x.target?.id)
      .map((x: any) => ({ id: x.target.id, on: post.id })),
  )
  return photos.slice(0, 50)
}

/** What people say under the posts of the Page. */
async function comments(ctx: PlatformCtx, since: Date): Promise<RemoteReply[]> {
  const t = page(ctx)
  const fields =
    'id,from,message,created_time,parent{id},is_hidden,permalink_url,attachment{type,media}'
  const feed = async (fields: string, limit: string): Promise<any[]> =>
    (await graph(ctx, `${t.pageId}/feed`, { params: { fields, limit } })).data ?? []
  // The 25 newest posts, whatever their age (`since` would filter posts, not comments),
  // with their newest comments first so a busy post is not cut off at the oldest ones, and
  // replies under comments too (`stream`), so an answer to your reply arrives.
  const newest = 'comments.filter(stream).order(reverse_chronological).limit(100)'
  const posts = await feed(`id,${newest}{${fields}}`, '25')
  // Older ones once their count of comments has gone up. Should Meta find that count too much to
  // ask of a large Page, the newest still arrive, and the older ones are read from the last count.
  const memo = ctx.memo.get<{ at?: number; counts?: Record<string, number>; photosAt?: number }>()
  const now = Date.now()
  const all =
    posts.length < 25
      ? []
      : await feed('id,comments.filter(stream).limit(0).summary(total_count)', '100').catch((e) =>
          ctx.log('comments on older posts', errMsg(e)),
        )
  const count = (x: any): number => x.comments?.summary?.total_count ?? 0
  const older = (all ?? []).filter((x) => !posts.some((p) => p.id === x.id))
  const sinceCount = new Date(Math.min(+since, (memo?.at ?? Infinity) - 10 * 60_000))
  for (const { id } of toRead(older, 0, count, memo?.counts)) posts.push({ id, since: sinceCount })
  let photosAt = memo?.photosAt
  if (now - (photosAt ?? 0) >= PHOTOS_MS)
    try {
      const photos = await photosOfAlbums(ctx)
      const said = photos.length
        ? await graph(ctx, '', {
            params: { ids: photos.map((x) => x.id).join(), fields: `${newest}{${fields}}` },
          })
        : {}
      const from = new Date(Math.min(+since, (photosAt ?? Infinity) - 10 * 60_000))
      for (const { id, on } of photos)
        if (said[id]?.comments) posts.push({ id, on, since: from, comments: said[id].comments })
      photosAt = now
    } catch (e) {
      ctx.log('comments on photos', errMsg(e))
    }
  const out: RemoteReply[] = []
  for (const post of posts) {
    const from: Date = post.since ?? since
    const on: string = post.on ?? post.id
    const read = (after?: string) =>
      graph(ctx, `${post.id}/comments`, {
        params: {
          filter: 'stream',
          order: 'reverse_chronological',
          limit: '100',
          fields,
          ...(after && { after }),
        },
      })
    // More than a page since the last check (a giveaway, a day offline): read on, newest first,
    // until a page reaches back past `from`, or the rest would never arrive.
    const first = post.since && !post.comments ? await read() : post.comments
    const list: any[] = [...(first?.data ?? [])]
    let next = first?.paging?.next && first.paging.cursors?.after
    for (let n = 1; next && n < REPLY_PAGES; n++) {
      if (!list.length || new Date(list.at(-1).created_time) < from) break
      const more = await read(next)
      list.push(...(more.data ?? []))
      const after = more.data?.length && more.paging?.next && more.paging.cursors?.after
      // The same cursor again would read the same page over and over.
      next = after !== next && after
    }
    for (const c of list) {
      const at = new Date(c.created_time)
      // A comment hidden on the Page (spam) stays out of the inbox.
      if (at < from || c.is_hidden) continue
      const text = c.message ?? ''
      if (c.from?.id === t.pageId) {
        const under = list.filter((x) => c.parent && x.parent?.id === c.parent.id && x.from?.name)
        const others = under.map((x) => ({
          id: x.id,
          name: x.from.name,
          at: new Date(x.created_time),
        }))
        if (c.parent)
          out.push({
            mine: true,
            remoteId: c.id,
            postRemoteId: answersTo({ text, at }, c.parent.id, others),
            text,
            createdAt: at,
            url: c.permalink_url,
            files: filesOf(c.attachment),
          })
        continue
      }
      out.push({
        remoteId: c.id,
        threadKey: `facebook:${c.from?.id ?? c.id}:${on}`,
        postRemoteId: on,
        authorName: c.from?.name ?? 'Facebook user',
        text,
        createdAt: at,
        // Facebook threads one level deep: an answer to a reply goes under its comment.
        replyRef: c.parent?.id ?? c.id,
        url: c.permalink_url,
        files: filesOf(c.attachment),
      })
    }
  }
  ctx.memo.set({
    ...memo,
    ...(all && { at: now, counts: Object.fromEntries(older.map((x) => [x.id, count(x)])) }),
    photosAt,
  })
  return out
}

/** Posts of others that tag the Page. */
async function tagged(ctx: PlatformCtx, since: Date): Promise<RemoteReply[]> {
  const from = tagsFrom(since)
  const { pageId } = page(ctx)
  const fields = 'id,from,message,created_time,permalink_url,attachments{type,media}'
  const posts = await pagesTo(from, 'created_time', (after) =>
    graph(ctx, `${pageId}/tagged`, { params: { fields, limit: '50', ...(after && { after }) } }),
  )
  return posts
    .filter((x) => new Date(x.created_time) >= from && x.from?.id !== pageId)
    .map((x) => ({
      remoteId: x.id,
      threadKey: `facebook:tag:${x.id}`,
      // Facebook often does not say who.
      authorName: x.from?.name ?? 'Someone',
      text: taggedYou(x.message),
      createdAt: new Date(x.created_time),
      url: x.permalink_url,
      files: filesOf(x.attachments?.data?.[0]),
    }))
}

export const facebook: Platform = {
  id: 'facebook',
  name: 'Facebook',
  short: 'f',
  limit: 63206,
  about: 'Publish to a Facebook Page you manage.',
  guest: asTester(
    'Tester',
    'on Facebook, open Settings & privacy, Your activity, Apps and Websites, then Requests',
  ),
  hint: 'Create a Business app in Meta for Developers and add Facebook Login for Business. Wingpost asks for the permissions below when you connect; you only need the required ones to post. Publish the app too: until then, only you and others with a role in it can see its posts.',
  stuck: STUCK,
  fields: [
    { key: 'appId', label: 'App ID', placeholder: '1234567890', secret: false, app: true },
    { key: 'appSecret', label: 'App secret', secret: true, app: true },
    CONFIG_FIELD,
  ],
  permissions: [
    {
      id: 'pages_show_list',
      label: 'pages_show_list',
      why: 'Find the Pages you manage.',
      need: 'required',
    },
    {
      id: 'business_management',
      label: 'business_management',
      why: 'Find Pages kept in a business portfolio.',
      need: 'optional',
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
      id: 'pages_read_user_content',
      label: 'pages_read_user_content',
      why: 'Likes and comments for analytics.',
      need: 'optional',
      feature: 'analytics',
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
      text: `In the use case choose Customize and add these: ${scopes.join(', ')}. Optional ones follow the switches in Wingpost, so turn off what you will not use. If Facebook says Invalid Scopes when you connect, one of them is not added yet, or the app wants a configuration: under Facebook Login for Business, open Configurations and create one with a User access token, Pages and the same permissions. Then paste its Configuration ID with your keys.`,
    },
    {
      title: 'Publish the app',
      text: 'Until the app is published, only you and others with a role in it can see what it posts. Open App settings, then Basic. Paste this under Privacy policy URL and User data deletion, add an icon (a square picture of 512 px or more), pick a category and save. Then open Publish and click Publish. It needs no App Review, as only you use it.',
      copy: { label: 'Privacy policy URL', value: BRAND.privacy },
    },
    {
      title: 'Copy the App ID and App secret',
      text: 'Back in App settings, Basic, copy both (click Show for the secret). Then paste both under Paste your keys.',
    },
  ],
  granted: (ctx) => (ctx.token as Token | undefined)?.granted,
  signInEnds,
  oauth: true,
  httpsCallback: 'always',
  threads: 'comments',
  commentLimit: 8000,
  firstComment: true,
  ai: 'no photo stories',
  background: true,
  noCard: true,
  covers: true,
  subtitles: 'any',
  // Page photos: JPEG, PNG or GIF (shown still). Meta's page says up to 10 MB, its error (1366046)
  // under 4. Meta says no number for one post; 20 is what a carousel takes, so one post can go to
  // both.
  media: {
    maxImages: 20,
    imageTypes: ['image/jpeg', 'image/png', 'image/gif'],
    stillGifs: true,
    maxImageBytes: 4_000_000,
    // Of one sent in one go.
    maxVideoBytes: 1_000_000_000,
  },
  story: {
    maxImages: 10,
    mixed: true,
    imageTypes: ['image/jpeg', 'image/png'],
    maxImageBytes: 4_000_000,
    minVideoSeconds: 3,
    maxVideoSeconds: 60,
  },

  authorize: facebookAuthorize,

  async callback(ctx, params, redirectUri) {
    const { userToken, granted, endsAt } = await facebookSignIn(ctx, params, redirectUri)
    const list = await pagesOf(ctx, userToken)
    if (!list.length)
      throw new Error(
        'This Facebook account has no Page to post on, or you did not grant access to one. Your role on the Page must let you create content. For a Page in a business portfolio, tick its business too.',
      )
    // Keep the Page chosen before, when signing in again: never post as another one unasked.
    const was = ctx.token as Token | undefined
    const p = was?.pageId ? list.find((x: any) => x.id === was.pageId) : list[0]
    if (!p)
      throw new Error(
        `This Facebook sign-in does not include the Page ${was!.pageName ?? was!.pageId}. Connect again and tick it. If you did, your role there does not let you post any more.`,
      )
    ctx.saveToken({ userToken, ...onPage(p, list), granted, endsAt } satisfies Token)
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
    const { pageId } = page(ctx)
    const read = (fields: string) => graph(ctx, pageId, { params: { fields } })
    const p = await read('id,name,username,picture{url}')
    const { is_published: seen } = await read('is_published').catch(() => ({}))
    return {
      ...asAccount(p),
      held:
        seen === false
          ? 'The Page is not published, so only people who manage it see its posts. Publish it in the settings of the Page on Facebook.'
          : seen && null,
    }
  },

  async placeOf(ctx) {
    return placeAt(await graph(ctx, page(ctx).pageId, { params: { fields: 'id,name,location' } }))
  },

  async publish(ctx, parts, progress) {
    const t = page(ctx)
    const { text, media, story, background } = parts[0]
    if (story) return postStory(ctx, t, parts, progress)
    // Item 0 is the post; each thread post, then the first comment, is a comment under it.
    let postId = progress.done[0]
    if (!postId) {
      let bare: string | undefined
      let videoId: string | undefined
      const video = media.find((m) => m.kind === 'video')
      if (video) {
        const fd = new FormData()
        fd.set('source', named(video))
        fd.set('description', text)
        const cover = await video.still()
        if (cover) fd.set('thumb', cover, 'cover.jpg')
        progress.sending(0)
        const { id } = await graph(ctx, `${t.pageId}/videos`, { form: fd })
        videoId = id
        // The post has its own id, not the video's.
        const post = id && String((await processed(ctx, id, video.name)) ?? id)
        postId = !post || post.includes('_') ? post : `${t.pageId}_${post}`
      } else {
        // Photos go up unpublished, then one feed post carries them: one path for one image or many,
        // and the post id is always a feed post (a published photo's id is not).
        const ids = await uploadEach(media.slice(0, this.media.maxImages), (m) =>
          uploadPhoto(ctx, t.pageId, m),
        )
        const params: Record<string, string> = { message: text }
        for (const [i, id] of ids.entries())
          params[`attached_media[${i}]`] = JSON.stringify({ media_fbid: id })
        const post = (more: Record<string, string>) =>
          graph(ctx, `${t.pageId}/feed`, { method: 'POST', params: { ...params, ...more } })
        // Facebook shows a preview only for a link sent as one, not for one in the words.
        const link =
          media.length || background || parts[0].noCard ? undefined : await readLink(ctx, text)
        const more = {
          ...(link && { link }),
          ...(background && { text_format_preset_id: BACKGROUNDS[background].id }),
        }
        progress.sending(0)
        const at = ctx.place && { place: ctx.place }
        const refused = (e: unknown) => {
          if (!(e instanceof ApiError && [400, 403].includes(e.status)) || e.retryable) throw e
        }
        const r = await post({ ...more, ...at })
          .catch((e) => {
            // A page Facebook cannot read or show, or a background it no longer has: the words go
            // out without it.
            refused(e)
            if (!(link || background)) throw e
            if (background) bare = 'Facebook left the background off.'
            return post({ ...at })
          })
          .catch((e) => {
            refused(e)
            if (!at) throw e
            bare = [bare, 'Facebook left your place off.'].filter(Boolean).join(' ')
            return post({})
          })
        postId = r.id as string
      }
      progress.created(0, postId, bare)
      if (video?.subtitles && videoId)
        await addSubtitles(ctx, video.subtitles, videoId, postId, progress)
    }
    if (parts[0].ai) await labelAi(ctx, postId, progress)
    for (const [i, part] of parts.entries()) {
      if (!i || progress.done[i]) continue
      await readLink(ctx, part.text)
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

  findLags: true,
  async find(ctx, item) {
    const { i, text, since, done, story } = item
    const { pageId } = page(ctx)
    if (story) {
      const { data = [] } = await graph(ctx, `${pageId}/stories`)
      return lostStory(
        data.map((x: any) => ({ id: x.post_id, at: new Date(Number(x.creation_time) * 1000) })),
        item,
      )
    }
    if (!text) return undefined
    const params: Record<string, string> = {
      fields: 'id,message,from',
      ...(i
        ? { order: 'reverse_chronological' }
        : { since: String(Math.floor(since.getTime() / 1000)) }),
    }
    const path = i ? `${done[0]}/comments` : `${pageId}/feed`
    const { data = [], paging } = await graph(ctx, path, { params })
    // Not a reader's with the same words. Facebook may leave out who wrote it.
    const own = data.filter((x: any) => !x.from || x.from.id === pageId)
    const found = among(own, done, (x) => x.from && x.message?.trim() === text.trim())
    return found === null && paging?.next ? undefined : found
  },

  edit: (ctx, { ids, text }) =>
    graph(ctx, ids[0], { method: 'POST', params: { message: text }, what: 'Facebook edit' }),

  async remove(ctx, { id, i, alone }) {
    // Its comments (the thread, the first comment) go with the post.
    if (i && !alone) return
    await metaDelete(
      () => graph(ctx, id, { method: 'DELETE', what: 'Facebook delete' }),
      () => graph(ctx, id, { params: { fields: 'id' } }),
      'Facebook would not delete it. Check that Wingpost may still manage your Page, or delete it on Facebook.',
    )
  },

  fetchReplies: (ctx, since) =>
    andTags(
      ctx,
      () => comments(ctx, since),
      () => tagged(ctx, since),
    ),

  replyPhoto: (ctx, m) => uploadPhoto(ctx, page(ctx).pageId, m),
  async reply(ctx, replyRef, text, photo) {
    const r = await graph(ctx, `${replyRef}/comments`, {
      method: 'POST',
      params: { ...(text && { message: text }), ...(photo && { attachment_id: photo }) },
    })
    return { id: r.id }
  },

  async like(ctx, { id }, on) {
    await graph(ctx, `${id}/likes`, { method: on ? 'POST' : 'DELETE', what: 'Facebook like' })
  },

  hide: (ctx, { id }, on) =>
    graph(ctx, id, { method: 'POST', params: { is_hidden: String(on) }, what: 'Facebook hide' }),

  followers: async (ctx) =>
    (await graph(ctx, page(ctx).pageId, { params: { fields: 'followers_count' } })).followers_count,

  async audience(ctx) {
    const [country, city] = await Promise.all(
      ['page_follows_country', 'page_follows_city'].map(async (metric) => {
        const r = await graph(ctx, `${page(ctx).pageId}/insights`, {
          params: { metric, period: 'day' },
        })
        // One count for each day, the newest last.
        const days: any[] = r.data?.[0]?.values ?? []
        return Object.entries<number>(days.findLast((x) => x.value)?.value ?? {})
      }),
    )
    // Meta no longer tells ages and genders of a Page.
    return { country, city, age: [], gender: [] }
  },

  noViews: `${FEW_LIKES}. If others do not see your posts, publish your Meta app: until then only you and others with a role in it see them`,
  async posts(ctx) {
    const { pageId } = page(ctx)
    const fields = 'id,message,permalink_url,created_time,attachments{media_type,unshimmed_url}'
    const out: OnAccount[] = []
    let after = ''
    // More at once is often too much for Facebook.
    for (let n = 0; n < 2; n++) {
      const { data = [], paging } = await graph(ctx, `${pageId}/posts`, {
        params: { fields, limit: '50', ...(after && { after }) },
      })
      for (const x of data) {
        const files = { photo: 'photo', album: 'photos', video: 'video' } as const
        const [a] = x.attachments?.data ?? []
        const kind = files[a?.media_type as keyof typeof files]
        // A new cover photo or a birthday is listed too, with nothing to say.
        if (!x.message && !kind) continue
        out.push({
          id: x.id,
          url: x.permalink_url,
          at: new Date(x.created_time),
          text: x.message ?? '',
          link: a?.media_type === 'link' ? a.unshimmed_url : undefined,
          files: kind,
        })
      }
      after = paging?.next && paging.cursors?.after
      if (!after) break
    }
    return out
  },

  async filesOn(ctx, id) {
    const file = 'media_type,media,target'
    const fields = `attachments{${file},subattachments.limit(50){${file}}}`
    const post = await graph(ctx, id, { params: { fields } })
    const [a] = post.attachments?.data ?? []
    const files: any[] = a?.subattachments?.data ?? (a ? [a] : [])
    return Promise.all(
      files
        .filter((x) => ['photo', 'video'].includes(x.media_type))
        .map(async ({ media_type: type, media, target }): Promise<FileThere> => {
          if (type === 'video') return { url: media?.source }
          // The post itself has a smaller copy.
          const p = await graph(ctx, target.id, { params: { fields: 'images,alt_text' } })
          const [full] = p.images.toSorted((x: any, y: any) => y.width - x.width)
          return { url: full.source, alt: p.alt_text }
        }),
    )
  },

  async takenBack(ctx, id) {
    const read = (of: string, fields: string) => graph(ctx, of, { params: { fields } })
    const [a] = (await read(id, 'attachments{media_type,target}')).attachments?.data ?? []
    if (a?.media_type !== 'video') return null
    return claimed(await read(a.target.id, CLAIMS), 'Meta Business Suite says more.')
  },

  metrics: (ctx, ids, videos) =>
    metricsOf(ctx, 'facebook', ids, async (id) => {
      const count = 'reactions.summary(total_count),comments.summary(total_count),shares'
      const read = (fields: string) => graph(ctx, id, { params: { fields } })
      const r = await read(`${count},insights.metric(post_media_view,post_clicks)`).catch((e) => {
        if (e instanceof NoInsights) return read(count)
        throw e
      })
      const n = insights(r.insights)
      const time = 'post_video_avg_time_watched'
      return {
        ...(videos.has(id) &&
          (await watching(ctx, graph(ctx, `${id}/insights`, { params: { metric: time } }), time))),
        likes: r.reactions?.summary?.total_count ?? 0,
        reposts: r.shares?.count ?? 0,
        replies: r.comments?.summary?.total_count ?? 0,
        // Left out when Facebook counts none now, so the ones read before stay.
        // Views: Meta retired post_impressions in November 2025, and asking for it fails the call.
        ...(r.insights && { impressions: n('post_media_view'), clicks: n('post_clicks') }),
      }
    }),

  async stayed(ctx, id) {
    const metric = 'post_video_retention_graph'
    const { data } = await graph(ctx, `${id}/insights`, { params: { metric } })
    // Of each of 40 parts of the video, by number.
    const all: Record<string, number> = data?.[0]?.values?.[0]?.value ?? {}
    const last = Object.keys(all).length - 1 || 1
    // Meta's examples have 1 for all viewers, its words say percent.
    const whole = (all[0] ?? 0) > 2 ? 1 : 100
    return Object.entries(all).map(([part, share]) => [Number(part) / last, share * whole])
  },
}
