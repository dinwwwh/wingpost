import { errMsg } from '../../core/errors'
import { cut, tagCount, withMention } from './count'
import {
  asTester,
  audienceOf,
  claimed,
  CLAIMS,
  filesOnMeta,
  insights,
  lostStory,
  mediaLink,
  type MetaApi,
  metaApi,
  metaDelete,
  type MetaToken,
  metricsOf,
  needsPublicUrl,
  NoDownload,
  NoInsights,
  NoSuchUser,
  NotThere,
  onAccount,
  reachable,
  watching,
} from './meta'
import {
  answersTo,
  ApiError,
  jsonOrThrow,
  type Media,
  type MediaFile,
  must,
  PartGoneError,
  pickMedia,
  type Platform,
  type PlatformCtx,
  POLLS_10_MIN,
  pollWait,
  type Progress,
  type PublishPart,
  type PublishResult,
  type RemoteReply,
  tagSpots,
  toRead,
  uploadEach,
} from './types'

// The Instagram API with Instagram Login: a Business or Creator account, no Facebook Page.
const GRAPH = 'https://graph.instagram.com'
/** Where an answer goes and who it names. Conversations kept before it named anyone hold only the id. */
export const replyTo = (ref: string): { id: string; user?: string } =>
  ref.startsWith('{') ? JSON.parse(ref) : { id: ref }

const login = metaApi({
  name: 'Instagram',
  graph: GRAPH,
  api: `${GRAPH}/v26.0`,
  authorizeUrl: 'https://www.instagram.com/oauth/authorize',
  tokenUrl: 'https://api.instagram.com/oauth/access_token',
  keys: 'Instagram App ID or secret. Copy both again from API setup with Instagram login (not the Meta App ID).',
  exchange: 'ig_exchange_token',
  refresh: 'ig_refresh_token',
  statusFields: 'status_code,status',
  tries: POLLS_10_MIN,
})

export const instagram: Platform = {
  ...instagramPosting(login),
  id: 'instagram',
  name: 'Instagram',
  addAs: 'Instagram (older Meta app)',
  short: 'I',
  about:
    'Only with a Meta app made before November 2026; with a newer one, add plain Instagram instead. Wingpost cannot delete its posts.',
  guest: asTester(
    'Instagram Tester with their Instagram username',
    'in Instagram, open Settings, Website permissions, Apps and websites, then Tester invites',
  ),
  hint: 'Meta offers this sign-in only to apps made before November 2026. Add your account to yours as an Instagram tester, and paste its Instagram App ID and secret.',
  stuck:
    '“Invalid redirect_uri”: the Callback URL is missing in API setup with Instagram login, under Set up Instagram business login. “Insufficient developer role”: accept the tester invite in Instagram, in Settings, Website permissions, Apps and websites.',
  // Meta lets apps delete only posts of accounts connected through Facebook login.
  noRemove: 'Instagram does not let Wingpost delete posts. Delete it in the Instagram app.',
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
      why: 'Publish photos, carousels, reels and stories.',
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
      title: 'Open your Meta app for Instagram',
      text: 'Open My Apps, then an app made before November 2026 with the use case Manage messaging and content on Instagram. No such app? Remove this channel and add plain Instagram.',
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
  httpsCallback: 'always',
  authorize: login.authorize,
  granted: (ctx) => (ctx.token as MetaToken | undefined)?.scopes,

  async callback(ctx, params, redirectUri) {
    await login.signIn(ctx, params, redirectUri)
    return this.test(ctx)
  },

  async test(ctx) {
    const r = await login.api(
      ctx,
      'me',
      { fields: 'user_id,username,name,profile_picture_url' },
      'GET',
      'Instagram sign-in',
    )
    const me = r.data?.[0] ?? r
    must(me.user_id, 'Instagram sign-in')
    ctx.saveToken({
      ...login.tokenOf(ctx),
      userId: me.user_id,
      username: me.username,
    } satisfies MetaToken)
    return {
      id: me.user_id,
      name: me.name || me.username,
      handle: `@${me.username}`,
      picture: me.profile_picture_url,
    }
  },

  async renew(ctx) {
    await login.fresh(ctx)
  },
}

const UNREACHABLE =
  'Instagram does not let Wingpost post to this account. Open the Instagram app, and your Page in the Facebook app if it has one: they may ask you to confirm who you are, or to connect the two again. Then try again.'

