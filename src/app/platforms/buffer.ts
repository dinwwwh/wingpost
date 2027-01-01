import { errMsg } from '../../core/errors'
import { accountsThere, type TokenThere } from './accounts-there'
import { firstLink, linkApart, pinWords, tiktokWords, youtubeWords } from './count'
import { facebook } from './facebook'
import { google } from './google'
import { instagram } from './instagram'
import { loadCard } from './link-card'
import { carouselOf, carouselTitle, linkedin } from './linkedin'
import { pinterest } from './pinterest'
import { substack } from './substack'
import { threads } from './threads'
import { tiktok } from './tiktok'
import {
  type Account,
  among,
  ApiError,
  AuthExpiredError,
  fileName,
  jsonOrThrow,
  type Media,
  type MediaFile,
  type Metrics,
  must,
  PartlyRead,
  type Platform,
  type PlatformCtx,
  type PublishPart,
  type PublishResult,
  type RemoteReply,
  type Rules,
  sentNothing,
  SetupError,
  tagSpots,
  unclear,
  uploadEach,
} from './types'
import { x } from './x'
import { youtube } from './youtube'

// Buffer (buffer.com) posts through its own approved apps, and its free plan has 3 channels with an
// API key: no developer app, and no card for X. Each network is a platform of its own here, whose
// posts follow that network's rules. Its numbers are read once a day there, and its requests are
// few (1,000 per channel in 30 days on the free plan), so comments are looked for every 3 hours.

const BUFFER = 'https://api.buffer.com'
const UPLOADS = 'https://uploads.buffer.com/uploads'
/** One request there carries 100 MB at most: a larger file goes in parts of this size. */
const PIECE = 48 * 1024 * 1024

type Token = TokenThere & { organization: string }

/** A Buffer channel: one account on a network. */
type BChannel = {
  id: string
  service: string
  type: string
  name: string
  displayName: string | null
  avatar: string
  isDisconnected: boolean
  isLocked: boolean
  organizationId: string
  metadata: { subscriptionType?: string | null } | null
}
type BPost = {
  id: string
  status: 'draft' | 'error' | 'needs_approval' | 'scheduled' | 'sending' | 'sent'
  text: string
  externalLink: string | null
  error: { message: string } | null
  /** YouTube and Pinterest have a title besides the text. */
  metadata?: { title?: string | null } | null
}
const POST = 'id status text externalLink error { message }'

type Meta = Record<string, unknown>
/** What a network's part of a post says, and its words where those are not the whole text. */
type Said = Meta & { text?: string; note?: string; title?: string }

/** The names of YouTube's categories, as Buffer takes their numbers. */
const CATEGORIES: Record<string, number> = {
  'Film & Animation': 1,
  'Autos & Vehicles': 2,
  'Music': 10,
  'Pets & Animals': 15,
  'Sports': 17,
  'Travel & Events': 19,
  'Gaming': 20,
  'People & Blogs': 22,
  'Comedy': 23,
  'Entertainment': 24,
  'News & Politics': 25,
  'Howto & Style': 26,
  'Education': 27,
  'Science & Technology': 28,
  'Nonprofits & Activism': 29,
}

type Net = {
  /** Buffer's name for it: of its channels, and (`meta`) of its part of a post. */
  service: string
  meta: string
  native: Rules
  /** An account there is known by its @name. */
  handles?: boolean
  /** Shows a card for a link only when it is sent along. */
  cards?: boolean
  /** Shows the moment of a video picked as its cover. */
  covers?: boolean
  /** Its comments come to the inbox; with `like` they can be liked from here. */
  inbox?: 'like' | 'answer'
  media?: Partial<Media>
  rules?: Partial<Platform>
  say(ctx: PlatformCtx, part: PublishPart, more: PublishPart[]): Said | Promise<Said>
}

const first = (more: PublishPart[]) => (more[0] ? { firstComment: more[0].text } : {})
const isVideo = ({ media }: PublishPart) => media[0]?.kind === 'video'

