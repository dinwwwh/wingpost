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

    const actor = opts.provider.actor(inst, req)

    // Reject cross-site writes. Browsers always send Origin on POST. It must be the public URL or
    // the address the browser used (so the app works before its URL is saved, and after a typo).
    // Only a valid API token skips this, since a browser never adds one by itself.
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      const origin = req.headers.get('origin')
      const same = (o: string) => URL.canParse(o) && new URL(o).host === new URL(req.url).host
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
        return response
      }
      return Response.json({ error: 'Unknown procedure' }, { status: 404 })
    }

    for (const r of routes) {
      const res = await r({ inst, path, req, actor })
      if (res) return res
    }

    if (opts.web) {
      const file = opts.web.files.get(path)
      if (file)
        return new Response(file, {
          headers: {
            'content-type': file.type,
            'cache-control': 'public, max-age=31536000, immutable',
          },
        })
      if (req.method === 'GET' && !path.startsWith('api/') && !/\.[a-z0-9]{2,5}$/i.test(path)) {
        const html = opts.web.indexHtml.replace(
          '<head>',
          `<head><base href="${escapeAttr(inst.basePath)}">`,
        )
        return new Response(html, {
          headers: {
            'content-type': 'text/html; charset=utf-8',
            'cache-control': 'no-cache',
            ...SECURITY_HEADERS,
          },
        })
      }
    }
    return new Response('Not found', { status: 404 })
  }
}

const escapeAttr = (s: string) =>
  s.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;')
