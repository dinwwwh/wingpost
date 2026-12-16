import { facebookAuthorize, facebookSignIn, GRAPH, pagesOf } from './facebook'
import { instagramPosting } from './instagram'
import { metaApi, type MetaToken, NotThere, stillThere } from './meta'
import { ApiError, type Platform, type PlatformCtx, POLLS_10_MIN } from './types'

// The Instagram API with Facebook Login: an Instagram Business or Creator account linked to a
// Facebook Page, reached with the Page's token. The same calls as with Instagram login, on
// Facebook's Graph API, and Meta lets apps delete posts only this way.
const login = metaApi({
  name: 'Instagram',
  graph: 'https://graph.facebook.com',
  api: GRAPH,
  statusFields: 'status_code,status',
  tries: POLLS_10_MIN,
})

/** `token` is the Page's (it does not run out); `userToken` lists the Pages again. */
type Token = MetaToken & {
  userToken: string
  pageId: string
  pageName: string
  /** Each Page with an Instagram account linked: the account's id and name, to switch to it. */
  pages: { id: string; pageId: string; name: string }[]
  granted?: string[]
}

const FIELDS =
  'id,name,access_token,instagram_business_account{id,username,name,profile_picture_url}'

/** The Pages this login manages that have an Instagram account linked. */
const linked = async (ctx: PlatformCtx, userToken: string) =>
  (await pagesOf(ctx, userToken, FIELDS)).filter((p) => p.instagram_business_account)

/** The token for posting to the Instagram account of Page `p`, and the accounts to choose from. */
function onPage(p: any, list: any[], userToken: string, granted?: string[]): Token {
  const ig = p.instagram_business_account
  return {
    token: p.access_token,
    userId: ig.id,
    username: ig.username,
    at: Date.now(),
    userToken,
    pageId: p.id,
    pageName: p.name,
    pages: list.map((x) => ({
      id: x.instagram_business_account.id,
      pageId: x.id,
      name: `@${x.instagram_business_account.username} (${x.name})`,
    })),
    granted,
  }
}

const asAccount = (ig: any) => ({
  id: ig.id as string,
  name: (ig.name || ig.username) as string,
  handle: `@${ig.username}`,
  picture: ig.profile_picture_url as string | undefined,
})

const tokenOf = (ctx: PlatformCtx) => login.tokenOf(ctx) as Token