/** The widest photo it shows, in pixels. */
const WIDEST = 1440

/**
 * Posting, the inbox and analytics on an Instagram account: the same calls through Instagram
 * login and through Facebook login, only the host and the token differ. `sendsVideos`: Meta also
 * takes a video itself, which it offers only with Facebook login.
 */
export function instagramPosting(meta: MetaApi, sendsVideos = false) {
  const { tokenOf, fresh, api, newest, ready, publish, lost } = meta
  /** A photo's container fields: its JPEG copy, and its alt text. */
  const photo = async (m: MediaFile) => ({
    image_url: await mediaLink(m, 'Instagram', WIDEST),
    alt_text: cut(m.alt, 1000) || undefined,
  })

  /** A video's container fields: its link, or that the file itself comes next. */
  const video = async (m: MediaFile): Promise<Record<string, string>> => {
    const url = await m.publicUrl()
    if (reachable(url)) return { video_url: url }
    if (sendsVideos) return { upload_type: 'resumable' }
    throw new ApiError(needsPublicUrl('Instagram'), 400)
  }

  /** The people tagged on its first file. A video in the feed takes no places, only names. */
  const tagged = ({ tags = [], media: [m], story }: PublishPart) =>
    tags.length
      ? JSON.stringify(
          m.kind === 'video' && !story ? tags.map((username) => ({ username })) : tagSpots(tags),
        )
      : undefined

  /**
   * Creates a media container, and sends its video where Meta does not download it; returns its id.
   * An error names the file, so it is clear which one to replace.
   */
  const container = async (
    ctx: PlatformCtx,
    user: string,
    params: Record<string, string | undefined>,
    m?: MediaFile,
  ): Promise<string> => {
    const what = `Instagram upload${m ? ` of ${m.name}` : ''}`
    const create = (p: typeof params) => api(ctx, `${user}/media`, p, 'POST', what)
    const { id, uri } = await create(params).catch(async (e) => {
      // Its Page may have no address any more: the post matters more than its place.
      if (params.location_id && e instanceof ApiError && e.status === 400 && !e.retryable) {
        const made = await create({ ...params, location_id: undefined }).catch(() => null)
        if (made) {
          ctx.place = undefined
          return made
        }
      }
      // The account itself: its Page has to be confirmed first, or is no longer joined to it.
      if (e instanceof NotThere) throw new ApiError(UNREACHABLE, e.status)
      throw e
    })
    if (m && params.upload_type) {
      const res = await ctx.fetch(must(uri, what), {
        method: 'POST',
        headers: {
          authorization: `OAuth ${tokenOf(ctx).token}`,
          offset: '0',
          file_size: String(m.file.size),
        },
        body: m.file,
      })
      await jsonOrThrow(res, what)
    }
    return id
  }

  /** A container that is ready to be published. A video Meta could not download is sent to it. */
  const made = async (
    ctx: PlatformCtx,
    user: string,
    params: Record<string, string | undefined>,
    m?: MediaFile,
  ): Promise<string> => {
    const make = async (p: typeof params) => {
      const id = await container(ctx, user, p, m)
      await ready(ctx, id, m?.name)
      return id
    }
    const { video_url, ...rest } = params
    return make(params).catch((e) => {
      if (!(sendsVideos && video_url && e instanceof NoDownload)) throw e
      return make({ ...rest, upload_type: 'resumable' })
    })
  }

  const linkTo = async (ctx: PlatformCtx, id: string): Promise<PublishResult> => {
    const post = await api(ctx, id, { fields: 'permalink' }).catch(() => null)
    return { id, url: post?.permalink }
  }

  /**
   * Who of `asked` is not among those invited to share a post: it goes out without a word about
   * them. Meta lists them only with Facebook login.
   */
  async function notInvited(ctx: PlatformCtx, id: string, asked: string[]): Promise<string[]> {
    if (!asked.length) return []
    const look = async () => {
      const { data } = await api(ctx, `${id}/collaborators`, { fields: 'username' })
      return asked.filter((x) => !data.some((c: any) => c.username.toLowerCase() === x))
    }
    try {
      if (!(await look()).length) return []
      // The list may be a moment behind.
      await pollWait(ctx, 2)
      return await look()
    } catch (e) {
      ctx.log('collaborators', errMsg(e))
      return []
    }
  }

  /** What a post in the feed is, ready to be published within a day. */
  async function prepare(ctx: PlatformCtx, userId: string, post: PublishPart): Promise<string> {
    const media = pickMedia(post.media, MEDIA)
    if (!media.length) throw new ApiError('Instagram needs a photo or video.', 400)
    const brands = await Promise.all((post.brands ?? []).map((name) => brandId(ctx, userId, name)))
    // On a carousel, only on the whole.
    const whole = {
      caption: post.text || undefined,
      is_ai_generated: post.ai ? 'true' : undefined,
      is_paid_partnership: post.paid ? 'true' : undefined,
      // Not by JSON.stringify: the ids are longer than a number holds.
      branded_content_sponsor_ids: brands.length ? `[${brands.join()}]` : undefined,
      location_id: ctx.place,
      collaborators: post.collaborators?.length ? JSON.stringify(post.collaborators) : undefined,
      // Under the caption, which is its question.
      poll_attachment:
        post.poll &&
        JSON.stringify(
          Object.fromEntries(post.poll.options.map((o, i) => [`option_${'abcd'[i]}`, o])),
        ),
      is_comment_prompt_used: post.commentPrompt ? 'true' : undefined,
    }
    const [one] = media
    if (media.length > 1) {
      // A carousel: each photo or video is its own item first.
      const items = await uploadEach(media, async (m) =>
        made(
          ctx,
          userId,
          {
            ...(m.kind === 'video' ? { media_type: 'VIDEO', ...(await video(m)) } : await photo(m)),
            is_carousel_item: 'true',
            user_tags: m === one ? tagged(post) : undefined,
          },
          m,
        ),
      )
      return made(ctx, userId, {
        media_type: 'CAROUSEL',
        children: items.join(','),
        ...whole,
      })
    }
    if (one.kind === 'image')
      return made(ctx, userId, { ...(await photo(one)), ...whole, user_tags: tagged(post) }, one)
    return made(
      ctx,
      userId,
      {
        media_type: 'REELS',
        ...(await video(one)),
        ...whole,
        user_tags: tagged(post),
        // Followers get it too once it does well, or when the person shares it in the app.
        trial_params: post.trial
          ? JSON.stringify({ graduation_strategy: 'SS_PERFORMANCE' })
          : undefined,
        // Left out, it is on the grid too.
        share_to_feed: post.reelsOnly ? 'false' : undefined,
        // 1 is the least by Meta's page, but beside a video without sound only 0 works: with
        // more, it cannot put the song on (2207082).
        audio_configuration:
          post.music &&
          JSON.stringify({
            audio_id: post.music.id,
            audio_volume: 100,
            video_volume: (await one.silent()) ? 0 : post.music.only ? 1 : 100,
          }),
        cover_url: one.coverPhoto ? await mediaLink(one, 'Instagram', WIDEST) : undefined,
        // Else its cover is the first frame, often a black one.
        thumb_offset: one.cover == null ? undefined : String(Math.round(one.cover * 1000)),
      },
      one,
    )
  }

  /** Posts each photo or video as a story, in order, once Instagram has them all ready. */
  async function stories(
    ctx: PlatformCtx,
    user: string,
    parts: PublishPart[],
    { done, sending, created }: Progress,
  ) {
    const left = [...parts.keys()].filter((i) => !done[i])
    const ids = await uploadEach(left, async (i) => {
      const [m] = parts[i].media
      return made(
        ctx,
        user,
        {
          media_type: 'STORIES',
          ...(m.kind === 'image'
            ? { image_url: await mediaLink(m, 'Instagram', WIDEST) }
            : await video(m)),
          is_ai_generated: parts[i].ai ? 'true' : undefined,
          user_tags: tagged(parts[i]),
          // Shown on the story since October 2026.
          caption: parts[i].text || undefined,
        },
        m,
      )
    })
    for (const [n, i] of left.entries()) {
      sending(i)
      const r = await publish(
        ctx,
        `${user}/media_publish`,
        ids[n],
        `${user}/stories`,
        'Instagram story',
      )
      created(
        i,
        r.id,
        r.config_issue === 'CAPTION_NOT_ATTACHED'
          ? 'Instagram left the text off the story. To have it, delete the story and post it again.'
          : r.config_issue === 'USER_TAGGING_FAILURE'
            ? 'Instagram tagged nobody on the story. To have them tagged, delete the story and post it again.'
            : undefined,
      )
    }
    return linkTo(ctx, done[0])
  }

  // Photos go as JPEG copies Instagram can take. A video alone goes as a reel; with other files, a carousel.
  const MEDIA: Media = {
    maxAlt: 1000,
    videoAlt: false,
    // A carousel: up to 20 photos and videos.
    maxImages: 20,
    mixed: true,
    imageTypes: ['image/jpeg', 'image/png', 'image/webp'],
    videoTypes: ['video/mp4', 'video/quicktime'],
    maxVideoBytes: 300_000_000,
    maxVideoSeconds: 900,
    minVideoSeconds: 3,
    maxMixedVideoSeconds: 60,
    byUrl: sendsVideos ? 'photos' : true,
    jpeg: true,
    needed: true,
    // Meta's docs still say 4:5, but it takes 3:4, a phone's own shape (other schedulers post it).
    aspect: ['3:4', '1.91:1'],
  }
  /** What a story shows: any shape, as the phone fills the rest of the screen. */
  const STORY: Media = {
    maxImages: 10,
    mixed: true,
    imageTypes: MEDIA.imageTypes,
    videoTypes: MEDIA.videoTypes,
    maxVideoBytes: 100_000_000,
    maxVideoSeconds: 60,
    minVideoSeconds: 3,
    byUrl: sendsVideos ? 'photos' : true,
    jpeg: true,
  }
  /** Meta takes a brand by its id only, and tells it for Business and Creator accounts. */
  const brandId = async (ctx: PlatformCtx, userId: string, name: string): Promise<string> => {
    const fields = `business_discovery.username(${name}){id}`
    const r = await api(ctx, userId, { fields }, 'GET', 'Instagram').catch((e) => {
      if (!(e instanceof NoSuchUser)) throw e
      throw new ApiError(
        `Instagram cannot name @${name} as the brand. Check the username: it must be a Business or Creator account.`,
        400,
      )
    })
    return r.business_discovery.id
  }
  return {
    limit: 2200,
    maxHashtags: 30,
    maxMentions: 20,
    threads: false,
    firstComment: true,
    media: MEDIA,
    story: STORY,
    ai: 'all',
    collaborators: true,
    tags: true,
    trial: true,
    reelsOnly: true,
    storyText: true,
    bioLink: true,
    replyFrom: ['nobody'],
    covers: true,
    inboxEvery: 15,

    early: {
      send: async (ctx, post) => prepare(ctx, (await fresh(ctx)).userId, post),
    },

    async publish(ctx, parts, progress) {
      // Renew a week-old token once here, not once per carousel item sent at the same time.
      const { userId } = await fresh(ctx)
      const ids = [...progress.done]
      const [post, comment] = parts
      if (post.story) return stories(ctx, userId, parts, progress)
      if (!ids[0]) {
        const { place } = ctx
        const id = progress.early ?? (await prepare(ctx, userId, post))
        progress.sending(0)
        const r = await publish(
          ctx,
          `${userId}/media_publish`,
          id,
          `${userId}/media`,
          'Instagram post',
        )
        ids[0] = r.id
        // It can go out without a part of it, and says so only here.
        const bare =
          r.config_issue === 'CAPTION_NOT_ATTACHED'
            ? 'The caption was left off, most often for a word or hashtag Instagram does not allow. Add it without that in the Instagram app.'
            : r.config_issue === 'USER_TAGGING_FAILURE'
              ? 'The people you tagged were left off. Tag them in the Instagram app.'
              : r.caption_add_on_attachment_status
                ? `The ${post.poll ? 'poll' : 'comment prompt'} was left off, and cannot be added later. To have it, delete the post and post it again.`
                : place && !ctx.place
                  ? 'Instagram left your place off. Add it in the Instagram app.'
                  : undefined
        progress.created(0, ids[0], bare)
        const missing = sendsVideos ? await notInvited(ctx, ids[0], post.collaborators ?? []) : []
        if (missing.length)
          progress.created(
            0,
            ids[0],
            `Not invited to share it: ${missing.map((x) => `@${x}`).join(', ')}. An account must be public and take invites. Then you can invite it in the Instagram app.`,
          )
      }
      if (post.replyFrom) {
        const off = () => api(ctx, ids[0], { comment_enabled: 'false' }, 'POST', 'Comments off')
        await off()
          .catch(off)
          .catch((e) => {
            ctx.log('comments off', errMsg(e))
            progress.created(
              0,
              ids[0],
              'Comments are still on. Turn them off in the Instagram app.',
            )
          })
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
        ).catch((e) => {
          if (e instanceof NotThere)
            throw new PartGoneError(
              'The post was deleted on Instagram, so its first comment has nothing to go under. Take Instagram off this post, or delete the post.',
            )
          // The app's limit since December 2025. Reports differ on whether Meta holds an app's comments to it.
          const tags = tagCount(comment.text)
          if (e instanceof ApiError && e.status === 400 && tags > 5)
            e.message = `${e.message.replace(/\.$/, '')}. It may be the ${tags} hashtags: Instagram's own app takes at most 5.`
          throw e
        })
        ids[1] = r.id
        progress.created(1, ids[1])
      }
      return linkTo(ctx, ids[0])
    },

    // The first comment is not looked for.
    findLags: true,
    async find(ctx, item) {
      if (item.i) return undefined
      const { userId } = tokenOf(ctx)
      if (!item.story) return lost(ctx, `${userId}/media`, 'caption', item)
      const { data = [] } = await api(ctx, `${userId}/stories`, { fields: 'id,timestamp' })
      return lostStory(
        data.map((x: any) => ({ id: x.id, at: new Date(x.timestamp) })),
        item,
      )
    },

    async posts(ctx) {
      const fields = 'id,caption,permalink,timestamp,media_type'
      const path = `${tokenOf(ctx).userId}/media`
      return onAccount((await api(ctx, path, { fields, limit: '100' })).data, 'caption')
    },

    filesOn: (ctx, id) => filesOnMeta((x, fields) => api(ctx, x, { fields }), id),

    async profile(ctx) {
      const { data = [] } = await api(ctx, `${tokenOf(ctx).userId}/media`, {
        fields: 'id,media_type,permalink,timestamp,is_shared_to_feed',
        limit: '30',
      })
      return (
        data
          // A reel that is only under Reels.
          .filter((x: any) => x.is_shared_to_feed !== false)
          .map((x: any) => ({
            id: x.id,
            at: new Date(x.timestamp),
            url: x.permalink,
            video: x.media_type === 'VIDEO',
            several: x.media_type === 'CAROUSEL_ALBUM',
          }))
      )
    },
    async profilePicture(ctx, id) {
      const x = await api(ctx, id, { fields: 'media_url,thumbnail_url' })
      return x.thumbnail_url ?? x.media_url
    },

    async fetchReplies(ctx, since) {
      const { userId, username } = tokenOf(ctx)
      // Comments come per post, each with its replies.
      const { data: posts = [] } = await api(ctx, `${userId}/media`, {
        fields: 'id,comments_count',
        limit: '100',
      })
      const fields = 'id,text,timestamp,username,hidden'
      const out: RemoteReply[] = []
      // How many comments each post had at the last check, and when that was.
      const at = Date.now()
      const memo = ctx.memo.get<{ at: number; counts: Record<string, number> }>()
      const seen = memo?.counts ?? {}
      const last = new Date(memo?.at ?? 0)
      const count = (x: any): number => x.comments_count
      for (const post of toRead<any>(posts, 10, count, memo?.counts)) {
        // At most 50 comments a page, newest first: a busy post has more pages.
        const read = (until: Date) =>
          newest(
            ctx,
            `${post.id}/comments`,
            { fields: `${fields},replies{${fields}}`, limit: '50' },
            until,
          )
        let comments = await read(since)
        // An answer sits under its comment, so one under an older comment further down is not on
        // the pages read: the post's count says so, and then every page is read. Only comments
        // since the last check are new to it (the pages read start a little before).
        const found = comments
          .flatMap((top) => [top, ...(top.replies?.data ?? [])])
          .filter((c) => new Date(c.timestamp) > last).length
        if (post.comments_count - (seen[post.id] ?? 0) > found) comments = await read(new Date(0))
        for (const top of comments) {
          const under: any[] = top.replies?.data ?? []
          for (const c of [top, ...under]) {
            const at = new Date(c.timestamp)
            // A comment hidden on Instagram (spam) stays out of the inbox.
            if (at < since || c.hidden) continue
            const text = c.text ?? ''
            if (c.username === username) {
              const others = under.map((x) => ({
                id: x.id,
                name: `@${x.username}`,
                at: new Date(x.timestamp),
              }))
              if (c !== top)
                out.push({
                  mine: true,
                  remoteId: c.id,
                  postRemoteId: answersTo({ text, at }, top.id, others),
                  text,
                  createdAt: at,
                })
              continue
            }
            out.push({
              remoteId: c.id,
              threadKey: `instagram:${c.username}:${post.id}`,
              postRemoteId: post.id,
              authorName: c.username,
              authorHandle: `@${c.username}`,
              text,
              createdAt: at,
              // Instagram threads one level deep: an answer to a reply goes under its comment, and
              // names who wrote the reply when that is not who wrote the comment.
              replyRef: JSON.stringify({
                id: top.id,
                user: c.username === top.username ? undefined : c.username,
              }),
            })
          }
        }
      }
      ctx.memo.set({ at, counts: Object.fromEntries(posts.map((x: any) => [x.id, count(x)])) })
      return out
    },

    replyMention(replyRef) {
      const { user } = replyTo(replyRef)
      return user && `@${user}`
    },

    async reply(ctx, replyRef, text) {
      const { id, user } = replyTo(replyRef)
      const message = withMention(user && `@${user}`, text)
      const r = await api(ctx, `${id}/replies`, { message }, 'POST', 'Instagram reply')
      return { id: r.id }
    },

    removeReply: (ctx, id) =>
      metaDelete(
        () => api(ctx, id, {}, 'DELETE', 'Instagram delete'),
        () => api(ctx, id, { fields: 'id' }),
        'Instagram would not delete it. Delete it in the Instagram app.',
      ),

    hide: (ctx, { id }, on) => api(ctx, id, { hide: String(on) }, 'POST', 'Instagram hide'),

    takenBack: async (ctx, id) =>
      claimed(await api(ctx, id, { fields: CLAIMS }), 'The Instagram app says more.'),

    followers: async (ctx) =>
      (await api(ctx, tokenOf(ctx).userId, { fields: 'followers_count' })).followers_count,

    async online(ctx) {
      const now = Math.floor(Date.now() / 1000)
      const { data } = await api(ctx, `${tokenOf(ctx).userId}/insights`, {
        metric: 'online_followers',
        period: 'lifetime',
        // It keeps 30 days, and tells of one unless asked.
        since: String(now - 29 * 86400),
        until: String(now),
      })
      // Hours of a day in California, midnight to midnight, which is over at `end_time`.
      return (data?.[0]?.values ?? []).flatMap((day: any) =>
        Object.entries(day.value ?? {}).map(([hour, count]) => ({
          at: new Date(+new Date(day.end_time) - (24 - Number(hour)) * 3600_000),
          count: Number(count),
        })),
      )
    },

    audience: (ctx) => audienceOf((q) => api(ctx, `${tokenOf(ctx).userId}/insights`, q)),

    metrics: (ctx, ids, videos) =>
      metricsOf(ctx, 'instagram', ids, async (id) => {
        const read = (metric: string) => api(ctx, `${id}/insights`, { metric })
        const n = insights(await read('views,likes,comments,shares,saved'))
        const [time, skips] = ['ig_reels_avg_watch_time', 'reels_skip_rate']
        return {
          ...(videos.has(id) && (await watching(ctx, read(`${time},${skips}`), time, skips))),
          impressions: n('views'),
          likes: n('likes'),
          reposts: n('shares'),
          replies: n('comments'),
          saves: n('saved'),
          clicks: 0,
        }
      }),

    storyMetrics: (ctx, ids) =>
      metricsOf(ctx, 'instagram story', ids, async (id) => {
        const n = insights(
          await api(ctx, `${id}/insights`, { metric: 'views,replies,shares' }).catch((e) => {
            // Zeros: it says so of a story with under 5 viewers.
            if (!(e instanceof NoInsights)) throw e
          }),
        )
        return {
          impressions: n('views'),
          likes: 0,
          reposts: n('shares'),
          replies: n('replies'),
          saves: 0,
          clicks: 0,
        }
      }),
  } satisfies Partial<Platform>
}
