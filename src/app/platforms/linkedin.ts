import { BRAND } from '../../brand'
import { errMsg } from '../../core/errors'
import { byCompany, type Company } from './companies'
import { firstLink, titleOf } from './count'
import { loadCard } from './link-card'
import { metricsOf, NotThere } from './meta'
import { pdfOf } from './pdf'
import {
  ApiError,
  AuthExpiredError,
  jsonOrThrow,
  lookAtSignIn,
  type MediaFile,
  must,
  NO_SUBTITLES,
  PartGoneError,
  peekJson,
  pickMedia,
  type Platform,
  type PlatformCtx,
  POLLS_10_MIN,
  pollWait,
  sendPiece,
  SetupError,
  signInRefused,
  tokenOrThrow,
  TWICE,
  uploadEach,
  type Visibility,
} from './types'

const API = 'https://api.linkedin.com'
// LinkedIn keeps each monthly version for at least a year.
const VERSION = '202611'

/** The sign-in (60 days; LinkedIn gives personal apps no refresh token) and who it posts as. */
type Token = {
  token: string
  sub: string
  exp: number
  scopes?: string[]
  /** LinkedIn did not let this app read the likes. */
  noLikes?: boolean
}

function tokenOf(ctx: PlatformCtx): Token {
  const t = ctx.token as Token | undefined
  if (!t?.token) throw new SetupError('Connect your LinkedIn account first')
  if (t.exp && t.exp < Date.now())
    throw new AuthExpiredError('The LinkedIn sign-in expired after 60 days. Reconnect LinkedIn.')
  return t
}
const author = (ctx: PlatformCtx) => `urn:li:person:${tokenOf(ctx).sub}`

/** Calls LinkedIn (only /rest has monthly versions); returns the answer and the id LinkedIn gives a new item. */
async function api(
  ctx: PlatformCtx,
  path: string,
  json?: unknown,
  what = 'LinkedIn',
  method = json === undefined ? 'GET' : 'POST',
): Promise<{ body: any; id: string | null }> {
  const res = await ctx.fetch(`${API}${path}`, {
    // Rest.li's own name for a change to some fields, sent as a POST.
    method: method === 'PARTIAL_UPDATE' ? 'POST' : method,
    headers: {
      ...(method === 'PARTIAL_UPDATE' && { 'x-restli-method': method }),
      'authorization': `Bearer ${tokenOf(ctx).token}`,
      ...(path.startsWith('/rest/') && { 'linkedin-version': VERSION }),
      'x-restli-protocol-version': '2.0.0',
      ...(json !== undefined && { 'content-type': 'application/json' }),
    },
    body: json === undefined ? undefined : JSON.stringify(json),
  })
  return { body: await answer(res, what), id: res.headers.get('x-restli-id') }
}

const postUrl = (urn: string) => `https://www.linkedin.com/feed/update/${urn}/`
/**
 * The post a link made here leads to. The links LinkedIn copies name an "activity" instead, which
 * its API does not take.
 */
const postIn = (link = '') =>
  /^https:\/\/www\.linkedin\.com\/feed\/update\/(urn:li:(?:share|ugcPost):\d+)/i.exec(link)?.[1]

const DAY = 24 * 3600_000

/** LinkedIn's answer, or why it failed: a 401 means the sign-in is gone. */
async function answer(res: Response, what: string): Promise<any> {
  // LinkedIn restricted the person's account: signing in again would not help.
  if (res.status === 401 && /restricted/i.test(String((await peekJson(res))?.message)))
    throw new ApiError(
      'LinkedIn restricted this account. Sign in at linkedin.com to see why, then try again.',
      401,
    )
  if (res.status === 401)
    throw new AuthExpiredError('LinkedIn signed Wingpost out. Reconnect LinkedIn.')
  // The version above was retired: only a newer Wingpost can post.
  if (res.status === 426)
    throw new ApiError(
      'LinkedIn no longer works with this version of Wingpost. Update Wingpost, then try again.',
      426,
    )
  // LinkedIn takes the same words only once, and names the post that has them.
  if (res.status === 422) {
    const said = String((await peekJson(res))?.message)
    const urn = /duplicate of (urn:li:\w+:\d+)/i.exec(said)?.[1]
    if (urn)
      throw new ApiError(
        `LinkedIn already has a post with these words: ${postUrl(urn)} To post them again, change them a little.`,
        TWICE,
      )
  }
  // A daily limit says no Retry-After: it resets at midnight UTC, so the post waits until then.
  if (res.status === 429 && /\b1 DAY limit/i.test(String((await peekJson(res))?.message)))
    return jsonOrThrow(res, what, DAY - (Date.now() % DAY))
  return jsonOrThrow(res, what)
}

