import { promisify } from 'node:util'
import { brotliCompress, constants } from 'node:zlib'

import type { AnyRouter } from '@orpc/server'
import { onError, ORPCError, ValidationError } from '@orpc/server'
import { RPCHandler } from '@orpc/server/fetch'
import { RequestLimitHandlerPlugin } from '@orpc/server/plugins'
import { z } from 'zod'

import { type Actor, type AuthProvider, sessionCookie, sessionToken } from './auth/provider'
import type { Instance } from './instance'
import { isPrivateAddress } from './public-fetch'

/** New each time the server starts, so an open page can tell it restarted (an upgrade, a restore). */
export const BOOT = crypto.randomUUID()

// What a refused input says, in plain words (the first problem is shown to the person). A field's
// own message, where it has one, comes first.
z.config({
  customError: (iss) => {
    if (iss.code === 'too_big') {
      const n = String(iss.maximum)
      if (iss.origin === 'string') return `Too long: at most ${n} characters.`
      return iss.origin === 'array' ? `Too many: at most ${n}.` : `Too big: at most ${n}.`
    }
    if (iss.code === 'too_small') {
      const n = String(iss.minimum)
      if (iss.origin !== 'string') return `Too small: at least ${n}.`
      return n === '1' ? 'This cannot be empty.' : `Too short: at least ${n} characters.`
    }
    return iss.code === 'invalid_type' && iss.input === undefined ? 'This is missing.' : undefined
  },
})

type HttpCtx = {
  inst: Instance
  path: string
  req: Request
  actor: Actor | null
  /** As in `WebAssets`. */
  chatPage?: string
}
/** App HTTP routes outside oRPC (OAuth callbacks, MCP, media). Return undefined to pass. */
export type HttpRoute = (ctx: HttpCtx) => Response | undefined | Promise<Response | undefined>

export type WebAssets = {
  /** index.html with relative asset URLs; `<base href>` is injected per request. */
  indexHtml: string
  /** The page AI apps show in the chat, whole in one file. */
  chatPage: string
  /** Asset path (e.g. "assets/main-x1.js") to file. */
  files: Map<string, Blob>
}

const SECURITY_HEADERS = {
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'same-origin',
  'x-frame-options': 'DENY',
}

