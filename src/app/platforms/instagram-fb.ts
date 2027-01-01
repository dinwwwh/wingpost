import {
  CONFIG_FIELD,
  dataEnds,
  facebookAuthorize,
  facebookSignIn,
  GRAPH,
  graph,
  LIKES,
  pagesOf,
  placeAt,
  type SignedIn,
  signInEnds,
  STUCK,
} from './facebook'
import { instagramPosting } from './instagram'
import {
  andTags,
  asTester,
  metaApi,
  metaDelete,
  type MetaToken,
  NoSuchUser,
  taggedYou,
  tagsFrom,
} from './meta'
import {
  ApiError,
  type Platform,
  type PlatformCtx,
  POLLS_10_MIN,
  type RemoteReply,
  SetupError,
} from './types'

// Instagram on Facebook's Graph API: the same calls as with Instagram login, and Meta lets apps
// delete posts only this way. A Meta app made since November 2026 signs in with a configuration
// (Meta's "Unified login") and gets the accounts of a business portfolio. An older one gets the
// account linked to a Facebook Page, reached with the Page's token.
const login = metaApi({
  name: 'Instagram',
  graph: 'https://graph.facebook.com',
  api: GRAPH,
  statusFields: 'status_code,status',
  tries: POLLS_10_MIN,
})

/** `token` posts to the account (a Page's does not run out); `userToken` lists the accounts again. */
type Token = MetaToken &
  SignedIn & {
    /** Each account this login can post as, to switch to it. */
    pages: { id: string; name: string }[]
  }

/** An Instagram account this login can post as, the token for it, and the Page it is linked to. */
type Found = { ig: any; token: string; page?: string }

const FIELDS = 'id,username,name,profile_picture_url'

/** The accounts linked to the Pages this login manages. */
async function linked(ctx: PlatformCtx, userToken: string): Promise<Found[]> {
  const list = await pagesOf(
    ctx,
    userToken,
    `id,name,access_token,instagram_business_account{${FIELDS}}`,
  )
  return list
    .filter((p) => p.instagram_business_account)
    .map((p) => ({ ig: p.instagram_business_account, token: p.access_token, page: p.name }))
}

/** The accounts shared through a configuration. */
async function shared(ctx: PlatformCtx, s: SignedIn): Promise<Found[]> {
  const read = (path: string, fields: string) =>
    graph(ctx, path, { token: s.userToken, params: { fields, limit: '100' } }).catch((e) => {
      ctx.log(`Instagram accounts: ${path}`, e)
    })
  const ids = async (path: string): Promise<string[]> =>
    ((await read(path, 'id'))?.data ?? []).map((x: any) => x.id)
  for (const look of [
    () => ids('me/assigned_instagram_accounts'),
    // Meta leaves that list empty when the app and the account are in one portfolio. The sign-in
    // may name the account, else the portfolio does (with business_management).
    async () => s.instagram ?? [],
    async () => {
      const business = (await read('me', 'client_business_id'))?.client_business_id
      return business ? ids(`${business}/owned_instagram_accounts`) : []
    },
  ]) {
    const found = await Promise.all((await look()).map((id) => read(id, FIELDS)))
    const list = found.filter((ig) => ig?.username).map((ig) => ({ ig, token: s.userToken }))
    if (list.length) return list
  }
  return []
}

/** The accounts this login can post as. */
async function accounts(ctx: PlatformCtx, s: SignedIn): Promise<Found[]> {
  if (!ctx.keys.configId?.trim()) return linked(ctx, s.userToken)
  const list = await shared(ctx, s)
  return list.length ? list : linked(ctx, s.userToken).catch(() => [])
}

/** The token for posting as `a`, and the accounts to choose from. */
const using = (a: Found, list: Found[], s: SignedIn): Token => ({
  userToken: s.userToken,
  granted: s.granted,
  instagram: s.instagram,
  endsAt: s.endsAt,
  token: a.token,
  userId: a.ig.id,
  username: a.ig.username,
  at: Date.now(),
  pages: list.map((x) => ({
    id: x.ig.id,
    name: `@${x.ig.username}${x.page ? ` (${x.page})` : ''}`,
  })),
})

const asAccount = (ig: any) => ({
  id: ig.id as string,
  name: (ig.name || ig.username) as string,
  handle: `@${ig.username}`,
  picture: ig.profile_picture_url as string | undefined,
})

