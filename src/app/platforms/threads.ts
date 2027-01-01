import { errMsg } from '../../core/errors'
import { cut, firstLink, longWords, THREADS_POST } from './count'
import {
  asMetaApp,
  asTester,
  audienceOf,
  filesOnMeta,
  insights,
  mediaLink,
  metaApi,
  metaDelete,
  type MetaToken,
  metricsOf,
  NotThere,
  onAccount,
} from './meta'
import {
  ApiError,
  behind,
  fewAtATime,
  inTurns,
  type MediaFile,
  must,
  PartGoneError,
  pickMedia,
  type Platform,
  type PlatformCtx,
  type PublishPart,
  refuseWrongApp,
  type RemoteReply,
  REPLY_FROM,
  type ReplyFile,
  sentNothing,
  SetupError,
  uploadEach,
} from './types'

const GRAPH = 'https://graph.threads.net'
const KEYS =
  'Threads App ID or secret. Copy both again from the Threads use case Settings (not the Meta App ID).'
const { tokenOf, fresh, api, newest, ready, publish, lost, authorize, signIn } = metaApi({
  name: 'Threads',
  graph: GRAPH,
  api: `${GRAPH}/v1.0`,
  authorizeUrl: 'https://www.threads.com/oauth/authorize',
  tokenUrl: `${GRAPH}/oauth/access_token`,
  keys: KEYS,
  exchange: 'th_exchange_token',
  refresh: 'th_refresh_token',
  statusFields: 'status,error_message',
  tries: 62, // about 5 minutes
})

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
      [kind === 'VIDEO' ? 'video_url' : 'image_url']: await mediaLink(
        m,
        'Threads',
        kind === 'IMAGE' ? 4096 : undefined,
      ),
      alt_text: m.alt ? cut(m.alt, 1000) : undefined,
      ...extra,
    },
    'POST',
    `Threads upload of ${m.name}`,
  )
  return id
}

/** Creates a container that quotes a post. One that may not be quoted stays a link. */
async function quoting<T>(
  ctx: PlatformCtx,
  quoted: string | undefined,
  create: (quoted?: string) => Promise<T>,
): Promise<T> {
  return create(quoted).catch((e) => {
    if (!quoted || !(e instanceof ApiError) || e.status !== 400 || e.retryable) throw e
    ctx.log('quoted post', errMsg(e))
    return create()
  })
}

/** Creates the container for one post (text, one file or a carousel), ready to publish. */
async function container(
  ctx: PlatformCtx,
  user: string,
  { text: words, warning, sensitive, ai, poll, replyFrom, topic, quotes, igStory }: PublishPart,
  media: MediaFile[],
  replyTo?: string,
): Promise<string> {
  const { text, covers } = behind(words, warning)
  const long = longWords(text)
  const base = {
    text: long.words || undefined,
    text_entities: covers && JSON.stringify([{ entity_type: 'SPOILER', ...covers }]),
    reply_to_id: replyTo,
    is_made_with_ai: ai ? 'true' : undefined,
    // Without one, the first hashtag in the text is the topic.
    topic_tag: topic,
    crossreshare_to_ig: igStory ? 'true' : undefined,
    // Threads has no "nobody": people the post mentions still can.
    reply_control:
      replyFrom &&
      {
        following: 'accounts_you_follow',
        followers: 'followers_only',
        mentioned: 'mentioned_only',
        nobody: 'mentioned_only',
      }[replyFrom],
  }
  if (!media.length) {
    const answers = poll?.options.map((o, i) => [`option_${'abcd'[i]}`, o])
    // A link to a post on Threads shows it as a quote.
    const link = poll ? undefined : firstLink(long.rest ? long.words : words)
    const { id } = await quoting(
      ctx,
      link && THREADS_POST.test(link) ? link : undefined,
      (quote_link) =>
        api(
          ctx,
          `${user}/threads`,
          {
            media_type: 'TEXT',
            ...base,
            poll_attachment: answers && JSON.stringify(Object.fromEntries(answers)),
            link_attachment: quote_link,
            text_attachment: long.rest
              ? JSON.stringify({
                  plaintext: long.rest,
                  link_attachment_url: link ? undefined : firstLink(long.rest),
                })
              : undefined,
          },
          'POST',
        ),
    )
    await ready(ctx, id, 'the text')
    return id
  }
  const is_spoiler_media = warning || sensitive ? 'true' : undefined
  if (media.length === 1) {
    const id = await quoting(ctx, quotes, (quote_post_id) =>
      mediaContainer(ctx, user, media[0], { ...base, is_spoiler_media, quote_post_id }),
    )
    await ready(ctx, id, media[0].name)
    return id
  }
  const items = await uploadEach(media, async (m) => {
    const id = await mediaContainer(ctx, user, m, { is_carousel_item: 'true' })
    await ready(ctx, id, m.name)
    return id
  })
  const { id } = await quoting(ctx, quotes, (quote_post_id) =>
    api(
      ctx,
      `${user}/threads`,
      {
        media_type: 'CAROUSEL',
        children: items.join(','),
        ...base,
        is_spoiler_media,
        quote_post_id,
      },
      'POST',
    ),
  )
  await ready(ctx, id)
  return id
}

