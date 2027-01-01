import { BRAND } from '../../brand'
import {
  AuthExpiredError,
  type GuideStep,
  jsonOrThrow,
  type KeyField,
  lookAtSignIn,
  must,
  peekJson,
  type PlatformCtx,
  refuseWrongApp,
  sentNothing,
  SetupError,
  signInRefused,
} from './types'

// Signing in with Google, through the person's own app there: what YouTube and Blogger share.

export type GoogleToken = {
  token: string
  refresh: string
  /** When `token` runs out: an hour after it was made. */
  exp: number
  /** The app it belongs to. */
  clientId: string
  scopes: string[]
}

const SCOPE = 'https://www.googleapis.com/auth/'
const KEYS = 'Client ID or Client secret. Copy both again.'

const appOf = ({ keys }: PlatformCtx) => {
  if (!keys.clientId || !keys.clientSecret)
    throw new SetupError('Add the Google Client ID and Client secret')
  return { id: keys.clientId.trim(), secret: keys.clientSecret.trim() }
}
export function googleToken(ctx: PlatformCtx): GoogleToken {
  const t = ctx.token as GoogleToken | undefined
  if (!t?.token) throw new SetupError(`Connect ${ctx.name} first`)
  if (t.clientId !== appOf(ctx).id)
    throw new AuthExpiredError(`This sign-in belongs to another Google app. Reconnect ${ctx.name}.`)
  return t
}

const askToken = (ctx: PlatformCtx, form: Record<string, string>) => {
  const { id, secret } = appOf(ctx)
  return ctx.fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    body: new URLSearchParams({ ...form, client_id: id, client_secret: secret }),
  })
}

/** Asks Google for tokens, with a code from its sign-in page or the refresh token. */
async function getToken(ctx: PlatformCtx, what: string, form: Record<string, string>) {
  const { id } = appOf(ctx)
  const res = await askToken(ctx, form)
  if ([400, 401].includes(res.status)) {
    const { error } = await peekJson(res)
    if (/client/.test(error ?? ''))
      throw new AuthExpiredError(`${what} failed: Google refused the ${KEYS}`)
    if (error === 'invalid_grant' && form.refresh_token)
      throw new AuthExpiredError(
        `Google signed Wingpost out. Reconnect ${ctx.name}. If this comes back every week, your Google app is still in testing: open Audience there and press Publish app.`,
      )
  }
  const r = await jsonOrThrow(res, what)
  return {
    token: must<string>(r.access_token, what),
    // It comes with the first one only.
    refresh: r.refresh_token as string | undefined,
    exp: Date.now() + Number(r.expires_in ?? 3600) * 1000,
    clientId: id,
    scopes: (r.scope ?? '').split(' ').map((s: string) => s.replace(SCOPE, '')),
  }
}

async function renew(ctx: PlatformCtx) {
  const old = googleToken(ctx)
  const { refresh, ...next } = await getToken(ctx, `${ctx.name} sign-in renewal`, {
    grant_type: 'refresh_token',
    refresh_token: old.refresh,
  })
  const t: GoogleToken = { ...old, ...next, refresh: refresh ?? old.refresh }
  ctx.saveToken(t)
  return (ctx.token = t)
}
/** The account's token, renewed when it has less than five minutes left. */
export const freshGoogle = async (ctx: PlatformCtx) =>
  googleToken(ctx).exp - Date.now() < 300_000 ? renew(ctx) : googleToken(ctx)

/** Any call as the account. */
export async function asGoogle(ctx: PlatformCtx, url: string, init: RequestInit = {}) {
  const go = (t: GoogleToken) => {
    const headers = new Headers(init.headers)
    headers.set('authorization', `Bearer ${t.token}`)
    return ctx.fetch(url, { ...init, headers })
  }
  // Nothing goes out while the token is renewed, so a failure there is safe to try again.
  const no = (e: unknown) => {
    throw sentNothing(e)
  }
  const res = await go(await freshGoogle(ctx).catch(no))
  return res.status === 401 ? go(await renew(ctx).catch(no)) : res
}

/** `authorize` of a platform. */
export async function googleSignIn(ctx: PlatformCtx, redirectUri: string, state: string) {
  // With the right keys Google refuses this code, else the keys.
  const asked = askToken(ctx, {
    grant_type: 'authorization_code',
    code: '-',
    redirect_uri: redirectUri,
  })
  await refuseWrongApp(asked, 'Google', KEYS)
  const page = `https://accounts.google.com/o/oauth2/v2/auth?${new URLSearchParams({
    client_id: appOf(ctx).id,
    redirect_uri: redirectUri,
    response_type: 'code',
    scope: ctx.scopes.map((s) => SCOPE + s).join(' '),
    state,
    // For a token that can be renewed, each time.
    access_type: 'offline',
    prompt: 'select_account consent',
  })}`
  // Google leads to a page that says what is wrong, named in base64 in its address.
  const { to = '' } = (await lookAtSignIn(ctx, page)) ?? {}
  const error = URL.parse(to)?.searchParams.get('authError') ?? ''
  if (Buffer.from(error, 'base64').includes('redirect_uri_mismatch'))
    throw new SetupError(
      `The Google app does not know ${BRAND.name}'s address yet. Open its client in Google's console and add ${redirectUri} under Authorized redirect URIs. It may take a few minutes to work.`,
    )
  return page
}

/** Back from Google's page: keeps the sign-in, unless what every post `needs` was left unticked. */
export async function googleSignedIn(
  ctx: PlatformCtx,
  params: URLSearchParams,
  redirectUri: string,
  needs: string,
  without: string,
) {
  signInRefused(params, 'Google')
  const t = await getToken(ctx, 'Google sign-in', {
    grant_type: 'authorization_code',
    code: must(params.get('code'), 'Google sign-in'),
    redirect_uri: redirectUri,
  })
  if (!t.scopes.includes(needs)) throw new SetupError(without)
  ctx.saveToken((ctx.token = { ...t, refresh: must(t.refresh, 'Google sign-in') }))
}

export const GOOGLE_KEYS: KeyField[] = [
  {
    key: 'clientId',
    label: 'Client ID',
    placeholder: '1234-abc.apps.googleusercontent.com',
    secret: false,
    app: true,
  },
  { key: 'clientSecret', label: 'Client secret', secret: true, app: true },
]

export const GOOGLE_STUCK =
  '“Access blocked” with error 403: the app is still in testing. In Google Cloud open Audience and press Publish app.'

/** For someone who signs in by a link they were sent. */
export const GOOGLE_GUEST = {
  they: 'Google says it has not verified the app, as it is made only for this. Press Advanced, then Go to Wingpost, and tick the permission. If you opened this page inside another app, such as a chat, open it in your browser first: Google asks for that.',
}

/** The steps of a guide that make the app, once its API is on. */
export const googleApp = (callbackUrl: string): GuideStep[] => [
  {
    title: 'Set up the sign-in page',
    text: 'Press Get started. Name the app Wingpost, give your email, and pick External. Then open Audience and press Publish app: while the app is in testing, Google signs you out every 7 days. It needs no review, as only you use it.',
    link: {
      href: 'https://console.cloud.google.com/auth/overview',
      label: 'Open Google Auth Platform',
    },
  },
  {
    title: 'Create the client',
    text: 'Pick Web application, and paste this under Authorized redirect URIs.',
    link: {
      href: 'https://console.cloud.google.com/auth/clients/create',
      label: 'Create a client',
    },
    copy: { label: 'Authorized redirect URI', value: callbackUrl },
  },
  {
    title: 'Copy the Client ID and secret',
    text: 'Google shows the secret only now. Paste both here and save.',
  },
]
