// The sign-in for apps that take no token by hand (Claude and ChatGPT on the web and phone): OAuth,
// as the MCP specification asks. The app sends the person here, they pick what it may do, and it
// gets an ordinary MCP token, listed in Settings › MCP like the others until it is revoked.
import { z } from 'zod'

import { BRAND } from '../../brand'
import type { Actor } from '../../core/auth/provider'
import { newToken } from '../../core/auth/tokens'
import { errMsg, UserError } from '../../core/errors'
import type { Instance } from '../../core/instance'
import { fetchPublicOnce, readCapped } from '../../core/public-fetch'
import { allows, type Scope, SCOPE_LABEL } from '../../core/scopes'
import type { HttpRoute } from '../../core/server'
import { cut } from '../platforms/count'
import { mcpEnabled } from './mcp'
import { only, setGroup } from './mcp-group'

/** How long an app has to swap the code it is sent back with for its token. */
const CODE_MS = 2 * 60_000
const MAX_BODY = 16 * 1024

type Pending = {
  actor: Actor
  clientId: string
  redirectUri: string
  challenge: string
  name: string
  scope: Scope
  /** The one channel group it sees, if not all, and that in words. */
  group?: string
  sees: string
  expires: number
}
/** Codes on their way to an app, used once. In memory: after a restart the person connects again. */
const codes = new WeakMap<Instance, Map<string, Pending>>()

const LOCAL = ['localhost', '127.0.0.1', '[::1]']
const isLocal = (u: URL) => u.protocol === 'http:' && LOCAL.includes(u.hostname)
/** What a browser opens by itself, or runs: never the address of an app. */
const BROWSER = ['http:', 'javascript:', 'vbscript:', 'data:', 'blob:', 'file:', 'filesystem:']
/**
 * Where an app may be sent back to: a page over https, or an app on the person's own device, by http
 * there or by an address of its own (Cursor has `cursor://…`).
 */
const redirect = z
  .string()
  .max(2000)
  .refine((s) => {
    const u = URL.parse(s)
    return !!u && !u.hash && (isLocal(u) || !BROWSER.includes(u.protocol))
  }, 'Use an https address, or that of an app on this device.')

/** Gemini has six. */
const redirects = z.array(redirect).min(1).max(20)
/** What an app calls itself, without hidden characters, which could make it read as another name. */
const appName = z
  .string()
  .transform((s) => cut(s.replace(/\p{C}/gu, '').trim(), 80))
  .catch('')

const registration = z.object({
  client_name: appName,
  redirect_uris: redirects,
})
type App = { name: string; redirects: string[] }

/**
 * Anyone may register an app, so its id only holds what it said about itself: nothing to store, or
 * to fill the database with. Anyone can also write an id by hand, so it is checked again when read.
 * What the app may do is decided by the person, on the page they are sent to.
 */
const idOf = (app: App) => Buffer.from(JSON.stringify(app)).toString('base64url')
function appOf(id: string): App | null {
  try {
    const app = z
      .object({ name: appName, redirects })
      .safeParse(JSON.parse(Buffer.from(id, 'base64url').toString()))
    return app.success ? app.data : null
  } catch {
    return null
  }
}

/** What an app says about itself at its own address, which is its id. Other fields are left alone. */
const metadata = z.object({
  client_id: z.string(),
  client_name: appName,
  redirect_uris: z.array(z.string()),
})

/**
 * The app behind an id: an address where it says who it is (a Client ID Metadata Document, as Claude,
 * ChatGPT and VS Code have), or what `idOf` made. Read each time: people connect an app once.
 */