/** The photos and videos in a reply. */
function filesOf(c: any): ReplyFile[] {
  if (c.gif_url) return [{ kind: 'gif', picture: c.gif_url }]
  if (c.media_type === 'IMAGE') return [{ kind: 'photo', picture: c.media_url }]
  if (c.media_type === 'VIDEO') return [{ kind: 'video', picture: c.thumbnail_url }]
  // Of a carousel's files only the first one's address comes, and the ids of all.
  const all: unknown[] = c.media_type === 'CAROUSEL_ALBUM' ? (c.children?.data ?? [c]) : []
  return all.map((_, i) => ({ kind: 'photo', picture: i ? undefined : c.media_url }))
}

/** Publishes a container: a post, or a reply. */
const send = (ctx: PlatformCtx, user: string, id: string, reply = true) =>
  publish(ctx, `${user}/threads_publish`, id, reply ? 'me/replies' : 'me/threads', 'Threads post')

const SHARE = 'threads_share_to_instagram'

export const threads: Platform = {
  id: 'threads',
  name: 'Threads',
  short: '@',
  replyFrom: REPLY_FROM,
  limit: 500,
  maxLinks: 5,
  about: 'Post to your Threads profile.',
  guest: asTester(
    'Threads Tester with their Threads username',
    'in Threads, open Settings, Account, Website permissions, then Invites',
  ),
  hint: 'No review needed. Create a Meta app with the Threads use case, add yourself as a Threads tester, and paste its Threads App ID and secret.',
  stuck:
    'Something about the redirect: the Callback URL is missing in the Threads use case Settings, under Redirect Callback URLs. Something about an invite: accept it in the Threads app, in Settings, Account, Website permissions, Invites. From March 22, 2027 it takes only public profiles of people who are 18 or older.',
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
      id: 'threads_delete',
      label: 'threads_delete',
      why: 'Take a post down when you delete it in Wingpost.',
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
      id: SHARE,
      label: SHARE,
      why: 'Make a story of a post on the Instagram account linked to your Threads profile.',
      need: 'optional',
      feature: 'story',
      offAtFirst: true,
    },
    {
      id: 'other',
      label: 'threads_keyword_search, threads_manage_mentions and the rest',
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
      text: 'Open App roles, then Roles, then Add people, and choose Threads Tester with your Threads username. Then in the Threads app open Settings, Account, Website permissions, Invites, and accept. The app stays in development mode, so it needs no review. Your profile must be public, and you 18 or older: from March 22, 2027 Threads lets no other profile use an app.',
    },
    {
      title: 'Copy the Threads App ID and secret',
      text: 'In the Threads use case Settings, copy the Threads App ID and Threads App secret (not the Meta App ID). Paste both under Paste your keys, then Connect.',
    },
  ],
  oauth: true,
  httpsCallback: 'always',
  longText: 10_000,
  threads: 'replies',
  poll: { options: 4, option: 25, ownEnd: true },
  ai: 'all',
  topic: true,
  igStory: true,
  warning: 'covers',
  sensitive: true,
  firstComment: true,
  // Photos go as JPEG copies at most 4096 px wide, the widest Threads shows, so any size works.
  media: {
    maxAlt: 1000,
    maxImages: 20,
    mixed: true,
    imageTypes: ['image/jpeg', 'image/png', 'image/webp'],
    videoTypes: ['video/mp4', 'video/quicktime'],
    maxImageBytes: 8_000_000,
    maxVideoBytes: 1_000_000_000,
    maxVideoSeconds: 300,
    byUrl: true,
    jpeg: true,
    aspect: ['1:10', '10:1'],
  },
  inboxEvery: 15,

  async authorize(ctx, redirectUri, state) {
    await refuseWrongApp(asMetaApp(ctx, GRAPH), 'Threads', KEYS)
    return authorize(ctx, redirectUri, state)
  },
  granted: (ctx) => (ctx.token as MetaToken | undefined)?.scopes,

  async callback(ctx, params, redirectUri) {
    await signIn(ctx, params, redirectUri)
    return this.test(ctx)
  },

  async test(ctx) {
    const me = await api(
      ctx,
      'me',
      { fields: 'id,username,name,threads_profile_picture_url' },
      'GET',
      'Threads sign-in',
    )
    must(me.id, 'Threads sign-in')
    ctx.saveToken({ ...tokenOf(ctx), userId: me.id, username: me.username } satisfies MetaToken)
    return {
      id: me.id,
      name: me.name || me.username,
      handle: `@${me.username}`,
      picture: me.threads_profile_picture_url,
    }
  },

  early: {
    async send(ctx, part) {
      const { userId } = await fresh(ctx)
      return container(ctx, userId, part, pickMedia(part.media, threads.media))
    },
  },

  async publish(ctx, parts, progress) {
    // Renew a week-old token once here, not once per carousel item sent at the same time.
    const { userId } = await fresh(ctx)
    const ids = [...progress.done]
    for (const [i, part] of parts.entries()) {
      if (ids[i]) continue // already live from an earlier try
      const media = pickMedia(part.media, this.media)
      // The post a later part replies to was deleted on Threads: every try would fail the same way.
      const gone = (e: unknown) => {
        if (i && e instanceof NotThere)
          throw new PartGoneError(
            `${i > 1 ? `Part ${i}` : 'The post'} was deleted on Threads, so the rest has nothing to go under. Take Threads off this post, or delete the post.`,
          )
        throw e
      }
      let igStory = !!part.igStory
      const make = () => container(ctx, userId, { ...part, igStory }, media, ids[i - 1])
      const c =
        (!i && progress.early) ||
        (await make()
          .catch((e) => {
            // No Instagram account is linked, say: the post goes out without its story.
            if (!igStory || !(e instanceof ApiError) || e.status !== 400 || e.retryable) throw e
            ctx.log('story on Instagram', errMsg(e))
            igStory = false
            return make()
          })
          .catch(gone))
      progress.sending(i)
      const r = await send(ctx, userId, c, i > 0).catch(gone)
      ids[i] = r.id
      const lacks = part.igStory && (!igStory || r.crossreshare_to_ig_status === 'FAILED')
      progress.created(
        i,
        ids[i],
        lacks
          ? 'Instagram made no story of it. See that an Instagram account is linked to your Threads profile, and share the post in the Threads app.'
          : undefined,
      )
    }
    const link = await api(ctx, ids[0], { fields: 'permalink' }).catch(() => null)
    return { id: ids[0], url: link?.permalink }
  },

  findLags: true,
  find: (ctx, item) =>
    lost(ctx, item.i ? 'me/replies' : 'me/threads', 'text', {
      ...item,
      text: longWords(behind(item.text, item.parts[item.i]?.warning).text).words,
    }),

  async remove(ctx, { id }) {
    // Signed in before Wingpost asked for it.
    const asked = tokenOf(ctx).scopes
    if (asked && !asked.includes('threads_delete'))
      throw new SetupError('Reconnect Threads to let Wingpost delete posts there, then try again.')
    await metaDelete(
      () => api(ctx, id, {}, 'DELETE', 'Threads delete'),
      () => api(ctx, id, { fields: 'id' }),
      'Threads would not delete it. Reconnect Threads, or delete it on Threads.',
    )
  },

  repost: (ctx, id) => api(ctx, `${id}/repost`, {}, 'POST', 'Threads repost'),

  async renew(ctx) {
    await fresh(ctx)
  },

  async fetchReplies(ctx, since) {
    const { username } = tokenOf(ctx)
    // Replies come per post, at any depth, and Threads does not say how many a post has.
    const { data = [] } = await api(ctx, 'me/threads', { fields: 'id,media_type', limit: '100' })
    // Not what the account reposted: people answer someone else there.
    const posts: { id: string }[] = data.filter((x: any) => x.media_type !== 'REPOST_FACADE')
    const { due, next } = inTurns(posts, ctx.memo.get(), since)
    const out: RemoteReply[] = []
    const read = async ({ id, from }: (typeof due)[number]) => {
      const replies = await newest(
        ctx,
        `${id}/conversation`,
        {
          fields:
            'id,text,username,timestamp,hide_status,permalink,media_type,media_url,thumbnail_url,gif_url,children,replied_to',
        },
        from,
      )
      for (const c of replies) {
        const at = new Date(c.timestamp)
        // A reply hidden on Threads (spam) stays out of the inbox.
        if (at < from || c.hide_status === 'HIDDEN') continue
        const reply = {
          remoteId: c.id,
          text: c.text ?? '',
          createdAt: at,
          url: c.permalink,
          files: filesOf(c),
        }
        if (c.username === username) {
          const about = c.replied_to?.id
          if (about) out.push({ ...reply, mine: true, postRemoteId: about })
          continue
        }
        // Threads names only public profiles: a private one's reply has no username.
        out.push({
          ...reply,
          threadKey: `threads:${c.username ?? c.id}:${id}`,
          postRemoteId: id,
          authorName: c.username ?? 'A private profile',
          authorHandle: c.username && `@${c.username}`,
          replyRef: c.id,
          // The person blocked or restricted who wrote it.
          unwanted: ['BLOCKED', 'RESTRICTED'].includes(c.hide_status),
        })
      }
    }
    await fewAtATime(due, read)
    ctx.memo.set(next)
    return out
  },

  // Threads fetches it with the reply itself.
  replyPhoto: async (_, m) => m,
  async reply(ctx, replyRef, text, photo) {
    const { userId } = tokenOf(ctx)
    const files = photo ? [photo] : []
    // Only a draft until published: if making it fails, nothing went out.
    const c = await container(ctx, userId, { text, media: [] }, files, replyRef).catch((e) => {
      throw sentNothing(e)
    })
    return { id: (await send(ctx, userId, c)).id }
  },

  hide: (ctx, { id }, on) =>
    api(ctx, `${id}/manage_reply`, { hide: String(on) }, 'POST', 'Threads hide').catch((e) => {
      // Threads does not say so itself.
      if (e instanceof ApiError && e.status === 400)
        e.message = `${e.message.replace(/\.$/, '')}. Threads hides only replies made straight to your post, with all those under them.`
      throw e
    }),

  async votes(ctx, id) {
    const parts = ['a', 'b', 'c', 'd'].map((x) => `option_${x}_votes_percentage`)
    const fields = `poll_attachment{total_votes,${parts.join()}}`
    const { poll_attachment: poll } = await api(ctx, id, { fields }, 'GET', 'Threads poll')
    return poll
      ? { total: poll.total_votes ?? 0, shares: parts.map((k) => Number(poll[k] ?? 0)) }
      : null
  },

  async followers(ctx) {
    const { userId } = tokenOf(ctx)
    const r = await api(ctx, `${userId}/threads_insights`, { metric: 'followers_count' })
    return r.data?.[0]?.total_value?.value
  },

  audience: (ctx) =>
    audienceOf(({ metric, breakdown }) =>
      api(ctx, `${tokenOf(ctx).userId}/threads_insights`, { metric, breakdown }),
    ),

  async posts(ctx) {
    const fields =
      'id,text,permalink,timestamp,media_type,link_attachment_url,poll_attachment,is_quote_post,text_attachment,gif_url,is_spoiler_media,text_entities'
    const { data = [] } = await api(ctx, 'me/threads', { fields, limit: '100' })
    // The later posts of a thread are listed as answers, beside those to others.
    const more = await api(ctx, 'me/replies', {
      fields: `${fields},replied_to`,
      limit: '100',
    }).catch((e) => ctx.log('threads replies', errMsg(e)))
    return onAccount(
      // Not what the account reposted.
      [...data.filter((x: any) => x.media_type !== 'REPOST_FACADE'), ...(more?.data ?? [])],
      'text',
    )
  },

  filesOn: (ctx, id) => filesOnMeta((x, fields) => api(ctx, x, { fields }), id),

  metrics: (ctx, ids) =>
    metricsOf(ctx, 'threads', ids, async (id) => {
      const n = insights(
        await api(ctx, `${id}/insights`, { metric: 'views,likes,replies,reposts,quotes' }),
      )
      return {
        impressions: n('views'),
        likes: n('likes'),
        reposts: n('reposts') + n('quotes'),
        replies: n('replies'),
        clicks: 0,
      }
    }),
}