const NETS: Net[] = [
  {
    service: 'twitter',
    meta: 'twitter',
    native: x,
    handles: true,
    inbox: 'like',
    media: { maxImages: 4, mixed: false },
    rules: { ai: 'all' },
    say: (_, { ai }) => ({ ...(ai && { isAiGenerated: true }) }),
  },
  {
    service: 'facebook',
    meta: 'facebook',
    native: facebook,
    cards: true,
    inbox: 'like',
    media: { maxImages: 10 },
    rules: { limit: 5000, commentLimit: 5000, threads: false, story: facebook.story },
    say: (_, { story }, more) => ({ type: story ? 'story' : 'post', ...first(more) }),
  },
  {
    service: 'instagram',
    meta: 'instagram',
    native: instagram,
    handles: true,
    covers: true,
    inbox: 'answer',
    media: { imageTypes: ['image/jpeg'], maxImageBytes: 8_000_000, maxImages: 10 },
    rules: {
      threads: false,
      ai: instagram.ai,
      story: instagram.story,
      collaborators: true,
      tags: true,
      reelsOnly: true,
      trial: true,
    },
    say: (_, p, more) => ({
      type: p.story ? 'story' : p.media.length === 1 && isVideo(p) ? 'reel' : 'post',
      shouldShareToFeed: !p.reelsOnly,
      ...(p.ai && { isAiGenerated: true }),
      ...(p.collaborators?.length && { collaborators: p.collaborators }),
      ...(p.trial && { trialReelGraduationStrategy: 'automatic' }),
      ...first(more),
      ...(p.tags?.length &&
        isVideo(p) && { note: 'Buffer tags people only on photos, so nobody is tagged.' }),
    }),
  },
  {
    service: 'threads',
    meta: 'threads',
    native: threads,
    handles: true,
    cards: true,
    inbox: 'answer',
    media: { imageTypes: ['image/jpeg', 'image/png'], maxImages: 10 },
    rules: { topic: true },
    say: (_, { topic }) => ({ ...(topic && { topic }) }),
  },
  {
    service: 'linkedin',
    meta: 'linkedin',
    native: linkedin,
    cards: true,
    inbox: 'like',
    media: { maxImageBytes: 8_000_000, maxImages: 9 },
    rules: { threads: false, commentLimit: 1250, carousel: linkedin.carousel, noCard: true },
    say: (_, __, more) => first(more),
  },
  {
    service: 'tiktok',
    meta: 'tiktok',
    native: tiktok,
    handles: true,
    covers: true,
    inbox: 'like',
    // TikTok itself takes no PNG.
    media: { imageTypes: ['image/jpeg', 'image/webp'] },
    rules: { ai: 'all', paid: true },
    say(_, p) {
      const words = isVideo(p) ? undefined : tiktokWords(p.text)
      return {
        ...(words && { text: words.description }),
        ...(words?.title && { title: words.title }),
        ...(p.ai && { isAiGenerated: true }),
        ...(p.paid && { isBrandedContent: true }),
      }
    },
  },
  {
    service: 'pinterest',
    meta: 'pinterest',
    native: pinterest,
    handles: true,
    covers: true,
    rules: { limit: 500, board: async (ctx) => (await boards(ctx)).map((b) => b.name) },
    async say(ctx, { text, board }) {
      const all = await boards(ctx)
      const [usual] = all
      if (!usual)
        throw new SetupError('The Pinterest account has no board. Make one there, then retry.')
      const { title, description, link } = pinWords(text)
      const on = board ? all.find((b) => b.name === board) : usual
      return {
        // Buffer takes no pin without words.
        text: description || title || link || '',
        ...(title && { title }),
        ...(link && { url: link }),
        boardServiceId: (on ?? usual).id,
        ...(!on && {
          note: `It went to “${usual.name}”: the account has no board named “${board}”. Move it there.`,
        }),
      }
    },
  },
  {
    service: 'googlebusiness',
    meta: 'google',
    native: google,
    inbox: 'answer',
    rules: { button: true },
    say(_, { text, button, media }) {
      const { words, link } = linkApart(text, button)
      return {
        // A link alone is said, as a post needs words or a photo.
        text: words || (media.length ? '' : text),
        type: 'whats_new',
        ...((link || button) && { detailsWhatsNew: { button: button ?? 'learn_more', link } }),
      }
    },
  },
  {
    service: 'youtube',
    meta: 'youtube',
    native: youtube,
    inbox: 'answer',
    rules: {
      ai: 'all',
      silent: true,
      visibility: youtube.visibility,
      category: async () => Object.keys(CATEGORIES),
      firstComment: false,
    },
    say(_, { text, media: [video], ai, silent, visibility, category }) {
      const { title, description } = youtubeWords(text || video.name.replace(/\.\w+$/, ''))
      const { seconds, width, height } = video
      const short = seconds && seconds <= 180 && width && height && height >= width
      return {
        text: description,
        title,
        categoryId: String(CATEGORIES[category ?? ''] ?? CATEGORIES['People & Blogs']),
        type: short ? 'short' : 'regularVideo',
        privacy: visibility ?? 'public',
        notifySubscribers: !silent,
        ...(ai && { isAiGenerated: true }),
      }
    },
  },
  {
    service: 'substack',
    meta: 'substack',
    native: substack,
    cards: true,
    say: () => ({}),
  },
]
const idOf = (net: Net) => `buffer-${net.native.id}`

