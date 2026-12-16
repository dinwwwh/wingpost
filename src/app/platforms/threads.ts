import { cut } from './count'
import { mediaLink, metaApi, type MetaToken, NotThere, stillThere } from './meta'
import {
  ApiError,
  fewAtATime,
  type MediaFile,
  type Metrics,
  PartGoneError,
  PartlyRead,
  pickMedia,
  type Platform,
  type PlatformCtx,
  type RemoteReply,
  sentNothing,
  SetupError,
} from './types'

const GRAPH = 'https://graph.threads.net'
const { tokenOf, fresh, api, newest, ready, authorize, signIn } = metaApi({
  name: 'Threads',
  graph: GRAPH,
  api: `${GRAPH}/v1.0`,
  authorizeUrl: 'https://threads.net/oauth/authorize',
  tokenUrl: `${GRAPH}/oauth/access_token`,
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
      [kind === 'VIDEO' ? 'video_url' : 'image_url']: mediaLink(m, 'Threads', kind === 'IMAGE'),
      alt_text: m.alt ? cut(m.alt, 1000) : undefined,
      ...extra,
    },
    'POST',
    `Threads upload of ${m.name}`,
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
    await ready(ctx, id, media[0].name)
    return id
  }
  const items = await Promise.all(
    media.map((m) => mediaContainer(ctx, user, m, { is_carousel_item: 'true' })),
  )
  await Promise.all(items.map((id, i) => ready(ctx, id, media[i].name)))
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
      text: 'Open App roles, then Roles, then Add people, and choose Threads Tester with your Threads username. Then in the Threads app open Settings, Account, Website permissions, Invites, and accept. The app stays in development mode, so it needs no review.',
    },
    {
      title: 'Copy the Threads App ID and secret',
      text: 'In the Threads use case Settings, copy the Threads App ID and Threads App secret (not the Meta App ID). Paste both under Paste your keys, then Connect.',
    },
  ],
  oauth: true,
  httpsCallback: true,
  threads: 'replies',
  firstComment: true,
  // Photos go as JPEG copies at most 1440 px wide, the widest Threads shows, so any size works.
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

  authorize,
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
    ctx.saveToken({ ...tokenOf(ctx), userId: me.id, username: me.username } satisfies MetaToken)
    return {
      id: me.id,
      name: me.name || me.username,
      handle: `@${me.username}`,
      picture: me.threads_profile_picture_url,
    }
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
            'The post was deleted on Threads, so the rest has nothing to go under. Take Threads off this post, or delete the post.',
          )
        throw e
      }
      const c = await container(ctx, userId, part.text, media, ids[i - 1]).catch(gone)
      progress.sending(i)
      ids[i] = await publish(ctx, userId, c).catch(gone)
      progress.created(i, ids[i])
    }
    const link = await api(ctx, ids[0], { fields: 'permalink' }).catch(() => null)
    return { id: ids[0], url: link?.permalink }
  },

  async remove(ctx, { id }) {
    // Signed in before Wingpost asked for it.
    const asked = tokenOf(ctx).scopes
    if (asked && !asked.includes('threads_delete'))
      throw new SetupError('Reconnect Threads to let Wingpost delete posts there, then try again.')
    await api(ctx, id, {}, 'DELETE', 'Threads delete').catch(async (e) => {
      if (!(e instanceof NotThere)) throw e
      // Meta says the same for a post deleted already and for one this login may not delete:
      // only one it cannot find either is gone.
      if (await stillThere(api(ctx, id, { fields: 'id' })))
        throw new ApiError(
          'Threads would not delete the post. Reconnect Threads, or delete it on Threads.',
          403,
        )
    })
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
      const replies = await newest(
        ctx,
        `${post.id}/conversation`,
        { fields: 'id,text,username,timestamp' },
        since,
      )
      for (const c of replies) {
        const at = new Date(c.timestamp)
        if (at < since || c.username === username) continue
        // Threads names only public profiles: a private one's reply has no username.
        out.push({
          remoteId: c.id,
          threadKey: `threads:${c.username ?? c.id}:${post.id}`,
          postRemoteId: post.id,
          authorName: c.username ?? 'A private profile',
          authorHandle: c.username && `@${c.username}`,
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
    // Only a draft until published: if making it fails, nothing went out.
    const c = await container(ctx, userId, text, [], replyRef).catch((e) => {
      throw sentNothing(e)
    })
    return { id: await publish(ctx, userId, c) }
  },

  async metrics(ctx, ids) {
    const out: Record<string, Metrics> = {}
    // A few at a time: one by one, a few hundred posts take minutes.
    await fewAtATime(ids, async (id) => {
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
        // A post deleted on Meta only skips that post. Anything else (a retired metric, a
        // permission taken away, a lost login, a rate limit) stops the read and is shown: never
        // zeros that look fresh.
        if (!(e instanceof NotThere)) throw e
        ctx.log('threads metrics', e)
      }
    }).catch((e) => {
      throw new PartlyRead(out, e)
    })
    return out
  },
}