/** Sends the bytes to an upload URL LinkedIn handed out; returns its ETag. */
async function put(
  ctx: PlatformCtx,
  url: string,
  body: Blob | FormData,
  headers: Record<string, string> = {},
  method = 'PUT',
): Promise<string> {
  const res = await ctx.fetch(url, {
    method,
    headers: { authorization: `Bearer ${tokenOf(ctx).token}`, ...headers },
    body,
  })
  // The link ran out, not the sign-in: the call that gave it was just let in.
  if (res.status === 401) throw new ApiError('The LinkedIn upload link ran out.', 503)
  await answer(res, 'LinkedIn upload')
  return res.headers.get('etag') ?? ''
}

async function upload(ctx: PlatformCtx, kind: 'images' | 'documents', file: Blob): Promise<string> {
  const { body } = await api(
    ctx,
    `/rest/${kind}?action=initializeUpload`,
    { initializeUploadRequest: { owner: author(ctx) } },
    'LinkedIn upload',
  )
  await put(ctx, body.value.uploadUrl, file)
  return body.value.image ?? body.value.document
}

/** Waits until LinkedIn has worked through a file, so that it can be posted. */
async function ready(
  ctx: PlatformCtx,
  kind: 'videos' | 'documents',
  id: string,
  failed: (why?: string) => string,
): Promise<string> {
  for (let n = 0; n < POLLS_10_MIN; n++) {
    const v = await api(
      ctx,
      `/rest/${kind}/${encodeURIComponent(id)}`,
      undefined,
      'LinkedIn upload',
    ).then(
      (r) => r.body,
      (e) => {
        // Some apps may post a file but not look at it: the post itself will tell.
        if (e instanceof ApiError && e.status === 403) return { status: 'AVAILABLE' }
        throw e
      },
    )
    if (v.status === 'AVAILABLE') return id
    if (v.status === 'PROCESSING_FAILED') throw new ApiError(failed(v.processingFailureReason), 400)
    await pollWait(ctx, n)
  }
  throw new Error('LinkedIn is still processing the file. Try again later.')
}

/**
 * The photos as a PDF, a page each: what LinkedIn shows as a carousel to swipe through (its API has
 * none for photos). The photos are JPEGs.
 */
export const carouselOf = async (files: MediaFile[]): Promise<Blob> =>
  pdfOf(
    await Promise.all(
      files.map(async (m) => ({ file: m.file, ...(await new Bun.Image(m.file).metadata()) })),
    ),
  )
/** Shown above the pages, so it is never empty. */
export const carouselTitle = (text: string) => titleOf(text) || 'Photos'
async function uploadCarousel(ctx: PlatformCtx, files: MediaFile[]): Promise<string> {
  const id = await upload(ctx, 'documents', await carouselOf(files))
  return ready(ctx, 'documents', id, () => 'LinkedIn could not make a carousel of these photos.')
}

/**
 * A link preview for the first link in the text. LinkedIn does not read the page itself when a post
 * is made through its API, so the title, description and picture are sent. Never stops a post.
 */
async function article(ctx: PlatformCtx, text: string) {
  const url = firstLink(text)
  if (!url) return undefined
  try {
    const got = await loadCard(ctx.fetchPublic, url)
    if (!got?.card.title) return undefined
    const { card, pic } = got
    const thumbnail = pic
      ? await upload(ctx, 'images', pic).catch((e) => {
          ctx.log('link card picture', errMsg(e))
          return undefined
        })
      : undefined
    return { article: { source: url, title: card.title, description: card.description, thumbnail } }
  } catch (e) {
    ctx.log('link card', errMsg(e))
    return undefined
  }
}