export const instagramFb: Platform = {
  ...instagramPosting(login),
  id: 'instagram-fb',
  name: 'Instagram (through Facebook)',
  short: 'I',
  look: 'instagram',
  docs: 'https://developers.facebook.com/docs/instagram-platform/instagram-api-with-facebook-login',
  about:
    'Post to an Instagram Business or Creator account linked to a Facebook Page. Wingpost can delete its posts.',
  hint: 'Create a Meta app with Facebook Login for Business, link your Instagram account to a Facebook Page, and paste the App ID and secret.',
  fields: [
    { key: 'appId', label: 'App ID', placeholder: '1234567890', secret: false, app: true },
    { key: 'appSecret', label: 'App secret', secret: true, app: true },
  ],
  permissions: [
    {
      id: 'pages_show_list',
      label: 'pages_show_list',
      why: 'Find your Pages and the Instagram account linked to each.',
      need: 'required',
    },
    {
      id: 'pages_read_engagement',
      label: 'pages_read_engagement',
      why: 'Read which Instagram account a Page has. Facebook needs it for publishing too.',
      need: 'required',
    },
    {
      id: 'business_management',
      label: 'business_management',
      why: 'Find Pages kept in a business portfolio.',
      need: 'required',
    },
    {
      id: 'instagram_basic',
      label: 'instagram_basic',
      why: 'Show which account Wingpost posts as.',
      need: 'required',
    },
    {
      id: 'instagram_content_publish',
      label: 'instagram_content_publish',
      why: 'Publish photos, carousels and reels.',
      need: 'required',
    },
    {
      id: 'instagram_manage_comments',
      label: 'instagram_manage_comments',
      why: 'Post the first comment, and read and answer comments for the inbox.',
      need: 'required',
    },
    {
      id: 'instagram_manage_contents',
      label: 'instagram_manage_contents',
      why: 'Take a post down when you delete it in Wingpost.',
      need: 'required',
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
      title: 'Link Instagram to a Facebook Page',
      text: 'Your Instagram account must be a Business or Creator account. In the Instagram app open Settings, then Account type and tools to switch. Then on Facebook open your Page, Settings, Linked accounts, and connect the Instagram account.',
    },
    {
      title: 'Create a Meta app',
      text: "Open My Apps, then Create app. Pick the use case Manage messaging and content on Instagram, and choose API setup with Facebook login. You don't need a business portfolio for your own account.",
      link: { href: 'https://developers.facebook.com/apps/', label: 'Open Meta for Developers' },
    },
    {
      title: 'Add Facebook Login for Business',
      text: 'In the app, open Facebook Login for Business, then Settings. Paste this under Valid OAuth Redirect URIs, then save.',
      copy: { label: 'Valid OAuth Redirect URI', value: callbackUrl },
    },
    {
      title: 'Choose the permissions',
      text: `Add these permissions: ${scopes.join(', ')}. Optional ones follow the switches in Wingpost.`,
      perms: true,
    },
    {
      title: 'Copy the App ID and App secret',
      text: 'Open App settings, then Basic, and copy both (click Show for the secret). Leave the app in development mode: you are its only user, so it needs no App Review. Paste both under Paste your keys, then Connect and tick the Page your Instagram account is linked to.',
    },
  ],
  oauth: true,
  httpsCallback: true,
  granted: (ctx) => (ctx.token as Token | undefined)?.granted,
  authorize: facebookAuthorize,

  async callback(ctx, params, redirectUri) {
    const { userToken, granted } = await facebookSignIn(ctx, params, redirectUri)
    const list = await linked(ctx, userToken)
    if (!list.length)
      throw new Error(
        'None of the Pages you allowed has an Instagram Business or Creator account linked. Link one in the Page’s settings, then connect again.',
      )
    // Keep the account chosen before, when signing in again: never post as another one unasked.
    const was = ctx.token as Token | undefined
    const p = was?.userId
      ? list.find((x) => x.instagram_business_account.id === was.userId)
      : list[0]
    if (!p)
      throw new Error(
        `This Facebook sign-in does not include the Page of @${was!.username}. Connect again and tick it.`,
      )
    ctx.saveToken(onPage(p, list, userToken, granted))
    return asAccount(p.instagram_business_account)
  },

  choices(ctx) {
    const t = ctx.token as Token | undefined
    return t?.pages && t.pages.length > 1 ? t.pages.map(({ id, name }) => ({ id, name })) : []
  },

  async choose(ctx, id) {
    const t = tokenOf(ctx)
    const list = await linked(ctx, t.userToken)
    const p = list.find((x) => x.instagram_business_account.id === id)
    if (!p)
      throw new Error(
        'This Instagram account is no longer linked to a Page you manage. Reconnect to see your accounts.',
      )
    ctx.saveToken(onPage(p, list, t.userToken, t.granted))
    return asAccount(p.instagram_business_account)
  },

  async test(ctx) {
    const t = tokenOf(ctx)
    const ig = await login.api(
      ctx,
      t.userId,
      { fields: 'id,username,name,profile_picture_url' },
      'GET',
      'Instagram sign-in',
    )
    ctx.saveToken({ ...t, username: ig.username } satisfies Token)
    return asAccount(ig)
  },

  async remove(ctx, { id, i }) {
    // The first comment goes with the post.
    if (i) return
    await login.api(ctx, id, {}, 'DELETE', 'Instagram delete').catch(async (e) => {
      if (!(e instanceof NotThere)) throw e
      // Meta says the same for a post deleted already and for one this login may not delete:
      // only one it cannot find either is gone.
      if (await stillThere(login.api(ctx, id, { fields: 'id' })))
        throw new ApiError(
          'Instagram would not delete the post. Check that Wingpost may still manage the account, or delete it in the Instagram app.',
          403,
        )
    })
  },
}
