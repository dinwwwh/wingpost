import { existsSync } from 'node:fs'
import { join } from 'node:path'

import { asc } from 'drizzle-orm'

import { BRAND } from '../brand'
import type { Actor } from '../core/auth/provider'
import type { Instance } from '../core/instance'
import { allows } from '../core/scopes'
import type { HttpRoute } from '../core/server'
import { indexTar, type TarSource, tarStream } from '../core/tar'
import { PLATFORMS } from './platforms'
import { inbox, metrics } from './schema'
import * as channels from './services/channels'
import { UserError } from './services/context'
import * as mcp from './services/mcp'
import * as media from './services/media'
import * as posts from './services/posts'
import { general } from './services/settings'

const deny = (status: number, msg: string) => Response.json({ error: msg }, { status })

/** App routes outside oRPC: OAuth callbacks, media files, downloads and the PWA manifest. */
const routes: HttpRoute[] = [
  async ({ inst, path, req, actor }) => {
    const m = path.match(/^oauth\/([a-z0-9-]+)\/callback$/)
    if (!m) return
    const id = m[1]
    if (!PLATFORMS.some((p) => p.id === id)) return deny(404, 'Unknown platform')
    const back = (q: string) => Response.redirect(inst.url(`settings/channels?ch=${id}&${q}`), 302)
    if (!actor || !allows(actor.scope, 'full'))
      return back(
        `error=${encodeURIComponent('Open this link in a browser that is signed in with full access.')}`,
      )
    try {
      const acc = await channels.finishOAuth(inst, id, new URL(req.url).searchParams)
      inst.audit.add(
        actor,
        'channel.connect',
        `Connected ${channels.describe(inst, id).name} as ${acc.name}`,
        id,
      )
      return back('connected=1')
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e)
      inst.log.warn(`oauth ${id}`, msg)
      return back(`error=${encodeURIComponent(msg.slice(0, 300))}`)
    }
  },

  async ({ inst, path, req, actor }) => {
    if (path !== 'api/media' || req.method !== 'POST') return
    if (!actor || !allows(actor.scope, 'draft'))
      return deny(actor ? 403 : 401, 'Uploading needs draft access')
    const form = await req.formData().catch(() => null)
    const files = form?.getAll('file').filter((f): f is File => f instanceof File) ?? []
    if (!files.length) return deny(400, "Send one or more files as 'file'")
    try {
      const out = []
      for (const f of files) {
        const m = await media.upload(
          inst,
          f,
          ((a) => (typeof a === 'string' ? a : ''))(form?.get('alt')),
        )
        inst.audit.add(actor, 'media.upload', `Uploaded ${m.name}`, m.id)
        out.push(m)
      }
      return Response.json(out)
    } catch (e) {
      return deny(
        e instanceof UserError ? 400 : 500,
        e instanceof Error ? e.message : 'Upload failed',
      )
    }
  },

  ({ inst, path, actor }) => {
    if (!path.startsWith('media/')) return
    if (!actor) return deny(401, 'Sign in first')
    try {
      const key = path.slice('media/'.length)
      const row = media.byKey(inst, key)
      const f = inst.files.file(key)
      if (!row || !f.size) return deny(404, 'Not found')
      // Served as its checked type, in a sandbox, so an uploaded file can never run as a page here.
      return new Response(f, {
        headers: {
          'content-type': row.mime,
          'cache-control': 'private, max-age=86400',
          'x-content-type-options': 'nosniff',
          'content-security-policy': "sandbox; default-src 'none'",
        },
      })
    } catch {
      return deny(404, 'Not found')
    }
  },

  ({ inst, path, actor }) => {
    const m = path.match(/^api\/backups\/([A-Za-z0-9._-]+\.tar)$/)
    if (!m) return
    if (!actor || !allows(actor.scope, 'full'))
      return deny(actor ? 403 : 401, 'Downloading backups needs full access')
    const p = join(inst.dataDir, 'backups', m[1])
    if (!existsSync(p)) return deny(404, 'Not found')
    // Secrets are write-only, so a download leaves out secret.key: its saved keys can't be
    // read, and must be entered again after restoring it on another server.
    const f = Bun.file(p)
    const key = indexTar(p).find((e) => e.name === 'secret.key')
    const [from, to] = key
      ? [key.offset - 512, key.offset + Math.ceil(key.size / 512) * 512]
      : [f.size, f.size]
    let at = 0
    const body = new ReadableStream({
      async pull(ctl) {
        if (at === from) at = to
        if (at >= f.size) return ctl.close()
        const end = Math.min(at + (1 << 20), at < from ? from : f.size)
        ctl.enqueue(new Uint8Array(await f.slice(at, end).arrayBuffer()))
        at = end
      },
    })
    return new Response(body, {
      headers: {
        'content-type': 'application/x-tar',
        'content-disposition': `attachment; filename="${m[1]}"`,
        'cache-control': 'private, no-store',
      },
    })
  },

  ({ inst, path, actor }) => {
    if (path !== 'api/export') return
    if (!actor || !allows(actor.scope, 'full'))
      return deny(actor ? 403 : 401, 'Export needs full access')
    return exportAll(inst, actor)
  },

  ({ inst, path }) => {
    if (path !== 'manifest.webmanifest') return
    const base = inst.basePath
    return Response.json(
      {
        name:
          general(inst).workspaceName === 'My workspace'
            ? BRAND.name
            : `${BRAND.name} · ${general(inst).workspaceName}`,
        short_name: BRAND.name,
        id: base,
        start_url: base,
        scope: base,
        display: 'standalone',
        background_color: '#FAF8F4',
        theme_color: '#FAF8F4',
        icons: [
          { src: `${base}icon-192.png`, sizes: '192x192', type: 'image/png', purpose: 'any' },
          { src: `${base}icon-512.png`, sizes: '512x512', type: 'image/png', purpose: 'any' },
          {
            src: `${base}icon-maskable-512.png`,
            sizes: '512x512',
            type: 'image/png',
            purpose: 'maskable',
          },
        ],
      },
      { headers: { 'content-type': 'application/manifest+json' } },
    )
  },
]

