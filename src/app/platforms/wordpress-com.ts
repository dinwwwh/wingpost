import { BRAND } from '../../brand'
import {
  ApiError,
  AuthExpiredError,
  fewAtATime,
  jsonOrThrow,
  type Metrics,
  must,
  peekJson,
  type Platform,
  type PlatformCtx,
  refuseWrongApp,
  SetupError,
  signInRefused,
} from './types'
import { api, DOT_COM, wordpress, type WordPressToken } from './wordpress'

// A blog hosted at WordPress.com: the same API as on any WordPress website, at one address for all
// blogs. It takes no app password, so the person signs in through a free app of their own.

type Token = WordPressToken & {
  /** The app it belongs to, and the blog it is good for. */
  clientId: string
  blog: number
}

const KEYS = 'Client ID or Client Secret. Copy both again.'
const appOf = ({ keys }: PlatformCtx) => {
  if (!keys.clientId || !keys.clientSecret)
    throw new SetupError('Add the Client ID and the Client Secret')
  return { client_id: keys.clientId.trim(), client_secret: keys.clientSecret.trim() }
}
const tokenOf = (ctx: PlatformCtx): Token => {
  const t = ctx.token as Token | undefined
  if (!t?.bearer) throw new SetupError('Connect your WordPress.com blog first')
  if (t.clientId !== appOf(ctx).client_id)
    throw new AuthExpiredError(
      'This sign-in belongs to another WordPress.com app. Reconnect WordPress.com.',
    )
  return t
}

const askToken = (ctx: PlatformCtx, redirectUri: string, code: string) =>
  ctx.fetch(`${DOT_COM}/oauth2/token`, {
    method: 'POST',
    body: new URLSearchParams({
      ...appOf(ctx),
      grant_type: 'authorization_code',
      code,
      redirect_uri: redirectUri,
    }),
  })

/** What only WordPress.com has: how many follow, like and read. */
async function about(ctx: PlatformCtx, what: string, path: string): Promise<any> {
  const { bearer, blog } = tokenOf(ctx)
  const res = await ctx.fetch(`${DOT_COM}/rest/v1.1/sites/${blog}${path}`, {
    headers: { authorization: `Bearer ${bearer}` },
  })
  return jsonOrThrow(res, what)
}

export const wordpressCom: Platform = {
  ...wordpress,
  id: 'wordpress-com',
  look: 'wordpress',
  name: 'WordPress.com',
  about: 'Publish on your blog hosted at WordPress.com, and answer its comments.',
  hint: 'Uses your own free app at WordPress.com, made in 2 minutes.',
  fields: [
    { key: 'clientId', label: 'Client ID', placeholder: '12345', secret: false, app: true },
    { key: 'clientSecret', label: 'Client Secret', secret: true, app: true },
  ],
  guest: {
    they: 'Pick the blog to post to, and press Approve.',
  },
  guide: ({ callbackUrl }) => [
    {
      title: 'Make an app',
      text: `Name it ${BRAND.name}, and give any description and website. Paste this under Redirect URLs, leave Javascript Origins empty, and press Create.`,
      link: {
        href: 'https://developer.wordpress.com/apps/new/',
        label: 'Open WordPress.com Developers',
      },
      copy: { label: 'Redirect URL', value: callbackUrl },
    },
    {
      title: 'Copy the Client ID and Client Secret',
      text: 'Press the name of the app to see them. Paste both here and save.',
    },
    {
      title: 'Connect',
      text: 'Pick the blog to post to, and press Approve. More than one blog? Add another account for each.',
      perms: true,
    },
  ],
  permissions: [
    {
      id: 'blog',
      label: 'Access to one blog',
      why: 'Publish, change and delete posts, and read and answer comments. You can take it back under Security › Connected apps.',
      need: 'required',
    },
    wordpress.permissions[1],
  ],
  oauth: true,
  impressions: undefined,

  async authorize(ctx, redirectUri, state) {
    // With the right keys WordPress.com refuses this code, else the keys.
    await refuseWrongApp(askToken(ctx, redirectUri, '-'), 'WordPress.com', KEYS)
    const old = ctx.token as Token | undefined
    return `${DOT_COM}/oauth2/authorize?${new URLSearchParams({
      client_id: appOf(ctx).client_id,
      redirect_uri: redirectUri,
      response_type: 'code',
      state,
      // The same blog when it signs in again.
      ...(old?.blog && { blog: String(old.blog) }),
    })}`
  },

  async callback(ctx, params, redirectUri) {
    signInRefused(params, 'WordPress.com')
    const what = 'WordPress.com sign-in'
    const res = await askToken(ctx, redirectUri, must(params.get('code'), what))
    if ([400, 401].includes(res.status)) {
      const { error } = await peekJson(res)
      throw new AuthExpiredError(
        error === 'invalid_client'
          ? `${what} failed: WordPress.com refused the ${KEYS}`
          : 'The sign-in at WordPress.com did not go through. Connect once more.',
      )
    }
    const r = await jsonOrThrow(res, what)
    const blog = Number(must(r.blog_id, what))
    ctx.token = {
      api: `${DOT_COM}/wp/v2/sites/${blog}`,
      bearer: must<string>(r.access_token, what),
      clientId: appOf(ctx).client_id,
      blog,
      host: new URL(must<string>(r.blog_url, what)).host,
      id: 0,
      moderates: false,
    } satisfies Token
    return this.test(ctx)
  },

  async test(ctx) {
    const what = 'WordPress.com check'
    const site = await about(ctx, what, '?fields=name,URL,icon,capabilities')
    const can = site.capabilities ?? {}
    const host = new URL(site.URL).host
    if (can.publish_posts === false || can.upload_files === false)
      throw new SetupError(
        `You may not publish on ${host}. Ask its owner for the role Author or Editor.`,
      )
    const me = await api(ctx, what, 'users/me')
    ctx.saveToken(
      (ctx.token = {
        ...tokenOf(ctx),
        host,
        id: must<number>(me.id, what),
        moderates: !!can.moderate_comments,
      } satisfies Token),
    )
    return {
      id: String(tokenOf(ctx).blog),
      name: site.name || host,
      handle: host,
      picture: site.icon?.img,
    }
  },

  followers: async (ctx) =>
    (await about(ctx, 'WordPress.com followers', '?fields=subscribers_count')).subscribers_count,

  async metrics(ctx, ids) {
    const out: Record<string, Metrics> = {}
    await fewAtATime(ids, async (id) => {
      const gone = (e: unknown) => {
        if (!(e instanceof ApiError) || ![403, 404].includes(e.status)) throw e
      }
      const [p, seen] = await Promise.all([
        about(ctx, 'WordPress.com post numbers', `/posts/${id}?fields=like_count,discussion`).catch(
          gone,
        ),
        // Not for every role.
        about(ctx, 'WordPress.com views', `/stats/post/${id}?fields=views`).catch(gone),
      ])
      if (p)
        out[id] = {
          impressions: seen?.views,
          likes: p.like_count ?? 0,
          reposts: 0,
          replies: p.discussion?.comment_count ?? 0,
        }
    })
    return out
  },
}