const auth = (ctx: PlatformCtx) => {
  const key = (ctx.keys.apiKey ?? '').trim()
  if (!key) throw new SetupError('Paste your Buffer API key.')
  return { authorization: `Bearer ${key}` }
}
const wrongKey = () =>
  new AuthExpiredError('Buffer rejected the API key. Paste a new one from Buffer.')
const mayNot = () =>
  new SetupError('The Buffer API key may not do this. Make one there with every permission.')

/** Asks Buffer's API (GraphQL), which also answers 200 when something is wrong. */
async function ask(
  ctx: PlatformCtx,
  what: string,
  query: string,
  variables: Record<string, unknown> = {},
): Promise<any> {
  const res = await ctx.fetch(BUFFER, {
    method: 'POST',
    headers: { ...auth(ctx), 'content-type': 'application/json' },
    body: JSON.stringify({ query, variables }),
  })
  if (res.status === 401) throw wrongKey()
  const wait = Number(res.headers.get('retry-after'))
  // The limit of a day or of 30 days: a post should not go out weeks late by itself.
  if (res.status === 429 && wait > 3600)
    throw new SetupError(
      'Your Buffer plan allows no more requests for now. Buy API credits in Buffer, or try again later.',
    )
  const got = await jsonOrThrow(res, what)
  const e = got.errors?.[0]
  const code = e?.extensions?.code
  if (code?.startsWith('UNAUTH')) throw wrongKey()
  if (code === 'FORBIDDEN') throw mayNot()
  if (e) {
    const said = `${what} failed: ${e.message}`
    // Trouble at Buffer does not say whether the post was made.
    if (!code || /^(UNEXPECTED|INTERNAL_SERVER_ERROR)$/.test(code)) throw new Error(said)
    throw Object.assign(
      new ApiError(said, { NOT_FOUND: 404, RATE_LIMIT_EXCEEDED: 429 }[code as string] ?? 400),
      { retryAfterMs: (e.extensions.retryAfterSeconds ?? 0) * 1000 || undefined },
    )
  }
  return must(got.data, what)
}

const tokenOf = (ctx: PlatformCtx): Token => {
  const t = ctx.token as Token | undefined
  if (!t?.accountId) throw new SetupError('Test the channel first, to pick the Buffer channel.')
  return t
}

const CHANNELS = `query ($org: OrganizationId!) {
  channels(input: { organizationId: $org }) {
    id service type name displayName avatar isDisconnected isLocked organizationId
    metadata { ... on TwitterMetadata { subscriptionType } }
  }
}`

async function boards(ctx: PlatformCtx): Promise<{ id: string; name: string }[]> {
  const query = `query ($id: ChannelId!) {
    channel(input: { id: $id }) { metadata { ... on PinterestMetadata { boards { serviceId name } } } }
  }`
  const { channel } = await ask(ctx, 'Buffer boards', query, { id: tokenOf(ctx).accountId })
  return (channel.metadata?.boards ?? []).map((b: any) => ({
    id: b.serviceId,
    name: b.name.normalize('NFC').trim(),
  }))
}

const base64 = (s: string) => Buffer.from(s).toString('base64')
/** Puts a file in Buffer's storage (the protocol is tus) and returns its id. Nothing is out yet. */
async function upload(
  ctx: PlatformCtx,
  m: Pick<MediaFile, 'name' | 'mime' | 'file'>,
): Promise<string> {
  const what = 'Buffer upload'
  const { file } = m
  const tus = { ...auth(ctx), 'tus-resumable': '1.0.0' }
  const bytes = { ...tus, 'content-type': 'application/offset+octet-stream' }
  const answer = async (res: Response) => {
    if (res.status === 401) throw wrongKey()
    if (res.status === 403) throw mayNot()
    return jsonOrThrow(res, what)
  }
  try {
    const named = {
      'upload-length': String(file.size),
      'upload-metadata': `filename ${base64(fileName(m))},organizationId ${base64(tokenOf(ctx).organization)}`,
    }
    const whole = file.size <= PIECE
    const res = await ctx.fetch(UPLOADS, {
      method: 'POST',
      headers: { ...(whole ? bytes : tus), ...named },
      ...(whole && { body: file }),
    })
    const at = res.headers.get('location')
    let got = await answer(res)
    if (!whole) {
      const url = new URL(must(at, what), UPLOADS)
      for (let from = 0; from < file.size; from += PIECE)
        got = await answer(
          await ctx.fetch(url, {
            method: 'PATCH',
            headers: { ...bytes, 'upload-offset': String(from) },
            body: file.slice(from, from + PIECE),
          }),
        )
    }
    return must(got.id, what)
  } catch (e) {
    throw sentNothing(e)
  }
}