/** API tokens are for MCP only: every other route sees a token caller as signed out. */
export const appRoutes: HttpRoute[] = [
  ({ inst, path, req, actor }) => (path === 'mcp' ? mcp.handleMcp(inst, req, actor) : undefined),
  ...routes.map(
    (r): HttpRoute =>
      (ctx) =>
        r({ ...ctx, actor: ctx.actor?.kind === 'session' ? ctx.actor : null }),
  ),
]

/** Every post, reply, metric and media file as one tar. Used by the web app and `wingpost export`. */
export function exportAll(inst: Instance, actor: Actor) {
  inst.audit.add(actor, 'data.export', 'Exported all posts, replies and media')
  const data = {
    exportedAt: inst.now().toISOString(),
    product: BRAND.name,
    version: BRAND.version,
    settings: general(inst),
    posts: posts.list(inst, { limit: 5000 }),
    inbox: inst.db
      .select({
        channelId: inbox.channelId,
        threadKey: inbox.threadKey,
        authorName: inbox.authorName,
        authorHandle: inbox.authorHandle,
        text: inbox.text,
        mine: inbox.mine,
        createdAt: inbox.createdAt,
      })
      .from(inbox)
      .orderBy(asc(inbox.createdAt))
      .all(),
    metrics: inst.db.select().from(metrics).all(),
    media: media.list(inst),
  }
  const entries: TarSource[] = [
    { name: 'export.json', data: new TextEncoder().encode(JSON.stringify(data, null, 2)) },
  ]
  for (const m of data.media) {
    try {
      const file = inst.files.path(m.path.slice(6))
      if (existsSync(file)) entries.push({ name: m.path, file })
    } catch {}
  }
  return new Response(tarStream(entries), {
    headers: {
      'content-type': 'application/x-tar',
      'content-disposition': `attachment; filename="${BRAND.bin}-export.tar"`,
      'cache-control': 'private, no-store',
    },
  })
}