/** The app runs only its own scripts (no inline ones), and loads nothing from other servers. Link-card pictures are data: URLs. */
const APP_CSP = [
  "default-src 'self'",
  "script-src 'self' 'wasm-unsafe-eval'", // WebAssembly, which reads iPhone photos (web/heic.ts)
  "style-src 'self' 'unsafe-inline'", // UI parts add <style> tags
  "img-src 'self' data:",
  // blob: a video picked for upload, to take its still.
  "media-src 'self' blob:",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join('; ')

// Text compresses to a third or less. Images and video do not.
const TEXT = /^(text\/|application\/(javascript|json|manifest\+json)|image\/svg)/
/** Whether the browser takes `how`: "gzip, br;q=0" says no to the second. */
const takes = (req: Request, how: 'gzip' | 'br') =>
  (req.headers.get('accept-encoding') ?? '')
    .split(',')
    .map((e) => e.trim().split(/\s*;\s*q=/))
    .some(([name, q = '1']) => name === how && +q > 0)
const wantsGzip = (req: Request, type: string) => TEXT.test(type) && takes(req, 'gzip')

const brotli = promisify(brotliCompress)
// Web files never change while the server runs, so each is compressed once, on first request.
// Brotli, which browsers take over https, makes them a tenth smaller still. Its two best levels take
// ten times as long for little more: seconds on a small computer, while someone waits.
const LEVEL = { params: { [constants.BROTLI_PARAM_QUALITY]: 9 } }
const zipped = { gzip: new WeakMap<Blob, Promise<Zip>>(), br: new WeakMap<Blob, Promise<Zip>>() }
type Zip = Uint8Array<ArrayBuffer>
function zip(file: Blob, how: 'gzip' | 'br') {
  let z = zipped[how].get(file)
  if (!z) {
    z = file.bytes().then((b) => (how === 'br' ? brotli(b, LEVEL) : Bun.gzipSync(b)))
    zipped[how].set(file, z)
  }
  return z
}

/** Sends a web file or page, compressed when the browser takes it. */
async function send(
  req: Request,
  body: Blob | string,
  headers: Record<string, string> & { 'content-type': string },
) {
  const h = { ...headers, vary: 'accept-encoding' }
  if (!wantsGzip(req, h['content-type'])) return new Response(body, { headers: h })
  const isFile = typeof body !== 'string'
  const how = isFile && takes(req, 'br') ? 'br' : 'gzip'
  return new Response(isFile ? await zip(body, how) : Bun.gzipSync(body), {
    headers: { ...h, 'content-encoding': how },
  })
}

/** Post lists and the app state can run to hundreds of KB on a phone: gzip JSON answers. */
function compressJson(req: Request, res: Response) {
  const type = res.headers.get('content-type') ?? ''
  if (!res.body || !type.startsWith('application/json') || !wantsGzip(req, type)) return res
  const headers = new Headers(res.headers)
  headers.set('content-encoding', 'gzip')
  headers.append('vary', 'accept-encoding')
  headers.delete('content-length')
  return new Response(res.body.pipeThrough(new CompressionStream('gzip')), {
    status: res.status,
    headers,
  })
}

/**
 * Who is asking: the address that connected, or, when that is a proxy on this machine or network,
 * the address it added last to X-Forwarded-For (one from the internet cannot set it).
 */
function clientOf(req: Request, ip: string): string {
  const fwd = req.headers.get('x-forwarded-for')?.split(',').at(-1)?.trim()
  return fwd && isPrivateAddress(ip) ? fwd : ip
}

export function createFetchHandler(opts: {
  provider: AuthProvider
  router: AnyRouter
  routes?: HttpRoute[]
  web?: WebAssets
  /** The <title> of a page, and what a chat shows of a link to it. Null: the app's name. */
  titleOf?: (inst: Instance, path: string) => string | null
}) {
  // Procedure inputs are small (files go to api/media), so a large body is refused before it
  // is read, signed in or not.
  const rpc = new RPCHandler(opts.router, {
    plugins: [new RequestLimitHandlerPlugin({ maxBodySize: 1024 * 1024 })],
    // A refused input says why (e.g. "A post takes at most 20 files."), not just that it was refused.
    clientInterceptors: [
      onError((e) => {
        if (e instanceof ORPCError && e.cause instanceof ValidationError && e.cause.issues[0])
          throw new ORPCError('BAD_REQUEST', { message: e.cause.issues[0].message, cause: e })
      }),
    ],
  })
  const routes = opts.routes ?? []

  return async function handle(
    req: Request,
    server?: { requestIP(r: Request): { address: string } | null },
  ): Promise<Response> {
    // Outside any sub-path or tenant, for `wingpost health` (the image's HEALTHCHECK).
    if (new URL(req.url).pathname === '/healthz') return new Response('ok')
    const hit = opts.provider.route(req)
    if (!hit) {
      // The public URL moved to a sub-path: a bookmark or an installed app at the old one follows.
      // A path, not an address made from the Host header: behind a proxy that would be plain
      // http or an inside name.
      const home = opts.provider.home?.(req)
      const { pathname } = new URL(req.url)
      if (home && pathname.includes('/api/rpc/')) return moved(home)
      return home && ['GET', 'HEAD'].includes(req.method)
        ? new Response(null, { status: 302, headers: { location: home } })
        : new Response('Not found', { status: 404 })
    }
    const { inst, path } = hit
    // Also under the sub-path, for a page waiting on a restart behind a proxy that passes only it.
    if (path === 'healthz') return new Response('ok')

    // Built web files need no sign-in, so they skip the session lookup. Only hashed files under
    // assets/ never change; the service worker, manifest and icons keep their names.
    const file = opts.web?.files.get(path)
    if (file) {
      const cache = path.startsWith('assets/') ? 'public, max-age=31536000, immutable' : 'no-cache'
      const headers = { 'content-type': file.type, 'cache-control': cache }
      return send(req, file, headers)
    }

    const actor = opts.provider.actor(inst, req)
    // Read once: the public URL is a settings lookup.
    const baseUrl = inst.baseUrl

    // Reject cross-site writes. Browsers always send Origin on POST. It must be the public URL or
    // the address the browser used (so the app works before its URL is saved, and after a typo).
    // A proxy may rename the host (nginx without `proxy_set_header Host`): then the browser's own
    // Sec-Fetch-Site, which a page cannot set, says the request comes from this app.
    // Only a valid API token skips this, since a browser never adds one by itself.
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      const origin = req.headers.get('origin')
      const same = (o: string) =>
        URL.parse(o)?.host === new URL(req.url).host ||
        req.headers.get('sec-fetch-site') === 'same-origin'
      if (origin && origin !== baseUrl.origin && !same(origin) && actor?.kind !== 'token') {
        return new Response('Cross-site request blocked', { status: 403 })
      }
    }

    if (path.startsWith('api/rpc/')) {
      const resHeaders = new Headers()
      const { matched, response } = await rpc.handle(req, {
        prefix: `${baseUrl.pathname}api/rpc` as `/${string}`,
        context: {
          inst,
          db: inst.db,
          dataDir: inst.dataDir,
          baseUrl,
          actor,
          req,
          client: clientOf(req, server?.requestIP(req)?.address ?? ''),
          resHeaders,
        },
      })
      // The app asks for its state while open: the sign-in cookie is renewed then, so a device used
      // every day is never signed out by the cookie's 400 days running out. Not once another tab has
      // signed out or in meanwhile: this one would come back in its place.
      const token = sessionToken(req)
      if (
        matched &&
        actor?.kind === 'session' &&
        path === 'api/rpc/state' &&
        token &&
        inst.auth.active(actor)
      )
        resHeaders.append('set-cookie', sessionCookie(baseUrl, req, token))
      if (matched) {
        resHeaders.forEach((v, k) => response.headers.append(k, v))
        return compressJson(req, response)
      }
      return Response.json({ error: 'Unknown procedure' }, { status: 404 })
    }

    for (const r of routes) {
      const res = await r({ inst, path, req, actor, chatPage: opts.web?.chatPage })
      if (res) return res
    }

    // Any other page is the app itself, which routes in the browser.
    if (
      opts.web &&
      // HEAD too: uptime monitors and curl -I ask that way.
      (req.method === 'GET' || req.method === 'HEAD') &&
      !path.startsWith('api/') &&
      // Machine-read addresses the app does not have get a plain 404.
      !path.startsWith('.well-known/') &&
      !/\.[a-z0-9]{2,5}$/i.test(path)
    ) {
      // An address typed or joined with a slash too many (https://host//): the app cannot open there.
      if (path.startsWith('/')) {
        const to = baseUrl.pathname + path.replace(/^\/+/, '') + new URL(req.url).search
        return new Response(null, { status: 302, headers: { location: to } })
      }
      const own = opts.titleOf?.(inst, path)
      let html = opts.web.indexHtml
        .replace(
          '<head>',
          `<head><base href="${Bun.escapeHTML(baseUrl.pathname)}"><meta name="boot" content="${BOOT}">`,
        )
        .replace(/<title>.*?<\/title>/, (its) => own ?? its)
      // One for others, in whatever language they read: their browser may translate it. It does
      // without the app itself (assets.ts).
      if (own)
        html = html
          .replace(' translate="no"', '')
          .replace(/<meta name="google"[^>]*>/, '')
          .replace(/<link data-app[^>]*>/g, '')
      const headers = {
        'content-type': 'text/html; charset=utf-8',
        // no-transform: Cloudflare's Rocket Loader rewrites the script tag, which leaves a blank page.
        'cache-control': 'no-cache, no-transform',
        'content-security-policy': APP_CSP,
        ...SECURITY_HEADERS,
      }
      return send(req, html, headers)
    }
    // An app still open at a sub-path the public URL moved away from.
    if (path.includes('api/rpc/')) return moved(baseUrl.pathname)
    return new Response('Not found', { status: 404 })
  }
}

/**
 * The answer to an app still open at an address the public URL moved away from (another device or
 * `wingpost url` changed it): an API error that names where the app is now, so it goes there.
 */
const moved = (home: string) =>
  Response.json(
    {
      json: {
        defined: false,
        code: 'MOVED',
        message: `Wingpost moved to ${home}. Open it there.`,
        data: { home },
      },
    },
    { status: 404 },
  )