/** The card of the first link, which these networks show only when it comes along. */
async function cardOf(ctx: PlatformCtx, url: string) {
  const got = await loadCard(ctx.fetchPublic, url).catch((e) => {
    ctx.log('link card', errMsg(e))
  })
  if (!got?.card.title) return { url }
  const { card, pic } = got
  const id =
    pic &&
    (await upload(ctx, { name: 'card', mime: pic.type, file: pic }).catch((e) => {
      ctx.log('link card picture', errMsg(e))
    }))
  return {
    url,
    title: card.title,
    description: card.description,
    ...(id && { thumbnail: { id } }),
  }
}

const same = (a: string, b: string) =>
  a.replace(/\s+/g, ' ').trim() === b.replace(/\s+/g, ' ').trim()

/** Waits until Buffer is done with the post: about 10 minutes, in few requests. */
async function settled(ctx: PlatformCtx, post: BPost, name: string): Promise<BPost> {
  for (let n = 0; post.status === 'scheduled' || post.status === 'sending'; n++) {
    if (n > 24)
      throw new ApiError(`Buffer is still posting to ${name}. Wingpost will look again.`, 503)
    await ctx.wait(Math.min(1000 * 2 ** n, 30_000))
    const query = `query ($id: PostId!) { post(input: { id: $id }) { ${POST} } }`
    post = (await ask(ctx, 'Buffer post', query, { id: post.id })).post
  }
  return post
}

/** What people wrote under the posts of an account, and the answers to it. */
function comments({ inbox, native, handles }: Net): Partial<Platform> {
  const { name } = native
  const onGoogle = native.id === 'google'
  const act = async (ctx: PlatformCtx, what: string, mutation: string, input: Meta) => {
    const query = `mutation ($input: ${mutation[0].toUpperCase()}${mutation.slice(1)}Input!) {
      ${mutation}(input: $input) {
        ... on MutationError { message }
        ... on LimitReachedError { usageLimit { resetsAt } }
      }
    }`
    const got = (await ask(ctx, what, query, { input: { ...input, engagementType: 'comment' } }))[
      mutation
    ]
    if (!got.message) return
    const said = `${what} failed: ${got.message}`
    const { resetsAt } = got.usageLimit ?? {}
    if (!resetsAt) throw new ApiError(said, 400)
    // The answers or likes of a day: the next ones can go out after midnight (UTC).
    throw Object.assign(new ApiError(said, 429), {
      retryAfterMs: Math.max(0, Date.parse(resetsAt) - Date.now()),
      onlyThis: true,
    })
  }
  return {
    inboxEvery: 180,
    inboxNote: `Each check is a request for every 100 comments, and Buffer's free plan allows 1,000 for each channel in 30 days, posts included.`,

    async fetchReplies(ctx, since) {
      const out: RemoteReply[] = []
      const { accountId, organization } = tokenOf(ctx)
      const query = `query ($org: OrganizationId!, $channel: ChannelId!, $since: DateTime!, $after: String) {
        engagementInboxByChannelIds(first: 100, after: $after, input: {
          organizationId: $org
          channelIds: [$channel]
          engagementType: comment
          filters: { publishedAt: { from: $since } }
          sort: [{ field: publishedAt, direction: desc }]
        }) {
          pageInfo { hasNextPage endCursor }
          edges { node { ... on Comment {
            id text publishedAt createdAt parentId postId publicUrl isOwnEngagement isHidden isDeleted publishingStatus { status }
            author { name username }
            assets { type thumbnail }
            metadata { ... on GoogleBusinessCommentMetadata { userRating } }
          } } }
        }
      }`
      // Buffer itself reads some networks only every 6 hours, so one new to it can be older.
      const from = new Date(+since - 24 * 3600_000).toISOString()
      const all: any[] = []
      let failed: unknown
      try {
        for (let after: string | null = null; ;) {
          const { engagementInboxByChannelIds: got }: any = await ask(
            ctx,
            'Buffer comments',
            query,
            { org: organization, channel: accountId, since: from, after },
          )
          all.push(...got.edges.map((e: any) => e.node))
          if (!got.pageInfo.hasNextPage) break
          after = got.pageInfo.endCursor
        }
      } catch (e) {
        failed = e
      }
      const shown = all.filter(
        (c) =>
          !c.isDeleted &&
          !c.isHidden &&
          // Of your own, only answers, and not one that failed on its way from Buffer.
          (!c.isOwnEngagement ||
            (c.parentId && (c.publishingStatus?.status ?? 'published') === 'published')),
      )
      const here = new Set(shown.map((c) => c.id))
      for (const c of shown) {
        const rating = c.metadata?.userRating
        const stars = rating ? `${'★'.repeat(rating).padEnd(5, '☆')} ` : ''
        const files = (c.assets ?? [])
          .filter((a: any) => a.type !== 'document')
          .map((a: any) => ({
            kind: a.type === 'video' ? 'video' : 'photo',
            picture: a.thumbnail || undefined,
          }))
        const reply = {
          remoteId: c.id,
          text: `${stars}${c.text ?? ''}`.trim(),
          createdAt: new Date(c.publishedAt ?? c.createdAt),
          url: c.publicUrl || undefined,
          files,
        }
        if (c.isOwnEngagement) {
          out.push({ ...reply, mine: true, postRemoteId: c.parentId })
          continue
        }
        const { username, name: who } = c.author
        out.push({
          ...reply,
          threadKey: `buffer:${onGoogle ? c.id : `${username || who || c.id}:${c.postId}`}`,
          // What it answers, if that was read now too: an answer sent from here has another id.
          postRemoteId: here.has(c.parentId) ? c.parentId : c.postId,
          authorName: who || username || 'Someone',
          authorHandle: handles && username ? `@${username}` : undefined,
          replyRef: c.id,
        })
      }
      if (failed) throw new PartlyRead(out, failed)
      return out
    },

    async reply(ctx, id, text) {
      await act(ctx, `Buffer ${name} reply`, 'replyToEngagement', { engagementId: id, text })
      // Buffer does not tell the id of the answer.
      return { id: `${id}#${crypto.randomUUID()}` }
    },

    like:
      inbox === 'like'
        ? (ctx, { id }, on) =>
            act(ctx, `Buffer ${name} like`, 'reactToEngagement', {
              engagementId: id,
              reactionType: 'like',
              action: on ? 'add' : 'remove',
            })
        : undefined,
  }
}

