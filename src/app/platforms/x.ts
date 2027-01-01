import { createHash, createHmac } from 'node:crypto'

import { errMsg } from '../../core/errors'
import { placed } from '../photo-places'
import { languageName } from '../subtitles'
import { articleWords, cut } from './count'
import { smaller } from './link-card'
import {
  among,
  ApiError,
  AuthExpiredError,
  jsonOrThrow,
  type MediaFile,
  type Metrics,
  must,
  newest,
  NO_SUBTITLES,
  PartGoneError,
  PartlyRead,
  peekJson,
  pickMedia,
  type Platform,
  type PlatformCtx,
  type PublishPart,
  refuseWrongApp,
  type RemoteReply,
  renewOnce,
  REPLY_PAGES,
  type ReplyFile,
  sendPiece,
  type Sensitive,
  sentNothing,
  SetupError,
  signInRefused,
  uploadEach,
  votesOf,
} from './types'
import { contentOf, picturesIn } from './x-article'

const API = 'https://api.x.com/2'

/** What X sign-in keeps: the account's tokens (OAuth 2.0), and the account itself once tested. */
type Token = {
  token: string
  /** Good for one renewal, which brings the next one. */
  refresh: string
  /** When `token` runs out: 2 hours after it was made. */
  exp: number
  /** The app it belongs to. */
  clientId: string
  scopes?: string[]
  userId?: string
  username?: string
}
const tokenOf = (ctx: PlatformCtx): Token => {
  const t = ctx.token as Token | undefined
  if (!t?.token) throw new SetupError('Connect your X account first')
  if (t.clientId !== appOf(ctx).id)
    throw new AuthExpiredError('This sign-in belongs to another X app. Reconnect X.')
  return t
}

const appOf = ({ keys }: PlatformCtx) => {
  if (!keys.clientId || !keys.clientSecret)
    throw new SetupError('Add the X Client ID and Client Secret')
  return { id: keys.clientId.trim(), secret: keys.clientSecret.trim() }
}

const KEYS = "Client ID or Client Secret. Copy both again from your app's Keys and tokens."

const askToken = (ctx: PlatformCtx, form: Record<string, string>) => {
  const { id, secret } = appOf(ctx)
  return ctx.fetch(`${API}/oauth2/token`, {
    method: 'POST',
    headers: { authorization: `Basic ${btoa(`${id}:${secret}`)}` },
    body: new URLSearchParams(form),
  })
}

/** Asks X for tokens, with a code from its sign-in page or the last refresh token. */
async function getToken(ctx: PlatformCtx, what: string, form: Record<string, string>) {
  const { id } = appOf(ctx)
  const res = await askToken(ctx, form)
  if ([400, 401].includes(res.status)) {
    const e = await peekJson(res)
    if (res.status === 401 || /client/.test(e?.error ?? ''))
      throw new AuthExpiredError(
        `${what} failed: ${
          // In base64, a Client ID ends in what kind of app it is for: "ci" (confidential) or "na".
          Buffer.from(id, 'base64').toString().endsWith(':na')
            ? 'the X app is a Native App, which has no Client Secret. Open User authentication settings, choose Web App, and copy both keys again.'
            : `X refused the ${KEYS}`
        }`,
      )
    if (form.grant_type === 'refresh_token')
      throw new AuthExpiredError('X signed Wingpost out. Reconnect X.')
  }
  const r = await jsonOrThrow(res, what)
  if (!r.access_token || !r.refresh_token) throw new Error(`${what} failed: X sent no token`)
  return {
    token: r.access_token,
    refresh: r.refresh_token,
    exp: Date.now() + Number(r.expires_in ?? 7200) * 1000,
    clientId: id,
    // `media` was called media.write.
    scopes: r.scope?.split(' ').map((x: string) => (x === 'media.write' ? 'media' : x)),
  } satisfies Token
}

const renew = (ctx: PlatformCtx, old: Token): Promise<Token> =>
  renewOnce(ctx, old, () =>
    getToken(ctx, 'X sign-in renewal', { grant_type: 'refresh_token', refresh_token: old.refresh }),
  )