async function appFor(inst: Instance, id: string): Promise<App | null> {
  if (!id.startsWith('https://')) return appOf(id)
  const u = URL.parse(id)
  if (u?.href !== id) return null
  try {
    // One that leads elsewhere is refused: a site that forwards anywhere would vouch for any app.
    const res = await fetchPublicOnce(inst, u)
    if (!res.ok) throw new Error(`It answered ${res.status}.`)
    const said = metadata.parse(JSON.parse((await readCapped(res, MAX_BODY)) ?? ''))
    if (said.client_id !== id) return null
    return { name: said.client_name, redirects: said.redirect_uris }
  } catch (e) {
    inst.log.warn(`who the app at ${id} is`, errMsg(e))
    throw new UserError(
      `${BRAND.name} could not read who this app is at ${u.host}. Try again in a minute.`,
    )
  }
}

/** An app on this computer listens on any free port: only the rest of its address must match. */
function sameRedirect(a: string, b: string): boolean {
  const bare = (s: string) => {
    const u = URL.parse(s)
    if (u && isLocal(u)) u.port = ''
    return u?.href
  }
  return bare(a) === bare(b)
}

/** What the app adds to the link it opens. */
const link = z.object({
  client_id: z.string().max(12_000),
  redirect_uri: redirect,
  code_challenge: z.string().regex(/^[\w-]{43}$/),
  code_challenge_method: z.literal('S256'),
  response_type: z.literal('code'),
  state: z.string().max(4000).optional(),
})
type SignIn = z.infer<typeof link>

/** The address without its last slash, as OAuth names a server. */
const issuer = (inst: Instance) => inst.url('').replace(/\/$/, '')

function back(inst: Instance, input: SignIn, q: Record<string, string>): string {
  const u = new URL(input.redirect_uri)
  for (const [k, v] of Object.entries({ ...q, iss: issuer(inst) })) u.searchParams.set(k, v)
  if (input.state !== undefined) u.searchParams.set('state', input.state)
  return u.href
}

/** The app and link behind a request, or why it cannot go on. */
async function read(inst: Instance, query: Record<string, string>) {
  if (!mcpEnabled(inst))
    throw new UserError('The MCP server is off. Turn it on in Settings › MCP, then connect again.')
  const { data: input } = link.safeParse(query)
  const app = input && (await appFor(inst, input.client_id))
  if (!input || !app?.redirects.some((r) => sameRedirect(r, input.redirect_uri)))
    throw new UserError('This link is not complete. Start again from the app you are connecting.')
  const u = new URL(input.redirect_uri)
  return { input, u, name: app.name || u.hostname }
}

/** The app asking, for the page that asks the person. */
export async function asking(inst: Instance, query: Record<string, string>) {
  const { input, u, name } = await read(inst, query)
  return {
    /** What it calls itself: anyone can write "Claude" there, so the page shows the site too. */
    name,
    /** The site the person is sent back to, or null for an app on their own device. */
    host: u.protocol === 'https:' ? u.host : null,
    cancel: back(inst, input, { error: 'access_denied' }),
  }
}

/** The person allowed it: where to send them, with a code the app swaps for its token. */
export async function allow(
  inst: Instance,
  actor: Actor,
  query: Record<string, string>,
  scope: Scope,
  group?: string,
): Promise<string> {
  const { input, name } = await read(inst, query)
  if (!allows(actor.scope, scope))
    throw new UserError(`${SCOPE_LABEL[scope]} access needs a ${SCOPE_LABEL[scope]} session.`)
  const sees = only(inst, group)
  const now = inst.now().getTime()
  const map = codes.get(inst) ?? new Map<string, Pending>()
  codes.set(inst, map)
  for (const [k, p] of map) if (p.expires < now) map.delete(k)
  const code = newToken('wpc_')
  map.set(code, {
    actor,
    clientId: input.client_id,
    redirectUri: input.redirect_uri,
    challenge: input.code_challenge,
    name,
    scope,
    group,
    sees,
    expires: now + CODE_MS,
  })
  return back(inst, input, { code })
}

const fail = (error: string, error_description: string) =>
  Response.json({ error, error_description }, { status: 400, headers: NO_STORE })
const NO_STORE = { 'cache-control': 'no-store' }