/** What LinkedIn wants to know of subtitles, as its docs have it. It takes only English ones. */
const ENGLISH_SRT = {
  format: 'SRT',
  formattedForEasyReader: true,
  largeText: true,
  source: 'USER_PROVIDED',
  locale: { variant: 'AMERICAN', country: 'US', language: 'EN' },
  transcriptType: 'CLOSED_CAPTION',
}

/**
 * Uploads a video in the parts LinkedIn asks for, then waits until it can be posted. `left` hears
 * what LinkedIn did not take.
 */
async function uploadVideo(
  ctx: PlatformCtx,
  m: MediaFile,
  left: (note: string) => void,
): Promise<string> {
  const cover = await m.still()
  const srt = m.subtitles?.lang === 'en' && m.subtitles.srt
  const { body } = await api(
    ctx,
    '/rest/videos?action=initializeUpload',
    {
      initializeUploadRequest: {
        owner: author(ctx),
        fileSizeBytes: m.file.size,
        uploadCaptions: !!srt,
        uploadThumbnail: !!cover,
      },
    },
    'LinkedIn upload',
  )
  const { video, uploadToken, uploadInstructions, thumbnailUploadUrl, captionsUploadUrl } =
    body.value
  const parts: string[] = []
  for (const u of uploadInstructions as {
    uploadUrl: string
    firstByte: number
    lastByte: number
  }[])
    parts.push(
      await sendPiece(ctx, () => put(ctx, u.uploadUrl, m.file.slice(u.firstByte, u.lastByte + 1))),
    )
  if (srt) {
    const fd = new FormData()
    fd.set('metadata', JSON.stringify(ENGLISH_SRT))
    fd.set('file', new Blob([srt], { type: 'text/plain' }), 'subtitles.srt')
    await put(ctx, captionsUploadUrl, fd, {}, 'POST').catch((e) => {
      ctx.log('subtitles', errMsg(e))
      left(NO_SUBTITLES)
    })
  }
  // Without it LinkedIn picks one itself: no reason to stop a post.
  if (cover && thumbnailUploadUrl)
    await put(ctx, thumbnailUploadUrl, cover, {
      'media-type-family': 'STILLIMAGE',
      'content-type': 'application/octet-stream',
    }).catch((e) => ctx.log('video cover', errMsg(e)))
  await api(
    ctx,
    '/rest/videos?action=finalizeUpload',
    { finalizeUploadRequest: { video, uploadToken: uploadToken ?? '', uploadedPartIds: parts } },
    'LinkedIn upload',
  )
  return ready(
    ctx,
    'videos',
    video,
    (why) =>
      `LinkedIn could not process ${m.name}${why ? `: ${why}` : '. Save it again as MP4 (H.264) and replace it.'}`,
  )
}

/**
 * Post text in LinkedIn's "little text" format: its special characters escaped (else LinkedIn cuts
 * the post short there), and #tags kept as hashtags. A tag starts a word, so a link's #part or
 * "issue#42" stays text. The companies it names are tagged.
 */