/** The account's token, renewed when it has less than a minute left. */
async function fresh(ctx: PlatformCtx) {
  const t = tokenOf(ctx)
  return t.exp - Date.now() < 60_000 ? renew(ctx, t) : t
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

/** Any call, signed as the account. A token X drops early is renewed once. */
async function send(
  ctx: PlatformCtx,
  what: string,
  method: string,
  url: string,
  body?: BodyInit,
  headers?: Record<string, string>,
): Promise<any> {
  const go = (t: Token) =>
    ctx.fetch(url, { method, headers: { ...headers, authorization: `Bearer ${t.token}` }, body })
  // Nothing goes out while the token is renewed, so a failure there is safe to try again.
  const no = (e: unknown) => {
    throw sentNothing(e)
  }
  const t = await fresh(ctx).catch(no)
  let res = await go(t)
  if (res.status === 401) res = await go(await renew(ctx, t).catch(no))
  // X renewed the sign-in and still refuses it: that is X's fault (it had 2 hours of it in July 2026).
  if (res.status === 401)
    throw sentNothing(
      new ApiError(
        'X is turning sign-ins away right now, even one it has just renewed. If that goes on, reconnect X.',
        503,
      ),
    )
  // Not a limit that passes in minutes, though it can come as a 429 too.
  if (
    res.status === 402 ||
    (res.status === 429 && (await res.clone().text()).includes('usage-capped'))
  )
    throw new ApiError(
      `${what} failed: your X API credits are used up, or your spending limit is reached. Add credits or raise the limit at console.x.com.`,
      402,
    )
  // X's own words name a "Project", not the package to choose.
  if (res.status === 403 && (await res.clone().text()).includes('client-not-enrolled'))
    throw new ApiError(
      `${what} failed: your X app is not in the Pay Per Use package. At console.x.com, open the app and move it to Pay Per Use, Production. Then try again.`,
      403,
    )
  return jsonOrThrow(res, what, resetWait(res))
}

const call = (ctx: PlatformCtx, what: string, method: string, url: string, body?: unknown) =>
  body === undefined
    ? send(ctx, what, method, url)
    : send(ctx, what, method, url, JSON.stringify(body), { 'content-type': 'application/json' })

// Media goes up through the v2 chunked endpoints (v1.1 upload is deprecated): initialize,
// append each piece, finalize, then wait while X processes it.
const categoryOf = (m: Pick<MediaFile, 'kind' | 'mime'>) =>
  m.kind === 'video' ? 'tweet_video' : m.mime === 'image/gif' ? 'tweet_gif' : 'tweet_image'

async function uploadMedia(
  ctx: PlatformCtx,
  m: Pick<MediaFile, 'name' | 'kind' | 'mime' | 'size' | 'alt' | 'file'>,
  category = categoryOf(m),
  sensitive?: Sensitive,
): Promise<string> {
  const init = await call(ctx, 'X media upload', 'POST', `${API}/media/upload/initialize`, {
    media_type: m.mime,
    total_bytes: m.size,
    media_category: category,
  })
  const id: string = init.data.id
  // X advises 5 MB at most, and takes 1,875 of them in 15 minutes: more than 8 GB.
  const CHUNK = 5_000_000
  for (let i = 0, seg = 0; i < m.size; i += CHUNK, seg++) {
    const fd = new FormData()
    fd.append('segment_index', String(seg))
    // Never past the end: Bun reports such a slice of a file on disk at the full chunk size.
    fd.append('media', m.file.slice(i, Math.min(i + CHUNK, m.size)), m.name)
    await sendPiece(ctx, () =>
      send(ctx, 'X media upload', 'POST', `${API}/media/upload/${id}/append`, fd),
    )
  }
  let info = (await call(ctx, 'X media upload', 'POST', `${API}/media/upload/${id}/finalize`)).data
    ?.processing_info
  // At most 10 minutes and one more for each 100 MB, whatever X says to wait: posts after this one
  // on X wait for it.
  const until = Date.now() + (10 + m.size / 1e8) * 60_000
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
  if (m.alt || sensitive) {
    // Tried twice: a photo without its alt text goes out anyway, and is not sent again for it. One
    // that is not for everyone never goes out unmarked.
    const what = sensitive ? 'X mark for sensitive media' : 'X alt text'
    const tell = () =>
      call(ctx, what, 'POST', `${API}/media/metadata`, {
        id,
        metadata: {
          alt_text: m.alt ? { text: cut(m.alt, 1000) } : undefined,
          sensitive_media_warning: sensitive && {
            [sensitive === 'graphic' ? 'graphic_violence' : 'adult_content']: true,
          },
        },
      })
    await tell()
      .catch(() => Bun.sleep(1000).then(tell))
      .catch((e) => {
        if (sensitive) throw e
        ctx.log(what, errMsg(e))
      })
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

/** The same with its short links as they were written. The one X adds for photos and videos goes. */
function asWritten(t: any) {
  let text = fullText(t)
  for (const l of [...(t.entities?.urls ?? []), ...(t.note_tweet?.entities?.urls ?? [])])
    text = text.replaceAll(l.url, l.media_key ? '' : (l.expanded_url ?? l.url))
  return text.trim()
}

/** What a file is, by its key: 3_ is a photo, 16_ a GIF and the rest are videos. */
const fileOf = (key: string): ReplyFile => ({
  kind: key.startsWith('3_') ? 'photo' : key.startsWith('16_') ? 'gif' : 'video',
})

/** The secret that ties a sign-in to its answer (PKCE), made again from `state` rather than kept. */
const verifier = (ctx: PlatformCtx, state: string) =>
  createHmac('sha256', appOf(ctx).secret).update(state).digest('base64url')

/** Sends the cover of a video alone in its post. It goes out without it when X does not take it. */
async function uploadCover(ctx: PlatformCtx, [film, ...more]: MediaFile[]) {
  const file = film.kind === 'video' && !more.length && (await film.still(1280))
  if (!file) return undefined
  const cover = { name: 'cover.jpg', kind: 'image', mime: 'image/jpeg', alt: '' } as const
  return uploadMedia(ctx, { ...cover, size: file.size, file }).catch((e) => {
    ctx.log('X video cover', errMsg(e))
    return null
  })
}

/** Gives a video that went up its subtitles. False when X does not take them: it goes out without. */
async function addSubtitles(ctx: PlatformCtx, { subtitles }: MediaFile, id: string) {
  if (!subtitles) return true
  const { lang, srt } = subtitles
  try {
    const file = new Blob([srt])
    const track = await uploadMedia(
      ctx,
      { name: 'subtitles.srt', kind: 'video', mime: 'text/srt', size: file.size, alt: '', file },
      'subtitles',
    )
    await call(ctx, 'X subtitles', 'POST', `${API}/media/subtitles`, {
      id,
      media_category: 'TweetVideo',
      subtitles: {
        id: track,
        language_code: lang.toUpperCase(),
        display_name: languageName(lang),
      },
    })
    return true
  } catch (e) {
    ctx.log('X subtitles', errMsg(e))
    return false
  }
}

/**
 * Sends the files of a post, which X keeps for a day. `bare`: a video went without its subtitles.
 * `cover`: null when X did not take it.
 */
async function sendFiles(ctx: PlatformCtx, { media: all, sensitive }: PublishPart) {
  const media = pickMedia(all, x.media)
  const [cover, files] = await Promise.all([
    uploadCover(ctx, media),
    uploadEach(media, (m) => uploadMedia(ctx, m, categoryOf(m), sensitive)),
  ])
  const added = await Promise.all(media.map((m, n) => addSubtitles(ctx, m, files[n])))
  return { cover, files, bare: added.includes(false) }
}

export const x: Platform = {
  id: 'x',
  name: 'X',
  short: 'X',
  limit: 280,
  longer:
    'Posts here have up to 280 characters. If you got X Premium since you connected, press Test connection to write longer ones.',
  maxCashtags: 1,
  likesCost: 'Looking for likes on X costs up to $0.02 of your API credits.',
  linkCost: 'X charges $0.20 in API credits for a post with a link, and $0.015 without one.',
  inboxEvery: 30,
  inboxNote:
    'Each check spends X API credits, so checks slow down (to every 4 hours at most) while no replies come in, and go back to this setting when one does or you post on X.',
  inboxBackoff: true,
  about: 'Post text, images and threads to your X account.',
  hint: 'Create an app at console.x.com, turn on sign-in for it as a Web App, and paste its Client ID and Client Secret.',
  stuck:
    'If X says only that something went wrong, the app has another Callback URI: open User authentication settings, and paste the Callback URL there again. The type of App has to be Web App.',
  fields: [
    { key: 'clientId', label: 'Client ID', secret: false, app: true },
    { key: 'clientSecret', label: 'Client Secret', secret: true, app: true },
  ],
  permissions: [
    {
      id: 'tweet.read',
      label: 'tweet.read',
      why: 'Read replies for the inbox and numbers for analytics.',
      need: 'required',
    },
    {
      id: 'tweet.write',
      label: 'tweet.write',
      why: 'Publish and delete posts, threads and replies.',
      need: 'required',
    },
    {
      id: 'users.read',
      label: 'users.read',
      why: 'Show which account Wingpost posts as, and who replied.',
      need: 'required',
    },
    { id: 'media', label: 'media', why: 'Upload images and videos.', need: 'required' },
    {
      id: 'offline.access',
      label: 'offline.access',
      why: 'Stay signed in: without it X signs Wingpost out after 2 hours.',
      need: 'required',
    },
    {
      id: 'tweet.moderate.write',
      label: 'tweet.moderate.write',
      why: 'Hide a reply, such as spam.',
      need: 'optional',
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
      text: 'Sign in at console.x.com. The X API is pay-per-use, so buy a few credits under Credits (X may add $20 to a first purchase by credit or debit card): posts (one with a link costs far more), reply checks and analytics spend them (you can turn reply checks off in Wingpost). Then open Apps and create one, with Pay Per Use and Production chosen. Any name works:',
      copy: { label: 'App name', value: 'Wingpost' },
      link: { href: 'https://console.x.com', label: 'Open console.x.com' },
    },
    {
      title: 'Turn on sign-in',
      text: `In the app, open User authentication settings, then Set up. Choose Web App, Automated App or Bot. If it asks for App permissions, choose Read and write. Paste this Callback URI, and your Wingpost address (${baseUrl}) as the Website URL, then save. Wingpost asks for the permissions below when you connect.`,
      copy: { label: 'Callback URI', value: callbackUrl },
      perms: true,
    },
    {
      title: 'Copy the Client ID and Client Secret',
      text: 'X shows both once you save (later under Keys and tokens, where a lost secret can be made again). Not the API key or the access token. Paste them under Paste your keys, then Connect. Every X account you add on this app signs in the same way.',
    },
  ],
  oauth: true,
  oneSignIn: true,
  granted: (ctx) => (ctx.token as Token | undefined)?.scopes,
  noLocalhost: true,
  threads: 'replies',
  poll: { options: 4, option: 25 },
  ai: 'all',
  sensitive: true,
  paid: true,
  replyFrom: ['following', 'mentioned', 'nobody'],
  firstComment: true,
  covers: true,
  subtitles: 'any',
  // X takes MP4 and MOV video, not WebM. Its docs still say photos or one video or GIF, but its API
  // takes any mix of them, as Typefully, Buffer and Publer post.
  media: {
    maxAlt: 1000,
    maxImages: 20,
    mixed: true,
    maxImageBytes: 5_000_000,
    maxSide: 8192,
    maxGifBytes: 15_000_000,
    videoTypes: ['video/mp4', 'video/quicktime'],
    noHevc: true,
    // 125 minutes on a paid account (see test).
    maxVideoSeconds: 1200,
  },

  async test(ctx) {
    const r = await call(
      ctx,
      'X account check',
      'GET',
      `${API}/users/me?user.fields=subscription_type,profile_image_url`,
    )
    // Renewed by another call meanwhile: the token this one began with is used up.
    const t = await newest(tokenOf(ctx))
    const who = { userId: must(r.data.id, 'X account check'), username: r.data.username }
    // Saved only when new: a call running meanwhile could not save the token it renews.
    if (t.userId !== who.userId || t.username !== who.username) ctx.saveToken({ ...t, ...who })
    // A paid account (Basic, Premium, PremiumPlus) may post up to 25,000 characters and longer videos.
    const paid = !!r.data.subscription_type && r.data.subscription_type !== 'None'
    return {
      id: r.data.id,
      name: r.data.name,
      handle: '@' + r.data.username,
      // The link is to a 48 px copy; this size is 200 px.
      picture: r.data.profile_image_url?.replace('_normal.', '_200x200.'),
      limit: paid ? 25_000 : undefined,
      media: paid ? { maxVideoSeconds: 125 * 60 } : undefined,
    }
  },

  // OAuth 2.0 with PKCE.
  async authorize(ctx, redirectUri, state) {
    // X looks at the Client ID before this code. It does not say so when only the secret is wrong.
    const grant_type = 'authorization_code'
    const asked = askToken(ctx, {
      grant_type,
      code: '-',
      redirect_uri: redirectUri,
      code_verifier: '-',
    })
    await refuseWrongApp(asked, 'X', KEYS)
    const u = new URL('https://x.com/i/oauth2/authorize')
    u.search = new URLSearchParams({
      response_type: 'code',
      client_id: appOf(ctx).id,
      redirect_uri: redirectUri,
      scope: ctx.scopes.join(' '),
      state,
      code_challenge: createHash('sha256').update(verifier(ctx, state)).digest('base64url'),
      code_challenge_method: 'S256',
    }).toString()
    return u.toString()
  },

  async callback(ctx, params, redirectUri) {
    signInRefused(params, 'X')
    const code = params.get('code')
    if (!code) throw new Error('X did not return a code')
    ctx.saveToken(
      await getToken(ctx, 'X sign-in', {
        grant_type: 'authorization_code',
        code,
        redirect_uri: redirectUri,
        code_verifier: verifier(ctx, params.get('state')!),
      }),
    )
    return this.test(ctx)
  },

  renew: fresh,

  early: {
    send: async (ctx, part) => JSON.stringify(await sendFiles(ctx, part)),
    holds: ({ media, sensitive }) => [
      sensitive,
      media.map((m) => [m.id, m.alt, m.cover, m.coverPhoto, m.subtitles]),
    ],
  },

  async publish(ctx, parts, progress) {
    const ids = [...progress.done]
    for (const [i, part] of parts.entries()) {
      if (ids[i]) continue // already live from an earlier try
      const body: any = { text: part.text }
      let note: string | undefined
      if (part.media.length) {
        const early = !i && progress.early && JSON.parse(progress.early)
        // One that went without its cover or subtitles is sent again: X may take them now.
        const sent =
          early && !early.bare && early.cover !== null ? early : await sendFiles(ctx, part)
        if (sent.bare) note = NO_SUBTITLES
        body.media = { media_ids: sent.files, preview_media_id: sent.cover || undefined }
        if (part.ai) body.made_with_ai = true
      }
      if (part.paid) body.paid_partnership = true
      if (part.poll)
        body.poll = { options: part.poll.options, duration_minutes: part.poll.days * 1440 }
      if (part.replyFrom)
        // X has no "nobody": people the post mentions still can.
        body.reply_settings = part.replyFrom === 'following' ? 'following' : 'mentionedUsers'
      if (i > 0) body.reply = { in_reply_to_tweet_id: ids[i - 1] }
      progress.sending(i)
      const post = () => call(ctx, 'X post', 'POST', `${API}/tweets`, body)
      // Should X refuse the cover, the video goes out without it.
      const plain = (e: unknown) => {
        if (!body.media?.preview_media_id || !(e instanceof ApiError) || e.status !== 400) throw e
        ctx.log('X video cover', errMsg(e))
        delete body.media.preview_media_id
        return post()
      }
      const r = await post()
        .catch(plain)
        .catch((e) => {
          // The part it replies to was deleted on X: every try would fail the same way.
          if (i && e instanceof ApiError && /deleted or not visible/i.test(e.message))
            throw new PartGoneError(
              `${i > 1 ? `Part ${i}` : 'The post'} was deleted on X, so the rest has nothing to reply to. Take X off this post, or delete the post.`,
            )
          if (e instanceof ApiError && /you are not permitted to perform/i.test(e.message))
            throw new ApiError(
              'X refused this post without saying why. Often it looks like spam to X, or there were too many posts in a short time. Try it by hand on x.com, or wait a while and press Retry.',
              403,
            )
          throw e
        })
      ids[i] = r.data?.id
      progress.created(i, ids[i], note)
    }
    const user = tokenOf(ctx).username ?? 'i'
    return { id: ids[0], url: `https://x.com/${user}/status/${ids[0]}` }
  },

  findLags: true,
  async find(ctx, { text, files, since, done }) {
    const { userId } = tokenOf(ctx)
    // X makes links short and adds one for the files: each counts as the same mark.
    const plain = (t: string) =>
      t
        .split(/\s+/)
        .map((word) => (/.\../.test(word) ? '🔗' : word))
        .join(' ')
        .trim()
    const words = plain(text)
    if (!userId || !words.replace(/[🔗\s]/gu, '')) return undefined
    const url = `${API}/users/${userId}/tweets?max_results=10&exclude=retweets&tweet.fields=note_tweet&start_time=${since.toISOString()}`
    const { data = [] } = await call(ctx, 'X posts', 'GET', url)
    const same = (t: string) => t === words || (files && t === `${words} 🔗`)
    return among(data, done, (t) => same(plain(fullText(t))))
  },

  async remove(ctx, { id }) {
    const r = await call(ctx, 'X delete', 'DELETE', `${API}/tweets/${id}`).catch((e) => {
      // Deleted on X already.
      if (e instanceof ApiError && e.status === 404) return null
      throw e
    })
    if (r?.data?.deleted === false) throw new ApiError('X did not delete the post', 400)
  },

  async hide(ctx, { id }, on) {
    // Signed in before Wingpost asked for it.
    const asked = tokenOf(ctx).scopes
    if (asked && !asked.includes('tweet.moderate.write'))
      throw new SetupError('Reconnect X to let Wingpost hide replies there, then try again.')
    await call(ctx, 'X hide', 'PUT', `${API}/tweets/${id}/hidden`, { hidden: on })
  },

  async repost(ctx, id) {
    const uid = tokenOf(ctx).userId ?? (await this.test(ctx)).id
    await call(ctx, 'X repost', 'POST', `${API}/users/${uid}/retweets`, { tweet_id: id })
  },

  async fetchReplies(ctx, since) {
    const uid = tokenOf(ctx).userId ?? (await this.test(ctx)).id
    const base = `${API}/users/${uid}/mentions?max_results=100&tweet.fields=author_id,created_at,conversation_id,note_tweet,entities,attachments&start_time=${new Date(Math.max(since.getTime(), Date.now() - 6 * 86400_000)).toISOString()}`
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
          text: asWritten(t),
          createdAt: new Date(t.created_at),
          replyRef: t.id,
          url: `https://x.com/i/status/${t.id}`,
          // Their pictures would have to be asked for as well: only what they are.
          files: (t.attachments?.media_keys ?? []).map(fileOf),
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

  replyPhoto: uploadMedia,
  async reply(ctx, replyRef, text, photo) {
    const r = await call(ctx, 'X reply', 'POST', `${API}/tweets`, {
      text: text || undefined,
      media: photo && { media_ids: [photo] },
      reply: { in_reply_to_tweet_id: replyRef },
    })
    return { id: r.data.id }
  },

  async votes(ctx, id) {
    const url = `${API}/tweets?ids=${id}&expansions=attachments.poll_ids&poll.fields=options`
    const [poll] = (await call(ctx, 'X poll', 'GET', url)).includes?.polls ?? []
    return poll ? votesOf(poll.options.map((o: any) => o.votes ?? 0)) : null
  },

  followers: async (ctx) =>
    (await call(ctx, 'X followers', 'GET', `${API}/users/me?user.fields=public_metrics`)).data
      ?.public_metrics?.followers_count,

  // $0.001 or $0.005 each in December 2026, for 100 at most.
  postsCost: 'at most $0.50 of your credits',
  async posts(ctx, since) {
    const { userId, username } = tokenOf(ctx)
    const q = new URLSearchParams({
      'max_results': '100',
      'exclude': 'replies,retweets',
      'tweet.fields': 'created_at,note_tweet,entities,attachments,article',
      ...(since && { start_time: since.toISOString() }),
    })
    const url = `${API}/users/${userId}/tweets?${q}`
    const { data = [] } = await call(ctx, 'X posts', 'GET', url)
    return data.map((t: any) => {
      // A photo's key begins with 3, a film's with 7 or 13, a GIF's with 16.
      const keys: string[] = t.attachments?.media_keys ?? []
      return {
        id: t.id,
        url: `https://x.com/${username ?? 'i'}/status/${t.id}`,
        at: new Date(t.created_at),
        // The words of an article are only a link to it.
        text: t.article?.title ?? asWritten(t),
        files:
          keys.length === 0
            ? undefined
            : !keys[0].startsWith('3_')
              ? 'video'
              : keys.length > 1
                ? 'photos'
                : 'photo',
      }
    })
  },

  /**
   * Posts come from the account's own timeline first: when it owns the app, X bills a post there a
   * fifth of one asked for by its id ($0.001 and $0.005 in December 2026). For another account it
   * is the same price, so at most twice the posts wanted are read there; the rest are asked for by id.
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
          saves: m.bookmark_count ?? 0,
          clicks: 0,
        }
      }
    }
    const left = () => ids.filter((id) => !out[id])
    try {
      const { userId } = tokenOf(ctx)
      if (userId) {
        const order = ids.map(BigInt).toSorted((a, b) => (a < b ? -1 : 1))
        const size = Math.min(100, Math.max(5, ids.length * 2))
        const base = `${API}/users/${userId}/tweets?max_results=${size}&exclude=replies,retweets&tweet.fields=public_metrics&since_id=${order[0] - 1n}&until_id=${order.at(-1)! + 1n}`
        let next: string | undefined
        for (
          let read = 0;
          left().length && (!read || read + size <= ids.length * 2);
          read += size
        ) {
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

const wordsOf = ({ text, media }: Pick<PublishPart, 'text' | 'media'>) =>
  text || media[0].alt || media[0].name.replace(/\.\w+$/, '')

/** X does not say so when an account may not publish articles through an app. */
const noArticle = (e: unknown, more = '') =>
  e instanceof ApiError && e.status === 403
    ? new ApiError(
        `${e.message.replace(/\.?$/, '.')}${more} X may take articles from apps only for accounts with Premium.`,
        403,
      )
    : e

const ARTICLE_PHOTOS = {
  maxImages: 20,
  maxImageBytes: 5_000_000,
  imageTypes: ['image/jpeg', 'image/png', 'image/webp'],
}

/**
 * Sends the pictures that the words of an article name by their address, as X shows only its own.
 * One that cannot be sent stays a link.
 */
async function sendPictures(ctx: PlatformCtx, { media, sensitive }: PublishPart, words: string) {
  const { pictures, first } = picturesIn(words)
  const sent = new Map<string, string>()
  const byUrl = new Map(pictures.map((p) => [p.url, p]))
  const most = ARTICLE_PHOTOS.maxImages - media.length
  await uploadEach([...byUrl.values()].slice(0, most), async ({ url, alt }) => {
    try {
      const got: Blob = await ctx.fetchPublic(url, 10_000_000)
      const mime = got.type.split(';')[0]
      const fits =
        ARTICLE_PHOTOS.imageTypes.includes(mime) && got.size <= ARTICLE_PHOTOS.maxImageBytes
      const file = fits ? got : await smaller(got)
      if (!file) throw new Error('It is no picture.')
      const name = decodeURIComponent(new URL(url).pathname.split('/').at(-1)!)
      const type = fits ? mime : 'image/jpeg'
      const m = { name, kind: 'image' as const, mime: type, size: file.size, alt, file }
      sent.set(url, await uploadMedia(ctx, m, 'tweet_image', sensitive))
    } catch (e) {
      ctx.log(`X article: ${url} stays a link`, errMsg(e))
    }
  })
  const cover = first && !media.length ? pictures[0].url : undefined
  return { sent, cover: cover && sent.has(cover) ? cover : undefined }
}

/**
 * An article: a title, and words with headings, lists and links. X opened them to every account in
 * December 2026.
 */
x.asArticle = {
  ...x,
  look: 'x-article',
  // X says no number; people counted 100,000.
  limit: 70_000,
  longer: undefined,
  maxCashtags: undefined,
  linkCost: undefined,
  threads: false,
  poll: undefined,
  ai: undefined,
  paid: undefined,
  replyFrom: undefined,
  covers: undefined,
  subtitles: undefined,
  early: undefined,
  media: {
    ...ARTICLE_PHOTOS,
    maxAlt: 1000,
    maxSide: 8192,
    noVideo: 'takes no videos in an article from an app.',
  },

  async publish(ctx, [part, ...comments], progress) {
    if (!progress.done[0]) {
      const words = wordsOf(part)
      const { body } = articleWords(words)
      const { others } = placed(body, part.media)
      const ids = await uploadEach(part.media, (m) =>
        uploadMedia(ctx, m, 'tweet_image', part.sensitive),
      )
      const [own, ...photos] = others.map((m) => ids[part.media.indexOf(m)])
      const between = new Map(
        part.media.flatMap((m, i) => (others.includes(m) ? [] : [[m.n!, ids[i]] as const])),
      )
      const { sent, cover: opens } = await sendPictures(ctx, part, words)
      const cover = own ?? (opens && sent.get(opens))
      const draft = await call(ctx, 'X article', 'POST', `${API}/articles/draft`, {
        title: articleWords(words).title,
        content_state: contentOf(words, { photos, between, sent, cover: opens }),
        cover_media: cover && { media_category: 'tweet_image', media_id: cover },
      }).catch((e) => {
        // Only a draft, which nobody else sees.
        throw sentNothing(noArticle(e))
      })
      const id = must(draft.data?.id, 'X article')
      progress.sending(0)
      const r = await call(ctx, 'X article', 'POST', `${API}/articles/${id}/publish`).catch((e) => {
        throw noArticle(e, ' Its draft is in Articles on x.com, where you can publish it by hand.')
      })
      progress.created(0, r.data?.post_id)
    }
    // The comment is a post like any other.
    return x.publish(ctx, [part, ...comments], progress)
  },

  async find(ctx, item) {
    if (item.i) return x.find!(ctx, item)
    const { userId } = tokenOf(ctx)
    if (!userId) return undefined
    const url = `${API}/users/${userId}/tweets?max_results=10&exclude=retweets&tweet.fields=article&start_time=${item.since.toISOString()}`
    const { data = [] } = await call(ctx, 'X posts', 'GET', url)
    const { title } = articleWords(wordsOf(item.parts[0]))
    return among(data, item.done, (t) => t.article?.title === title)
  },
}