const tokenOf = (ctx: PlatformCtx) => login.tokenOf(ctx) as Token

/** Posts of others that tag the account, such as a guest's photo. */
async function tagged(ctx: PlatformCtx, since: Date): Promise<RemoteReply[]> {
  const from = tagsFrom(since)
  const { userId, username } = tokenOf(ctx)
  const posts = await login.newest(
    ctx,
    `${userId}/tags`,
    {
      fields: 'id,caption,media_type,media_url,thumbnail_url,permalink,timestamp,username',
      limit: '25',
    },
    from,
  )
  return posts
    .filter((x) => new Date(x.timestamp) >= from && x.username !== username)
    .map((x) => ({
      remoteId: x.id,
      threadKey: `instagram:tag:${x.id}`,
      authorName: x.username ?? 'Someone',
      authorHandle: x.username && `@${x.username}`,
      text: taggedYou(x.caption),
      createdAt: new Date(x.timestamp),
      url: x.permalink,
      files: [
        x.media_type === 'VIDEO'
          ? { kind: 'video', picture: x.thumbnail_url }
          : { kind: 'photo', picture: x.media_url },
      ],
    }))
}

/** Else it still waits. Meta's own example spells it "Accpeted". */
export const accepted = (status?: string | null) => /^acc/i.test(status ?? '')

const posting = instagramPosting(login, true)