/** The access never ends by itself, but Claude Code takes an answer that does not say so as one hour. */
const TEN_YEARS_S = 315_360_000

async function token(inst: Instance, req: Request): Promise<Response> {
  const q = new URLSearchParams((await readCapped(req, MAX_BODY)) ?? '')
  if (q.get('grant_type') !== 'authorization_code')
    return fail('unsupported_grant_type', 'Only authorization_code is supported.')
  const map = codes.get(inst)
  const code = q.get('code') ?? ''
  const p = map?.get(code)
  // Used once, right or wrong.
  map?.delete(code)
  const proof = new Bun.CryptoHasher('sha256')
    .update(q.get('code_verifier') ?? '')
    .digest('base64url')
  const made =
    p &&
    p.expires >= inst.now().getTime() &&
    // Left out by an app that names itself in a header instead: the proof does its work.
    [null, p.clientId].includes(q.get('client_id')) &&
    // OAuth 2.1 leaves it out here (the proof does its work); 2.0 sends it, and it must match.
    [null, p.redirectUri].includes(q.get('redirect_uri')) &&
    p.challenge === proof &&
    inst.auth.createApiToken(p.name, p.scope, p.actor.id)
  if (!made) return fail('invalid_grant', 'This code is wrong, used or too old. Connect again.')
  if (p.group) setGroup(inst, made.row.id, p.group)
  inst.audit.add(
    p.actor,
    'token.create',
    `Connected the app “${p.name}” to MCP (${SCOPE_LABEL[p.scope]}${p.group ? `, ${p.sees}` : ''})`,
    made.row.id,
  )
  return Response.json(
    { access_token: made.token, token_type: 'Bearer', expires_in: TEN_YEARS_S, scope: p.scope },
    { headers: NO_STORE },
  )
}

async function register(req: Request): Promise<Response> {
  let body: unknown
  try {
    body = JSON.parse((await readCapped(req, MAX_BODY)) ?? '')
  } catch {}
  const r = registration.safeParse(body)
  if (!r.success)
    return fail('invalid_redirect_uri', 'Send redirect_uris: https, or an app on this device.')
  return Response.json(
    {
      client_id: idOf({ name: r.data.client_name, redirects: r.data.redirect_uris }),
      client_name: r.data.client_name,
      redirect_uris: r.data.redirect_uris,
      token_endpoint_auth_method: 'none',
      grant_types: ['authorization_code'],
      response_types: ['code'],
    },
    { status: 201, headers: NO_STORE },
  )
}

/** Sent with a 401, so an app that can sign in finds out where. */
export const signInAt = (inst: Instance) =>
  `Bearer resource_metadata="${inst.url('.well-known/oauth-protected-resource')}"`

/** What an app reads and calls by itself. The page the person sees (oauth/authorize) is the web app's. */
export const signInRoute: HttpRoute = ({ inst, path, req }) => {
  if (req.method === 'POST' && path === 'oauth/register') return register(req)
  if (req.method === 'POST' && path === 'oauth/token') return token(inst, req)
  // The path of what is asked about may follow (".../oauth-protected-resource/mcp").
  const doc = path.match(
    /^\.well-known\/oauth-(protected-resource|authorization-server)(\/|$)/,
  )?.[1]
  if (!doc || req.method !== 'GET') return
  return Response.json(
    doc === 'protected-resource'
      ? {
          resource: inst.url('mcp'),
          authorization_servers: [issuer(inst)],
          bearer_methods_supported: ['header'],
        }
      : {
          issuer: issuer(inst),
          authorization_endpoint: inst.url('oauth/authorize'),
          token_endpoint: inst.url('oauth/token'),
          client_id_metadata_document_supported: true,
          registration_endpoint: inst.url('oauth/register'),
          response_types_supported: ['code'],
          grant_types_supported: ['authorization_code'],
          code_challenge_methods_supported: ['S256'],
          token_endpoint_auth_methods_supported: ['none'],
          authorization_response_iss_parameter_supported: true,
        },
  )
}