/** A network Buffer posts to, built on the rules of Wingpost's own platform for it. */
function through(net: Net): Platform {
  const { native, service } = net
  const { name } = native
  const thread = native.threads === 'replies'
  const labelOf = (c: BChannel) => (net.handles ? `@${c.name}` : c.displayName || c.name)

  async function list(ctx: PlatformCtx) {
    const { account } = await ask(ctx, 'Buffer account', '{ account { organizations { id } } }')
    const all: BChannel[] = []
    for (const { id: org } of account.organizations)
      all.push(...(await ask(ctx, 'Buffer channels', CHANNELS, { org })).channels)
    return {
      mine: all.filter((c) => c.service === service),
      others: all.filter((c) => c.service !== service),
    }
  }

  const tokenFor = (accountId: string, all: Awaited<ReturnType<typeof list>>): TokenThere => ({
    accountId,
    accounts: all.mine.map((c) => ({ id: c.id, name: labelOf(c) })),
    others: all.others.flatMap((c) => {
      const on = NETS.find((n) => n.service === c.service)
      return on
        ? { platform: idOf(on), id: c.id, name: `${c.displayName || c.name} on ${on.native.name}` }
        : []
    }),
  })

  async function use(
    ctx: PlatformCtx,
    c: BChannel,
    all: Awaited<ReturnType<typeof list>>,
  ): Promise<Account> {
    if (c.isDisconnected)
      throw new SetupError(
        `Buffer needs ${labelOf(c)} reconnected. Reconnect it in Buffer, then test again.`,
      )
    if (c.isLocked)
      throw new SetupError(
        `${labelOf(c)} is locked in Buffer, as your plan there has fewer channels. Unlock it, then test again.`,
      )
    // Buffer only reminds the person of posts there.
    if (service === 'instagram' && c.type === 'profile')
      throw new SetupError(
        `${labelOf(c)} is a personal Instagram account, which takes no posts from apps. Make it a business or creator account in the Instagram app, reconnect it in Buffer, then test again.`,
      )
    if (c.type === 'group')
      throw new SetupError(`${labelOf(c)} is a group, and Facebook lets no app post to groups.`)
    const token: Token = { ...tokenFor(c.id, all), organization: c.organizationId }
    ctx.saveToken(token)
    return {
      id: c.id,
      name: c.displayName || c.name,
      handle: net.handles ? `@${c.name}` : undefined,
      picture: c.avatar || undefined,
      // Who pays X may write longer posts.
      limit: /basic|premium/i.test(c.metadata?.subscriptionType ?? '') ? 25_000 : undefined,
    }
  }

  // Files go to Buffer, so this server need not be reachable from the internet.
  const sent = { byUrl: undefined, jpeg: undefined, stillGifs: undefined }
  const media: Media = {
    ...native.media,
    ...sent,
    maxGifBytes: 15_000_000,
    maxVideoBytes: Math.min(native.media.maxVideoBytes ?? Infinity, 1_000_000_000),
    ...net.media,
  }

  /** The files of a part, uploaded there. */
  const filesOf = (ctx: PlatformCtx, { media, carousel, text, tags = [] }: PublishPart) =>
    carousel
      ? carouselOf(media)
          .then((file) => upload(ctx, { name: 'photos.pdf', mime: file.type, file }))
          .then((id) => [{ document: { id, title: carouselTitle(text) } }])
      : uploadEach(media, async (m) => {
          const id = await upload(ctx, m)
          if (m.kind === 'video')
            return {
              video: {
                id,
                ...(net.covers &&
                  m.cover != null && {
                    metadata: { thumbnailOffset: Math.round(m.cover * 1000) },
                  }),
              },
            }
          const userTags =
            m === media[0]
              ? tagSpots(tags).map(({ username, ...at }) => ({ handle: username, ...at }))
              : []
          return {
            image: {
              id,
              ...((m.alt || userTags.length > 0) && {
                metadata: { altText: m.alt, ...(userTags.length && { userTags }) },
              }),
            },
          }
        })

  /** The parts without what the person's plan at Buffer lacks, which could cost the whole post. */
  async function planned(ctx: PlatformCtx, parts: PublishPart[]) {
    const [{ media, tags = [], ...part }, ...more] = parts
    const comment = !thread && more.length > 0
    const ig = service === 'instagram'
    if (!comment && !(ig && (tags.length || media.some((m) => m.cover != null)))) return { parts }
    const query = '{ account { organizations { id entitlements } } }'
    const plan = await ask(ctx, 'Buffer plan', query).catch(() => undefined)
    const has = (what: string) =>
      plan?.account.organizations
        .find((o: any) => o.id === tokenOf(ctx).organization)
        ?.entitlements.includes(what) ?? true
    const noComment =
      comment && !has(service === 'linkedin' ? 'firstCommentLinkedin' : 'firstComment')
    const noTags = ig && tags.length > 0 && !has('tagUsersInImages')
    const noCover = ig && !has('customVideoThumbnailInstagram')
    const lost = [noComment && 'first comment', noTags && 'tagged people'].filter(Boolean)
    return {
      parts: [
        {
          ...part,
          tags: noTags ? [] : tags,
          // Every video has one, picked or not: nothing to tell.
          media: noCover ? media.map((m) => ({ ...m, cover: undefined })) : media,
        },
        ...(noComment ? [] : more),
      ],
      note: lost.length ? `Your Buffer plan has no ${lost.join(' and no ')}: it went without.` : '',
    }
  }

  /** A post as Buffer takes it, and what has to be told about it. */
  async function inputOf(ctx: PlatformCtx, all: PublishPart[], early?: string) {
    const { parts, note: lost } = await planned(ctx, all)
    const [part, ...more] = parts
    const { note, text = part.text, ...said } = await net.say(ctx, part, more)
    const [assets, ...rest] = await Promise.all(
      parts.map((p, i) => (!i && early ? JSON.parse(early) : filesOf(ctx, p))),
    )
    const link = net.cards && !assets.length && !part.noCard && firstLink(text)
    const meta = {
      ...said,
      ...(link && { linkAttachment: await cardOf(ctx, link) }),
      ...(thread &&
        more.length > 0 && {
          thread: [{ text, assets }, ...more.map((p, i) => ({ text: p.text, assets: rest[i] }))],
        }),
    }
    const notes = [
      lost,
      note,
      net.covers &&
        part.media.some((m) => m.coverPhoto) &&
        'Buffer takes no photo as a cover, so the video shows a moment of its own.',
    ].filter(Boolean)
    return {
      note: notes.join(' ') || undefined,
      input: {
        channelId: tokenOf(ctx).accountId,
        schedulingType: 'automatic',
        mode: 'shareNow',
        text,
        assets,
        ...(Object.keys(meta).length > 0 && { metadata: { [net.meta]: meta } }),
      },
    }
  }

  async function create(ctx: PlatformCtx, input: unknown): Promise<BPost> {
    const what = `Buffer ${name} post`
    const query = `mutation ($input: CreatePostInput!) {
      createPost(input: $input) {
        __typename
        ... on PostActionSuccess { post { ${POST} } }
        ... on MutationError { message }
      }
    }`
    const { createPost: got } = await ask(ctx, what, query, { input })
    if (got.post) {
      must(got.post.id, what)
      return got.post
    }
    const said = `${what} failed: ${got.message}`
    // Trouble at Buffer does not say whether the post was made.
    if (/^(UnexpectedError|RestProxyError)$/.test(got.__typename)) throw new Error(said)
    throw new ApiError(said, 400)
  }

  /** The end of a post that Buffer took. */
  function ended(post: BPost): BPost {
    if (post.status === 'sent') return post
    if (post.status === 'error')
      throw new ApiError(
        `Buffer could not post to ${name}: ${post.error?.message ?? 'no reason given'}`,
        400,
      )
    throw new SetupError(
      `Buffer keeps the ${name} post until someone approves it there. Delete it there, and use the key of someone who may post.`,
    )
  }

  return {
    // Not all of the network's own: no more than goes through Buffer.
    short: native.short,
    limit: native.limit,
    photoText: native.photoText,
    maxLinks: native.maxLinks,
    maxHashtags: native.maxHashtags,
    maxCashtags: native.maxCashtags,
    maxMentions: native.maxMentions,
    bioLink: native.bioLink,
    threads: native.threads,
    id: idOf(net),
    name: `${name} via Buffer`,
    look: native.look ?? native.id,
    firstComment: native.firstComment,
    about: `Post to ${name} through Buffer's approved app: no ${name} developer app needed. Buffer is free for 3 channels.`,
    hint: `Connect your ${name} account in Buffer, make an API key there, and paste it here. One key serves every channel in your Buffer account.`,
    fields: [{ key: 'apiKey', label: 'Buffer API key', secret: true, app: true }],
    appOf: 'Buffer',
    commentsWithPost: true,
    addAnother: `connect another ${name} account in Buffer first`,
    permissions: [
      {
        id: 'posts:write',
        label: 'Posts, account and assets',
        why: 'Send posts with their photos and videos, and see how they went.',
        need: 'required',
      },
      {
        id: 'insightsRead',
        label: 'Insights',
        why: 'Views and likes for analytics, which Buffer reads once a day.',
        need: 'optional',
        feature: 'analytics',
      },
      ...(net.inbox
        ? [
            {
              id: 'engagements:read, engagements:write',
              label: 'Engagements',
              why: `Read ${service === 'googlebusiness' ? 'reviews' : 'comments'} for the inbox, and answer them.`,
              need: 'optional' as const,
              feature: 'inbox' as const,
            },
          ]
        : []),
    ],
    guide: () => [
      {
        title: `Connect ${name} in Buffer`,
        text: `Sign up at buffer.com (free for 3 channels) and connect your ${name} account there.${
          service === 'instagram'
            ? ' It must be a business or creator account.'
            : service === 'youtube'
              ? ' Videos go out as not made for kids.'
              : ''
        }`,
        link: { href: 'https://publish.buffer.com/channels', label: 'Open Buffer' },
      },
      {
        title: 'Make an API key',
        text: 'In its settings, under API, create a key with every permission it offers. The free plan has one key: if yours is in use, give that one here too. Paste it under Paste your keys, then Test: Wingpost finds your account.',
        link: { href: 'https://publish.buffer.com/settings/api', label: 'Open API settings' },
        perms: true,
      },
      {
        title: 'More accounts',
        text: 'Connect them in Buffer, then Test here: each one gets a button to add it.',
      },
    ],
    oauth: false,
    noRemove: `Buffer cannot delete a post that is out. Delete it on ${name}.`,
    covers: net.covers,
    commentLimit: native.commentLimit,
    ...net.rules,
    media,
    story: net.rules?.story && { ...net.rules.story, ...sent, ...net.media },

    ...accountsThere('Buffer', name, { list, use, tokenFor }),
    ...(net.inbox && comments(net)),

    // Buffer keeps a file no post uses for seven days.
    early: {
      send: async (ctx, part) => {
        const { parts } = await planned(ctx, [part])
        return JSON.stringify(await filesOf(ctx, parts[0]))
      },
      holds: ({ media, tags }) => [tags, media.map((m) => [m.id, m.alt, m.cover])],
    },

    async publish(ctx, parts, progress) {
      const { story } = parts[0]
      // Each file of a story is a post of its own.
      const posts = story ? parts.map((p) => [p]) : [parts]
      let out: PublishResult | undefined
      for (const [i, one] of posts.entries()) {
        let id = progress.done[i]
        let url: string | undefined
        let note: string | undefined
        if (!id) {
          const made = await inputOf(ctx, one, i ? undefined : progress.early)
          ;({ note } = made)
          progress.sending(i)
          const post = await create(ctx, made.input)
          const end = await settled(ctx, post, name).catch((e) => {
            // Buffer has the post: it is looked for from now on.
            throw unclear(e)
          })
          ;({ id } = ended(end))
          url = end.externalLink ?? undefined
        }
        // Its thread and first comment went with it.
        for (const k of one.keys())
          if (!progress.done[i + k])
            progress.created(i + k, k ? `${id}#${k}` : id, k ? undefined : note)
        out ??= { id, url }
      }
      return out!
    },

    // Buffer has the link a little later than the post, on some networks.
    async lateLink(ctx, made) {
      const query = `query ($id: PostId!) { post(input: { id: $id }) { ${POST} } }`
      const { post } = await ask(ctx, 'Buffer post', query, { id: made })
      return post.externalLink ? { id: made, url: post.externalLink } : undefined
    },

    async find(ctx, { i, parts, since, done }) {
      const part = parts[0].story ? parts[i] : parts[0]
      const { text = part.text, title = '' } = await net.say(ctx, part, [])
      const query = `query ($org: OrganizationId!, $channel: ChannelId!, $since: DateTime!) {
        posts(first: 50, input: {
          organizationId: $org
          filter: { channelIds: [$channel], createdAt: { start: $since } }
          sort: [{ field: createdAt, direction: desc }]
        }) { edges { node { ${POST} metadata {
          ... on YoutubePostMetadata { title }
          ... on PinterestPostMetadata { title }
        } } } }
      }`
      const { accountId, organization } = tokenOf(ctx)
      const { posts } = await ask(ctx, 'Buffer posts', query, {
        org: organization,
        channel: accountId,
        since: new Date(+since - 60_000).toISOString(),
      })
      const list: BPost[] = posts.edges.map((e: any) => e.node)
      const there = list.filter((p) => p.status !== 'error')
      const id = among(
        there,
        done,
        (p) => same(p.text, text) && same(p.metadata?.title ?? '', title),
      )
      if (!id) return id
      const end = await settled(
        ctx,
        there.find((p) => p.id === id)!,
        name,
      )
      return end.status === 'sent' ? id : null
    },

    async metrics(ctx, ids) {
      const out: Record<string, Metrics> = {}
      const wanted = new Set(ids)
      const query = `query ($org: OrganizationId!, $channel: ChannelId!, $after: String) {
        posts(first: 100, after: $after, input: {
          organizationId: $org
          filter: { channelIds: [$channel], status: [sent] }
          sort: [{ field: dueAt, direction: desc }]
        }) {
          pageInfo { hasNextPage endCursor }
          edges { node { id metrics { type value } } }
        }
      }`
      const { accountId, organization } = tokenOf(ctx)
      for (let after: string | null = null, page = 0; wanted.size && page < 10; page++) {
        const { posts }: any = await ask(ctx, 'Buffer numbers', query, {
          org: organization,
          channel: accountId,
          after,
        })
        for (const { node } of posts.edges) {
          // None yet: Buffer reads them a day after the post.
          if (!wanted.delete(node.id) || !node.metrics) continue
          const m = Object.fromEntries(node.metrics.map((x: any) => [x.type, x.value]))
          out[node.id] = {
            impressions: m.impressions || m.views || 0,
            likes: m.reactions ?? 0,
            reposts: (m.reposts ?? 0) + (m.shares ?? 0) + (m.quotes ?? 0),
            replies: m.comments ?? 0,
            saves: m.saves ?? 0,
            clicks: m.clicks ?? 0,
            ...(m.averageTimeWatched && { watchedSeconds: m.averageTimeWatched }),
          }
        }
        if (!posts.pageInfo.hasNextPage) break
        after = posts.pageInfo.endCursor
      }
      return out
    },
  }
}

export const BUFFER_PLATFORMS: Platform[] = NETS.map(through)