export const instagramFb: Platform = {
  ...posting,
  fetchReplies: (ctx, since) =>
    andTags(
      ctx,
      () => posting.fetchReplies(ctx, since),
      () => tagged(ctx, since),
    ),
  invites: {
    async open(ctx) {
      const path = `${tokenOf(ctx).userId}/collaboration_invites`
      const what = 'Instagram invites'
      const { data = [], paging } = await login.api(ctx, path, { limit: '50' }, 'GET', what)
      const list = data.map((x: any) => ({
        id: x.media_id,
        by: x.media_owner_username,
        text: x.caption,
        file: x.media_url,
      }))
      return { list, all: !paging?.next }
    },
    answer: (ctx, id, yes) =>
      login.api(
        ctx,
        `${tokenOf(ctx).userId}/collaboration_invites`,
        { media_id: id, accept: String(yes) },
        'POST',
        'Instagram invite',
      ),
  },
  async joined(ctx, id) {
    const fields = 'username,invite_status'
    const { data = [] } = await login.api(ctx, `${id}/collaborators`, { fields })
    return data.map((x: any) => ({ name: x.username, yes: accepted(x.invite_status) }))
  },
  async placeOf(ctx) {
    const { userToken, userId } = tokenOf(ctx)
    const pages = await pagesOf(ctx, userToken, 'id,name,location,instagram_business_account{id}')
    return placeAt(pages.find((p) => p.instagram_business_account?.id === userId))
  },
  poll: { options: 4, option: 25, files: true, ownEnd: true },
  commentPrompt: true,
  paid: true,
  brands: true,
  // Only songs Meta has cleared for other apps, so fewer than in the Instagram app.
  music: {
    async find(ctx, words) {
      const { audio = [] } = await login.api(
        ctx,
        'ig_audio',
        {
          audio_type: 'music',
          user_id: tokenOf(ctx).userId,
          search_query: words || undefined,
        },
        'GET',
        'Instagram music',
      )
      return audio.map((a: any) => ({
        id: String(a.audio_id),
        title: a.title ?? '',
        artist: a.display_artist ?? '',
        seconds: Math.round((a.duration_in_ms ?? 0) / 1000),
      }))
    },
    link: async (ctx, id) =>
      (await login.api(ctx, id, { user_id: tokenOf(ctx).userId }, 'GET', 'Instagram music'))
        .download_url ?? null,
  },
  /** Meta tells this of Business and Creator accounts only. */
  async compare(ctx, handle) {
    const no = new ApiError('No such Business or Creator account', 404)
    if (!/^[\w.]+$/.test(handle)) throw no
    const media =
      'media.limit(30){timestamp,permalink,caption,like_count,comments_count,view_count}'
    const fields = `business_discovery.username(${handle}){id,username,name,followers_count,${media}}`
    const { business_discovery: a } = await login
      .api(ctx, tokenOf(ctx).userId, { fields }, 'GET', 'Instagram account')
      .catch((e) => {
        throw e instanceof NoSuchUser ? no : e
      })
    const list: any[] = a.media?.data ?? []
    return {
      id: a.id,
      name: a.name || a.username,
      handle: a.username,
      url: `https://www.instagram.com/${a.username}/`,
      followers: a.followers_count,
      back: list.length < 30 ? undefined : new Date(list.at(-1).timestamp),
      posts: list.map((m) => ({
        at: new Date(m.timestamp),
        url: m.permalink,
        text: m.caption ?? '',
        // Its owner may hide the likes.
        engagements: (m.like_count ?? 0) + (m.comments_count ?? 0),
        views: m.view_count,
      })),
    }
  },
  async votes(ctx, id) {
    const { poll_attachment: poll } = await login.api(
      ctx,
      `${id}/poll_attachment`,
      {},
      'GET',
      'Instagram poll',
    )
    return poll
      ? {
          total: poll.total_votes ?? 0,
          shares: ['a', 'b', 'c', 'd'].map((x) =>
            Number(poll[`option_${x}_votes_percentage`] ?? 0),
          ),
        }
      : null
  },
  id: 'instagram-fb',
  name: 'Instagram',
  short: 'I',
  look: 'instagram',
  about:
    'Post to an Instagram Business or Creator account, with a new or an older Meta app. Wingpost can delete its posts.',
  guest: asTester(
    'Tester',
    'on Facebook, open Settings & privacy, Your activity, Apps and Websites, then Requests',
  ),
  hint: 'Put your Instagram account in a business portfolio, create a Meta app with a login configuration, and paste the App ID, App secret and Configuration ID. With an app that has no configuration, link the account to a Facebook Page and leave Configuration ID empty.',
  stuck: STUCK,
  fields: [
    { key: 'appId', label: 'App ID', placeholder: '1234567890', secret: false, app: true },
    { key: 'appSecret', label: 'App secret', secret: true, app: true },
    CONFIG_FIELD,
  ],
  permissions: [
    {
      id: 'instagram_basic',
      label: 'instagram_basic',
      why: 'Show which account Wingpost posts as.',
      need: 'required',
    },
    {
      id: 'instagram_content_publish',
      label: 'instagram_content_publish',
      why: 'Publish photos, carousels, reels and stories.',
      need: 'required',
    },
    {
      id: 'instagram_manage_comments',
      label: 'instagram_manage_comments',
      why: 'Post the first comment, read and answer comments, and see who tags you.',
      need: 'required',
    },
    {
      id: LIKES,
      label: LIKES,
      why: 'Like comments from the inbox. Only with a configuration.',
      need: 'optional',
    },
    {
      id: 'business_management',
      label: 'business_management',
      why: 'Find accounts and Pages kept in a business portfolio.',
      need: 'optional',
    },
    {
      id: 'instagram_manage_contents',
      label: 'instagram_manage_contents',
      why: 'Take a post down when you delete it in Wingpost.',
      need: 'optional',
    },
    {
      id: 'pages_show_list',
      label: 'pages_show_list',
      why: 'Find your Pages and the Instagram account linked to each. Not needed with a configuration.',
      need: 'optional',
    },
    {
      id: 'pages_read_engagement',
      label: 'pages_read_engagement',
      why: 'Read which Instagram account a Page has. Not needed with a configuration.',
      need: 'optional',
    },
    {
      id: 'instagram_manage_insights',
      label: 'instagram_manage_insights',
      why: 'Views, likes and shares for analytics.',
      need: 'optional',
      feature: 'analytics',
    },
  ],
  guide: ({ callbackUrl, scopes }) => [
    {
      title: 'Put your account in a business portfolio',
      text: 'Your Instagram account must be a Business or Creator account: in the Instagram app open Settings, then Account type and tools to switch. Then open your Meta business settings, create a portfolio if you have none, and add the account under Instagram accounts.',
      link: {
        href: 'https://business.facebook.com/settings',
        label: 'Open Meta business settings',
      },
    },
    {
      title: 'Create a Meta app',
      text: 'Open My Apps, then Create app. Pick the use case Manage messaging and content on Instagram, and connect your business portfolio.',
      link: { href: 'https://developers.facebook.com/apps/', label: 'Open Meta for Developers' },
    },
    {
      title: 'Choose the permissions',
      text: `In the use case choose Customize and add these: ${scopes.filter((x) => !x.startsWith('pages_')).join(', ')}. Optional ones follow the switches in Wingpost.`,
      perms: true,
    },
    {
      title: 'Add the callback URL',
      text: 'In the app, open Facebook Login for Business, then Settings. Paste this under Valid OAuth Redirect URIs, then save.',
      copy: { label: 'Valid OAuth Redirect URI', value: callbackUrl },
    },
    {
      title: 'Create a configuration',
      text: 'Still in Facebook Login for Business, open Configurations and create one for Instagram (Unified login). Choose a System-user access token that never expires, Instagram accounts as the only asset, and the permissions from before. Remove ad accounts and ads permissions. Then copy its Configuration ID.',
    },
    {
      title: 'Copy the App ID and App secret',
      text: 'Open App settings, then Basic, and copy both (click Show for the secret). Leave the app in development mode: you are its only user, so it needs no App Review. Paste all three under Paste your keys, then Connect and tick your Instagram account.',
    },
    {
      title: 'An app without Configurations?',
      text: 'Older apps can do without: link your Instagram account to a Facebook Page (on the Page, Settings, Linked accounts), add the permissions pages_show_list and pages_read_engagement too, leave Configuration ID empty, then Connect and tick that Page.',
    },
  ],
  oauth: true,
  httpsCallback: 'always',
  granted: (ctx) => (ctx.token as Token | undefined)?.granted,
  authorize: facebookAuthorize,

  signInEnds,

  async callback(ctx, params, redirectUri) {
    const s = await facebookSignIn(ctx, params, redirectUri)
    s.endsAt ??= await dataEnds(ctx, s.userToken)
    const list = await accounts(ctx, s)
    if (!list.length)
      throw new Error(
        ctx.keys.configId?.trim()
          ? 'Meta named no Instagram Business or Creator account. Check that yours is in your business portfolio, add business_management to the configuration, then connect again and tick the account.'
          : 'None of the Pages you allowed and may post on has an Instagram Business or Creator account linked. Link one in the Page’s settings, or get a role on its Page that lets you create content, then connect again.',
      )
    // Keep the account chosen before, when signing in again: never post as another one unasked.
    const was = ctx.token as Token | undefined
    const a = was?.userId ? list.find((x) => x.ig.id === was.userId) : list[0]
    if (!a)
      throw new Error(
        `This Facebook sign-in does not include @${was!.username}. Connect again and tick it.`,
      )
    ctx.saveToken(using(a, list, s))
    return asAccount(a.ig)
  },

  choices(ctx) {
    const t = ctx.token as Token | undefined
    return t?.pages && t.pages.length > 1 ? t.pages.map(({ id, name }) => ({ id, name })) : []
  },

  async choose(ctx, id) {
    const t = tokenOf(ctx)
    const list = await accounts(ctx, t)
    const a = list.find((x) => x.ig.id === id)
    if (!a)
      throw new Error(
        'This login no longer reaches this Instagram account. Reconnect to see your accounts.',
      )
    ctx.saveToken(using(a, list, t))
    return asAccount(a.ig)
  },

  async test(ctx) {
    const t = tokenOf(ctx)
    const ig = await login.api(ctx, t.userId, { fields: FIELDS }, 'GET', 'Instagram sign-in')
    ctx.saveToken({ ...t, username: ig.username } satisfies Token)
    return asAccount(ig)
  },

  async like(ctx, { id }, on) {
    const { userId, granted } = tokenOf(ctx)
    if (granted && !granted.includes(LIKES))
      throw new SetupError(
        `To like comments, add the permission ${LIKES} to your Meta app and its configuration, then reconnect Instagram.`,
      )
    await login.api(
      ctx,
      `${userId}/likes`,
      { comment_id: id },
      on ? 'POST' : 'DELETE',
      'Instagram like',
    )
  },

  async remove(ctx, { id, i, alone }) {
    // The first comment goes with the post.
    if (i && !alone) return
    await metaDelete(
      () => login.api(ctx, id, {}, 'DELETE', 'Instagram delete'),
      () => login.api(ctx, id, { fields: 'id' }),
      'Instagram would not delete it. Check that Wingpost may still manage the account, or delete it in the Instagram app.',
    )
  },
}
