import type { AnyRouter } from '@orpc/server'
import { RPCHandler } from '@orpc/server/fetch'
import { RequestLimitHandlerPlugin } from '@orpc/server/plugins'

import type { Actor, AuthProvider } from './auth/provider'
import type { Instance } from './instance'

export type HttpCtx = { inst: Instance; path: string; req: Request; actor: Actor | null }
/** App HTTP routes outside oRPC (OAuth callbacks, MCP, media). Return undefined to pass. */
export type HttpRoute = (ctx: HttpCtx) => Response | undefined | Promise<Response | undefined>

export type WebAssets = {
  /** index.html with relative asset URLs; `<base href>` is injected per request. */
  indexHtml: string
  /** Asset path (e.g. "assets/main-x1.js") to file. */
  files: Map<string, Blob>
}

const SECURITY_HEADERS = {
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'same-origin',
  'x-frame-options': 'DENY',
}

// Text compresses to a third or less (the app bundle: 553 KB to 178 KB). Images and video do not.
const TEXT = /^(text\/|application\/(javascript|json|manifest\+json)|image\/svg)/
const wantsGzip = (req: Request, type: string) =>
  TEXT.test(type) && /\bgzip\b/.test(req.headers.get('accept-encoding') ?? '')

// Web files never change while the server runs, so each is compressed once, on first request.
const gzips = new WeakMap<Blob, Promise<Uint8Array<ArrayBuffer>>>()
function gzipped(file: Blob) {
  let z = gzips.get(file)
  if (!z) gzips.set(file, (z = file.bytes().then((b) => Bun.gzipSync(b))))
  return z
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

export function createFetchHandler(opts: {
  provider: AuthProvider
  router: AnyRouter
  routes?: HttpRoute[]
  web?: WebAssets
}) {
  // Procedure inputs are small (files go to api/media), so a large body is refused before it
  // is read, signed in or not.
  const rpc = new RPCHandler(opts.router, {
    plugins: [new RequestLimitHandlerPlugin({ maxBodySize: 1024 * 1024 })],
  })
  const routes = opts.routes ?? []

  return async function handle(req: Request): Promise<Response> {
    const hit = opts.provider.route(req)
    if (!hit) return new Response('Not found', { status: 404 })
    const { inst, path } = hit

    // Built web files need no sign-in, so they skip the session lookup. Only hashed files under
    // assets/ never change; the service worker, manifest and icons keep their names.
    const file = opts.web?.files.get(path)
    if (file) {
      const headers = {
        'content-type': file.type,
        'cache-control': path.startsWith('assets/')
          ? 'public, max-age=31536000, immutable'
          : 'no-cache',
        'vary': 'accept-encoding',
      }
      if (!wantsGzip(req, file.type)) return new Response(file, { headers })
      return new Response(await gzipped(file), {
        headers: { ...headers, 'content-encoding': 'gzip' },
      })
    }

    const actor = opts.provider.actor(inst, req)

    // Reject cross-site writes. Browsers always send Origin on POST. It must be the public URL or
    // the address the browser used (so the app works before its URL is saved, and after a typo).
    // Only a valid API token skips this, since a browser never adds one by itself.
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      const origin = req.headers.get('origin')
      const same = (o: string) => URL.parse(o)?.host === new URL(req.url).host
      if (origin && origin !== inst.baseUrl.origin && !same(origin) && actor?.kind !== 'token') {
        return new Response('Cross-site request blocked', { status: 403 })
      }
    }

    if (path.startsWith('api/rpc')) {
      const resHeaders = new Headers()
      const { matched, response } = await rpc.handle(req, {
        prefix: `${inst.basePath}api/rpc` as `/${string}`,
        context: {
          inst,
          db: inst.db,
          dataDir: inst.dataDir,
          baseUrl: inst.baseUrl,
          actor,
          req,
          resHeaders,
        },
      })
      if (matched) {
        resHeaders.forEach((v, k) => response.headers.append(k, v))
        return compressJson(req, response)
      }
      return Response.json({ error: 'Unknown procedure' }, { status: 404 })
    }

    for (const r of routes) {
      const res = await r({ inst, path, req, actor })
      if (res) return res
    }

    if (opts.web) {
      if (req.method === 'GET' && !path.startsWith('api/') && !/\.[a-z0-9]{2,5}$/i.test(path)) {
        const html = opts.web.indexHtml.replace(
          '<head>',
          `<head><base href="${Bun.escapeHTML(inst.basePath)}">`,
        )
        const headers = {
          'content-type': 'text/html; charset=utf-8',
          'cache-control': 'no-cache',
          'vary': 'accept-encoding',
          ...SECURITY_HEADERS,
        }
        if (!wantsGzip(req, headers['content-type'])) return new Response(html, { headers })
        return new Response(Bun.gzipSync(html), {
          headers: { ...headers, 'content-encoding': 'gzip' },
        })
      }
    }
    return new Response('Not found', { status: 404 })
  }
}