function littleText(text: string, companies: Company[] = []): string {
  const esc = (s: string) => s.replace(/[\\|{}@[\]()<>#*_~]/g, '\\$&')
  const tagged = (s: string) =>
    byCompany(s, companies)
      .map(({ text: t, company: c }) =>
        c ? `@[${esc(t)}](urn:li:organization:${c.page})` : esc(t),
      )
      .join('')
  return text
    .split(/((?<=^|\s)#[\p{L}\p{M}\p{N}_]+)/u)
    .map((s, i) => (i % 2 ? `{hashtag|\\#|${esc(s.slice(1))}}` : tagged(s)))
    .join('')
}

/** How long a poll may run, in days. */
const DURATION = { 1: 'ONE_DAY', 3: 'THREE_DAYS', 7: 'SEVEN_DAYS' }

const seenBy = (to?: Visibility | null) => (to === 'private' ? 'CONNECTIONS' : 'PUBLIC')
const addPost = (ctx: PlatformCtx, post: object, what: string) =>
  api(
    ctx,
    '/rest/posts',
    {
      author: author(ctx),
      distribution: {
        feedDistribution: 'MAIN_FEED',
        targetEntities: [],
        thirdPartyDistributionChannels: [],
      },
      lifecycleState: 'PUBLISHED',
      isReshareDisabledByAuthor: false,
      ...post,
    },
    what,
  )

export const linkedin: Platform = {
  id: 'linkedin',
  name: 'LinkedIn',
  short: 'in',
  limit: 3000,
  about: 'Post to your personal LinkedIn profile.',
  httpsCallback: 'but on localhost',
  hint: 'No review needed. Create a LinkedIn app, add Share on LinkedIn and Sign In with LinkedIn, and paste its Client ID and secret. For a company page, add LinkedIn through Buffer or Zernio instead: LinkedIn lets only approved apps post there.',
  fields: [
    { key: 'clientId', label: 'Client ID', placeholder: '78abc123xyz', secret: false, app: true },
    { key: 'clientSecret', label: 'Client secret', secret: true, app: true },
  ],
  permissions: [
    {
      id: 'openid',
      label: 'openid',
      why: 'Sign in with LinkedIn.',
      need: 'required',
    },
    {
      id: 'profile',
      label: 'profile',
      why: 'Show which profile Wingpost posts as.',
      need: 'required',
    },
    {
      id: 'w_member_social',
      label: 'w_member_social',
      why: 'Publish posts, images and video, and the first comment.',
      need: 'required',
    },
    {
      id: 'pages',
      label: 'Community Management API (company pages, comments, analytics)',
      why: 'Only apps LinkedIn has reviewed get it. For a company page, add LinkedIn through Buffer or Zernio.',
      need: 'no',
    },
  ],
  guide: ({ callbackUrl }) => [
    {
      title: 'Create a LinkedIn app',
      text: 'Open Create app. LinkedIn asks for a company Page to link the app to: pick one you manage, or create one. The app still posts only to your own profile.',
      link: {
        href: 'https://www.linkedin.com/developers/apps/new',
        label: 'Open LinkedIn Developers',
      },
    },
    {
      title: 'Add the two products',
      text: 'Open Products and click Request access on Share on LinkedIn and on Sign In with LinkedIn using OpenID Connect. Both are granted at once. If they are not, open Settings and verify the app with your Page first.',
      perms: true,
    },
    {
      title: 'Add the redirect URL',
      text: 'Open Auth and paste this under Authorized redirect URLs for your app, then save.',
      copy: { label: 'Authorized redirect URL', value: callbackUrl },
    },
    {
      title: 'Copy the Client ID and secret',
      text: 'On the same Auth page, copy the Client ID and the Primary Client Secret. Paste both under Paste your keys, then Connect. LinkedIn asks you to sign in again every 60 days.',
    },
  ],
  granted: (ctx) => (ctx.token as Token | undefined)?.scopes,
  oauth: true,
  threads: 'comments',
  poll: { options: 4, option: 30, question: 140 },
  commentLimit: 1250,
  covers: true,
  noCard: true,
  companies: 'number',
  subtitles: 'English',
  firstComment: true,
  visibility: { private: 'your connections.' },
  // LinkedIn takes MP4 video of 3 s to 30 min up to 500 MB, and photos up to 36,152,320 pixels.
  media: {
    maxImages: 20,
    maxPixels: 36_152_320,
    imageTypes: ['image/jpeg', 'image/png', 'image/gif'],
    videoTypes: ['video/mp4'],
    maxVideoBytes: 500_000_000,
    maxVideoSeconds: 1800,
    minVideoSeconds: 3,
  },
  carousel: { maxImages: 20, imageTypes: ['image/jpeg'], keepsExif: true },
  impressions: false,

  async authorize(ctx, redirectUri, state) {
    if (!ctx.keys.clientId) throw new SetupError('Add the Client ID first')
    const u = new URL('https://www.linkedin.com/oauth/v2/authorization')
    u.searchParams.set('response_type', 'code')
    u.searchParams.set('client_id', ctx.keys.clientId.trim())
    u.searchParams.set('redirect_uri', redirectUri)
    u.searchParams.set('state', state)
    u.searchParams.set('scope', ctx.scopes.join(' '))
    const says = (await lookAtSignIn(ctx, u.href))?.text ?? ''
    if (/client_id is invalid/.test(says))
      throw new SetupError(
        "LinkedIn does not know this Client ID. Copy it again from your app's Auth page.",
      )
    if (/redirect_uri does not match/.test(says))
      throw new SetupError(
        `The LinkedIn app does not know ${BRAND.name}'s address yet. On its Auth page, add ${redirectUri} under Authorized redirect URLs, and save.`,
      )
    return u.href
  },

  async callback(ctx, params, redirectUri) {
    // It names only the scope: 'Scope &quot;w_member_social&quot; is not authorized for your application'.
    if (params.get('error') === 'unauthorized_scope_error')
      throw new SetupError(
        'LinkedIn sign-in failed: the app lacks a product. On its Products page, add Share on LinkedIn and Sign In with LinkedIn using OpenID Connect, then connect again.',
      )
    signInRefused(params, 'LinkedIn')
    const code = params.get('code')
    if (!code) throw new Error('LinkedIn did not return a code')
    const r = await tokenOrThrow(
      await ctx.fetch('https://www.linkedin.com/oauth/v2/accessToken', {
        method: 'POST',
        body: new URLSearchParams({
          grant_type: 'authorization_code',
          code,
          redirect_uri: redirectUri,
          client_id: ctx.keys.clientId.trim(),
          client_secret: ctx.keys.clientSecret.trim(),
        }),
      }),
      'LinkedIn',
      "Client ID or Client secret. Copy both again from your app's Auth page.",
    )
    const scopes = typeof r.scope === 'string' ? r.scope.split(/[ ,]+/).filter(Boolean) : undefined
    ctx.saveToken({
      token: r.access_token,
      sub: '',
      exp: Date.now() + Number(r.expires_in ?? 5184000) * 1000,
      scopes,
    } satisfies Token)
    return this.test(ctx)
  },

  async renew(ctx) {
    tokenOf(ctx)
  },
  signInEnds(ctx) {
    const exp = (ctx.token as Token | undefined)?.exp
    return exp ? new Date(exp) : undefined
  },

  async test(ctx) {
    const me = (await api(ctx, '/v2/userinfo', undefined, 'LinkedIn sign-in')).body
    must(me.sub, 'LinkedIn sign-in')
    ctx.saveToken({ ...tokenOf(ctx), sub: me.sub })
    return {
      id: me.sub,
      name: me.name ?? [me.given_name, me.family_name].join(' '),
      picture: me.picture,
    }
  },

  // How long LinkedIn keeps one that is not used it does not say: `publish` looks first.
  early: {
    async send(ctx, { media }) {
      let left = false
      const id = await uploadVideo(ctx, media[0], () => (left = true))
      return JSON.stringify({ id, left })
    },
    holds: ({ media: [m] }) => [m.id, m.cover, m.coverPhoto, m.subtitles],
  },

  async publish(ctx, parts, progress) {
    const { media, poll } = parts[0]
    const text = poll ? poll.rest : parts[0].text
    // Item 0 is the post; each thread post, then the first comment, is a comment under it.
    let urn = progress.done[0]
    if (!urn) {
      let note: string | undefined
      const files = pickMedia(media, this.media)
      const video = files[0]?.kind === 'video'
      const { carousel } = parts[0]
      const early = progress.early && JSON.parse(progress.early)
      // One that went without its subtitles is sent again: LinkedIn may take them now.
      const sent =
        early && !early.left && (await ready(ctx, 'videos', early.id, String).catch(() => null))
      const ids = video
        ? [sent || (await uploadVideo(ctx, files[0], (x) => (note = x)))]
        : carousel
          ? [await uploadCarousel(ctx, files)]
          : await uploadEach(files, (m) => upload(ctx, 'images', m.file))
      const items = ids.map((id, i) => ({ id, altText: files[i].alt || undefined }))
      // A link to a post there shows it as a quote (a "repost with your thoughts").
      const quoted = poll || items.length ? undefined : postIn(firstLink(text))
      const content = poll
        ? {
            poll: {
              question: poll.question,
              options: poll.options.map((text) => ({ text })),
              settings: { duration: DURATION[poll.days] },
            },
          }
        : video
          ? { media: { id: ids[0] } }
          : carousel
            ? { media: { id: ids[0], title: carouselTitle(text) } }
            : items.length > 1
              ? { multiImage: { images: items } }
              : items.length
                ? { media: items[0] }
                : quoted || parts[0].noCard
                  ? undefined
                  : await article(ctx, text)
      progress.sending(0)
      const create = (parent?: string) =>
        addPost(
          ctx,
          {
            // LinkedIn refuses empty words, though a photo needs none.
            commentary: littleText(text, parts[0].companies) || ' ',
            visibility: seenBy(parts[0].visibility),
            content,
            reshareContext: parent && { parent },
          },
          'LinkedIn post',
        )
      const { id } = await create(quoted).catch((e) => {
        // It may not be quoted, or is gone: the link alone goes out.
        if (!quoted || !(e instanceof ApiError) || ![400, 403, 404, 422].includes(e.status)) throw e
        ctx.log('quoted post', errMsg(e))
        return create()
      })
      // A success with no id: the post is likely live, so this is never retried on a guess.
      if (!id) throw new Error('LinkedIn did not say which post it made')
      urn = id
      progress.created(0, urn, note)
    }
    for (const [i, part] of parts.entries()) {
      if (!i || progress.done[i]) continue
      progress.sending(i)
      // Not /rest/socialActions: that one answers 403 unless LinkedIn has reviewed the app.
      const r = await api(
        ctx,
        `/v2/socialActions/${encodeURIComponent(urn)}/comments`,
        { actor: author(ctx), object: urn, message: { text: part.text } },
        'LinkedIn comment',
      ).catch((e) => {
        // The post they go under was deleted on LinkedIn: every try would fail the same way.
        if (e instanceof ApiError && e.status === 404)
          throw new PartGoneError(
            'The post was deleted on LinkedIn, so the rest has nothing to go under. Take LinkedIn off this post, or delete the post.',
          )
        throw e
      })
      progress.created(i, r.id ?? r.body?.id ?? 'comment')
    }
    return { id: urn, url: postUrl(urn) }
  },

  // How many people reacted is all it tells an app it has not reviewed. Its docs say not even that,
  // so an app that is refused is not asked again before the next sign-in.
  metrics: (ctx, ids) =>
    metricsOf(ctx, 'linkedin', ids, async (id) => {
      const none = { likes: 0, reposts: 0, replies: 0 }
      if (tokenOf(ctx).noLikes) return none
      const path = `/rest/reactions/(entity:${encodeURIComponent(id)})?q=entity`
      const { body } = await api(ctx, path, undefined, 'LinkedIn likes').catch((e) => {
        if (!(e instanceof ApiError)) throw e
        if (e.status === 404) throw new NotThere(e.message, 404)
        if (e.status !== 403) throw e
        ctx.saveToken((ctx.token = { ...tokenOf(ctx), noLikes: true }))
        return { body: null }
      })
      return { ...none, likes: body?.paging?.total ?? body?.elements?.length ?? 0 }
    }),
  tellsNumbers: (ctx) => !(ctx.token as Token | undefined)?.noLikes,

  edit: (ctx, { ids, text, companies }) =>
    api(
      ctx,
      `/rest/posts/${encodeURIComponent(ids[0])}`,
      { patch: { $set: { commentary: littleText(text, companies) || ' ' } } },
      'LinkedIn edit',
      'PARTIAL_UPDATE',
    ),

  // Without words, it shows this post as it is.
  repostIsPost: true,
  async repost(ctx, id, to) {
    const post = { commentary: ' ', visibility: seenBy(to), reshareContext: { parent: id } }
    return must((await addPost(ctx, post, 'LinkedIn repost')).id, 'LinkedIn repost')
  },

  async remove(ctx, { id: urn, i }) {
    // Its comments (the thread, the first comment) go with the post.
    if (i) return
    await api(
      ctx,
      `/rest/posts/${encodeURIComponent(urn)}`,
      undefined,
      'LinkedIn delete',
      'DELETE',
    ).catch((e) => {
      // Deleted on LinkedIn already.
      if (!(e instanceof ApiError && e.status === 404)) throw e
    })
  },
}
