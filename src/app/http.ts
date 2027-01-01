import { existsSync } from 'node:fs'

import { asc, sql } from 'drizzle-orm'

import { BRAND } from '../brand'
import type { Actor } from '../core/auth/provider'
import { backupTar } from '../core/backup'
import { errMsg, serverError, UserError } from '../core/errors'
import type { Instance } from '../core/instance'
import { allows } from '../core/scopes'
import type { HttpRoute } from '../core/server'
import { type TarSource, tarStream } from '../core/tar'
import { PLATFORMS, said } from './platforms'
import { cut, MAX_UPLOAD } from './platforms/count'
import { inbox, metrics } from './schema'
import * as askForFiles from './services/ask-for-files'
import { calendar } from './services/calendar-link'
import * as channels from './services/channels'
import { LOGO_PATH, logoFile } from './services/client-brand'
import { countedRoute } from './services/counted-links'
import { picture as replyPicture } from './services/inbox'
import { openLink } from './services/links'
import { linksRoute } from './services/links-page'
import * as mcp from './services/mcp'
import { signInAt, signInRoute } from './services/mcp-sign-in'
import * as media from './services/media'
import { listen } from './services/music'
import * as postList from './services/post-list'
import * as profile from './services/profile'
import { general } from './services/settings'
import { asTable } from './services/share-report'
import * as signInLink from './services/sign-in-link'
import { asVtt } from './subtitles'

/** The largest still of a video: one 640 px wide is about 100 KB. */
const MAX_STILL = 2 * 1024 ** 2

const deny = (status: number, msg: string) => Response.json({ error: msg }, { status })

function notUploaded(inst: Instance, req: Request, e: unknown) {
  if (e instanceof UserError) return deny(400, e.message)
  // Cancelled, or the connection broke: nobody is there to be told, and nothing is wrong here.
  if (!req.signal.aborted) inst.log.error('upload failed', e)
  return deny(500, serverError(e))
}

/** App routes outside oRPC: OAuth callbacks, media files, downloads and the PWA manifest. */
const routes: HttpRoute[] = [
  async ({ inst, path, req, actor }) => {
    const m = path.match(/^oauth\/([a-z0-9-]+)\/callback$/)
    if (!m) return
    const pid = m[1]
    if (!PLATFORMS.some((p) => p.id === pid)) return deny(404, 'Unknown platform')
    const params = new URL(req.url).searchParams
    // Come back under another name of this server (X takes 127.0.0.1, not localhost): the browser is
    // signed in at the public URL.
    if (!actor && !params.has('passed')) {
      params.set('passed', '1')
      return Response.redirect(inst.url(`${path}?${params}`), 302)
    }
    const { id: ch, link } = channels.oauthFor(inst, params)
    const back = (q: string) =>
      Response.redirect(
        inst.url(`settings/channels?${ch ? `ch=${encodeURIComponent(ch)}&` : ''}${q}`),
        302,
      )
    // Someone sent a link to connect their account: they go back to its page.
    if (link)
      return signInLink.finish(inst, link, pid, params).then(
        () => Response.redirect(inst.url(`c/${link}?connected=1`), 302),
        (e) => {
          const msg = said(e, (m, x) => inst.log.warn(`oauth ${pid}: ${m}`, x))
          return Response.redirect(
            inst.url(`c/${link}?error=${encodeURIComponent(cut(msg, 300))}`),
            302,
          )
        },
      )
    if (!actor || !allows(actor.scope, 'full'))
      return back(
        `error=${encodeURIComponent('Open this link in a browser that is signed in with full access.')}`,
      )
    try {
      await channels.finishOAuth(inst, actor, pid, params)
      return back('connected=1')
    } catch (e) {
      const msg = said(e, (m, x) => inst.log.warn(`oauth ${pid}: ${m}`, x))
      inst.log.warn(`oauth ${pid}`, msg)
      // Whole characters: half an emoji cannot go in a link.
      return back(`error=${encodeURIComponent(cut(msg, 300))}`)
    }
  },

  async ({ inst, path, req, actor }) => {
    if (path !== 'api/media' || req.method !== 'POST') return
    const q = new URL(req.url).searchParams
    // The link of a page to add files stands in for a sign-in (see upload_media).
    const key = q.get('pass')
    const pass = askForFiles.passOf(inst, key, q.get('by') ?? '')
    const no = pass ? pass.stopped() : key !== null && askForFiles.over(key)
    if (no) return deny(400, no)
    const who = pass?.actor ?? actor
    if (!who || !allows(who.scope, 'draft'))
      return deny(who ? 403 : 401, 'Uploading needs draft access')
    // One file per request, as the body: it streams to disk (a form would be held in memory).
    const name = q.get('name')
    if (!name) return deny(400, 'Send the file as the body and its name as ?name=')
    // A large file comes in pieces (`from` says where each starts), then once more without one.
    const whole = q.get('whole')
    const from = q.get('from')
    if (whole && !media.PIECES_ID.test(whole)) return deny(400, 'Bad ?whole=')
    if (from && !/^\d{1,10}$/.test(from)) return deny(400, 'Bad ?from=')
    try {
      // Behind a link that others have, no file is small enough to fill the disk.
      if (pass) media.roomFor(inst, Number(req.headers.get('content-length') ?? MAX_UPLOAD), true)
      if (whole && from) {
        if (!Number(from)) media.roomFor(inst, Number(q.get('size') ?? 0))
        await media.addPiece(inst, whole, Number(from), req)
        return Response.json({ ok: true })
      }
      const start = Number(q.get('start')) || 0
      const about = [name, q.get('alt') ?? '', pass?.stopped, q.get('of'), start] as const
      const made = whole
        ? await media.finish(inst, who, whole, ...about)
        : await media.upload(inst, who, new Response(req.body ?? ''), ...about)
      pass?.add(made.id)
      return Response.json(made)
    } catch (e) {
      return notUploaded(inst, req, e)
    }
  },

  // A file an assistant was given a link for: the link is all it needs (see upload_media).
  async ({ inst, path, req }) => {
    const key = path.match(/^api\/upload\/([\w-]+)$/)?.[1]
    if (!key || !['POST', 'PUT'].includes(req.method)) return
    try {
      media.roomFor(inst, Number(req.headers.get('content-length') ?? 0))
      return Response.json(await media.sentTo(inst, key, new Response(req.body ?? '')))
    } catch (e) {
      return notUploaded(inst, req, e)
    }
  },

  // A file behind a link that the library does not take, for the browser to convert (see `addLink`).
  async ({ inst, path, req, actor }) => {
    if (path !== 'api/link' || req.method !== 'GET') return
    if (!actor || !allows(actor.scope, 'draft'))
      return deny(actor ? 403 : 401, 'Adding files needs draft access')
    try {
      const { body } = await openLink(inst, new URL(req.url).searchParams.get('url') ?? '')
      // Never shown as a page of this address: it can be anyone's.
      return new Response(body, {
        headers: {
          'content-type': 'application/octet-stream',
          'content-disposition': 'attachment',
          'x-content-type-options': 'nosniff',
          'cache-control': 'no-store',
        },
      })
    } catch (e) {
      return deny(400, errMsg(e))
    }
  },

  // The cover of a video: a still the browser took of it, or a photo.
  async ({ inst, path, req, actor }) => {
    const id = path.match(/^api\/media\/([^/]+)\/still$/)?.[1]
    if (!id || req.method !== 'POST') return
    const q = new URL(req.url).searchParams
    // The link is for the files added with it, not for others.
    const pass = askForFiles.passOf(inst, q.get('pass'))
    const who = pass?.has(id) ? pass.actor : actor
    if (!who || !allows(who.scope, 'draft'))
      return deny(who ? 403 : 401, 'Uploading needs draft access')
    // One that does not say its size is not read either.
    if (!(Number(req.headers.get('content-length') ?? NaN) <= MAX_STILL))
      return deny(413, 'This picture is too large.')
    try {
      // Without a moment it is a photo of the person's own.
      const at = q.get('at')
      await media.setStill(inst, who, id, await req.blob(), at === null ? null : Number(at))
      return Response.json({ ok: true })
    } catch (e) {
      return deny(
        400,
        said(e, (m, x) => inst.log.warn(`still: ${m}`, x)),
      )
    }
  },

  ({ inst, path }) => {
    if (path !== LOGO_PATH) return
    const png = logoFile(inst)
    if (!png.length) return deny(404, 'Not found')
    return new Response(png, {
      headers: { 'content-type': 'image/png', 'cache-control': 'public, max-age=86400' },
    })
  },

  ({ inst, ...asked }) => linksRoute(inst, asked),
  ({ inst, ...asked }) => countedRoute(inst, asked),

  async ({ inst, path, req, actor }) => {
    if (!path.startsWith('media/')) return
    const asked = path.slice('media/'.length)
    // A link for a JPEG copy ends so.
    const key = media.byKey(inst, asked) ? asked : asked.replace(/\.jpg$/, '')
    const q = new URL(req.url).searchParams
    // A signed link lets a platform download a file it is about to post (Threads).
    if (!actor && !media.linkValid(inst, key, q)) return deny(401, 'Sign in first')
    try {
      const row = media.byKey(inst, key)
      const f = inst.files.file(key)
      if (!row || !f.size) return deny(404, 'Not found')
      // A video without a still is no fault: an empty answer, and the page shows an icon.
      if (row.kind === 'video' && q.has('thumb') && !(await media.still(inst, key)))
        return new Response(null, { status: 204, headers: { 'cache-control': 'no-store' } })
      if (q.has('subtitles') && row.subtitles)
        return new Response(asVtt(row.subtitles), {
          headers: { 'content-type': 'text/vtt; charset=utf-8', 'cache-control': 'no-store' },
        })
      // A small copy for tiles and previews, or a JPEG one for Instagram.
      const copy =
        q.has('thumb') && (row.kind === 'video' || media.shrinks(row.mime))
          ? { file: await media.thumb(inst, key), type: 'image/webp' }
          : q.has('jpeg')
            ? await media.downloadOf(inst, row, Number(q.get('jpeg')) || 1440)
            : null
      // A link for the JPEG copy never gets the original, even when the copy cannot be made.
      if (!actor && copy && !copy.file) return deny(404, 'Not found')
      // Served as its checked type, in a sandbox with no scripts, so an uploaded file can never run
      // as a page here; a photo or video opened in a tab of its own still shows.
      // A file is never rewritten under its name, so browsers keep it.
      return new Response(copy?.file ?? f, {
        headers: {
          'content-type': copy?.file ? copy.type : row.mime,
          'cache-control': 'private, max-age=31536000, immutable',
          'x-content-type-options': 'nosniff',
          'content-security-policy':
            "sandbox allow-same-origin; default-src 'none'; media-src 'self'; img-src 'self'; style-src 'unsafe-inline'",
        },
      })
    } catch {
      return deny(404, 'Not found')
    }
  },

  ({ inst, path, actor }) => {
    const id = path.match(/^picture\/([^/]+)$/)?.[1]
    if (!id) return
    if (!actor) return deny(401, 'Sign in first')
    const webp = channels.picture(inst, id)
    if (!webp) return deny(404, 'Not found')
    // Its link changes with the picture, so browsers keep it.
    return new Response(webp, {
      headers: {
        'content-type': 'image/webp',
        'cache-control': 'private, max-age=31536000, immutable',
        'x-content-type-options': 'nosniff',
      },
    })
  },

  // Pictures from a platform: of an Instagram profile, or in a reply.
  async ({ inst, path, actor }) => {
    const [, of, from, n] = path.match(/^(profile|reply)\/([\w-]+)\/(\w+)$/) ?? []
    if (!of) return
    if (!actor) return deny(401, 'Sign in first')
    const webp =
      of === 'reply'
        ? await replyPicture(inst, from, Number(n))
        : await profile.picture(inst, from, n)
    if (!webp) return deny(404, 'Not found')
    return new Response(webp, {
      headers: {
        'content-type': 'image/webp',
        'cache-control': 'private, max-age=2592000',
        'x-content-type-options': 'nosniff',
      },
    })
  },

  async ({ inst, path, req, actor }) => {
    if (path !== 'api/song') return
    if (!actor || !allows(actor.scope, 'draft'))
      return deny(actor ? 403 : 401, 'Listening needs draft access')
    const q = new URL(req.url).searchParams
    try {
      const song = await listen(inst, q.get('channel') ?? '', q.get('id') ?? '')
      const headers = {
        'content-type': /^audio\/[\w.+-]+$/.exec(song.type)?.[0] ?? 'audio/mp4',
        'accept-ranges': 'bytes',
        'cache-control': 'private, max-age=3600',
        'x-content-type-options': 'nosniff',
      }
      // Safari plays only what it can ask for in pieces.
      const [, from, to] = /^bytes=(\d+)-(\d*)$/.exec(req.headers.get('range') ?? '') ?? []
      if (!from || +from >= song.size) return new Response(song, { headers })
      const end = Math.min(to ? +to : Infinity, song.size - 1)
      return new Response(song.slice(+from, end + 1), {
        status: 206,
        headers: { ...headers, 'content-range': `bytes ${from}-${end}/${song.size}` },
      })
    } catch (e) {
      return deny(
        400,
        said(e, (m, x) => inst.log.warn(`song: ${m}`, x)),
      )
    }
  },

  ({ inst, path, actor }) => {
    if (path !== 'api/backup') return
    if (!actor || !allows(actor.scope, 'full'))
      return deny(actor ? 403 : 401, 'Downloading a backup needs full access')
    // Holds saved keys and tokens (never shown in the app, but in the file): Full access only.
    const name = `${BRAND.bin}-${inst.now().toISOString().slice(0, 10)}.tar`
    let body
    try {
      body = backupTar(inst)
    } catch (e) {
      if (e instanceof UserError) return deny(409, e.message)
      throw e
    }
    inst.audit.add(actor, 'backup.download', 'Downloaded a backup')
    return new Response(body, {
      headers: {
        'content-type': 'application/x-tar',
        'content-disposition': `attachment; filename="${name}"`,
        'cache-control': 'private, no-store',
      },
    })
  },

  ({ inst, path, actor }) => {
    if (path !== 'api/export') return
    if (!actor || !allows(actor.scope, 'full'))
      return deny(actor ? 403 : 401, 'Export needs full access')
    exported(inst, actor)
    return exportAll(inst)
  },

  // Calendar apps cannot sign in: the link itself is the key.
  ({ inst, path }) => {
    const key = path.match(/^calendar\/([\w.-]+)\.ics$/)?.[1]
    if (!key) return
    const text = calendar(inst, key)
    if (!text) return deny(404, 'This link does not work any more.')
    return new Response(text, {
      headers: {
        'content-type': 'text/calendar; charset=utf-8',
        'cache-control': 'private, no-store',
      },
    })
  },

  // Nor can a spreadsheet, such as Google's with =IMPORTDATA("...").
  async ({ inst, path, req }) => {
    const key = path.match(/^p\/(report-[\w.-]+)\.csv$/)?.[1]
    if (!key) return
    try {
      const asked = Object.fromEntries(new URL(req.url).searchParams)
      return new Response(await asTable(inst, key, asked), {
        headers: {
          'content-type': 'text/csv; charset=utf-8',
          'cache-control': 'private, no-store',
        },
      })
    } catch (e) {
      return deny(
        e instanceof UserError && e.code === 'NOT_FOUND' ? 404 : 400,
        said(e, (m, x) => inst.log.warn(`table: ${m}`, x)),
      )
    }
  },

  ({ inst, path }) => {
    if (path !== 'manifest.webmanifest') return
    const base = inst.basePath
    const { workspaceName } = general(inst)
    return Response.json(
      {
        name: workspaceName === 'My workspace' ? BRAND.name : `${BRAND.name} · ${workspaceName}`,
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
  ({ inst, path, req, actor, chatPage }) =>
    path === 'mcp' ? mcp.handleMcp(inst, req, actor, signInAt(inst), chatPage) : undefined,
  signInRoute,
  ...routes.map(
    (r): HttpRoute =>
      (ctx) =>
        r({ ...ctx, actor: ctx.actor?.kind === 'session' ? ctx.actor : null }),
  ),
]

/** Rows per page of the export: the app answers other requests between pages. */
const PAGE = 250

/** Leaves out what a post does not use: most of its options are not set. */
const onlySet = (_: string, v: unknown) =>
  v === null || v === false || (Array.isArray(v) && !v.length) ? undefined : v

/** Logs an export: from the web app as it starts, from the command line once it is saved. */
export const exported = (inst: Instance, actor: Actor) =>
  inst.audit.add(actor, 'data.export', 'Exported posts, replies, analytics and media')

/** Every post, reply, analytics number and media file as one tar. Used by the web app and `wingpost export`. */
export async function exportAll(inst: Instance) {
  const files = media.list(inst)
  const head = {
    exportedAt: inst.now().toISOString(),
    product: BRAND.name,
    version: BRAND.version,
    settings: general(inst),
    // Who each channel id in posts, replies and analytics is (no keys or sign-ins).
    channels: channels.summaries(inst).map((c) => ({
      id: c.id,
      platform: c.platform,
      name: c.name,
      account: c.account,
    })),
  }
  // Written a page at a time, one line per item, never as one big string: a large workspace
  // would hold up every other request and take most of the server's memory.
  const enc = new TextEncoder()
  const parts = [enc.encode(JSON.stringify(head, null, 2).slice(0, -2))]
  // Each page starts after the last row of the one before, by a key that edits do not change: a
  // post edited or a reply added meanwhile neither goes missing nor comes twice.
  const list = async <T>(key: string, page: (last?: T) => T[], keep?: typeof onlySet) => {
    parts.push(enc.encode(`,\n  ${JSON.stringify(key)}: [`))
    for (let last: T | undefined, first = true; ; first = false) {
      const rows = page(last)
      const lines = rows.map((r) => `\n    ${JSON.stringify(r, keep)}`).join(',')
      if (lines) parts.push(enc.encode((first ? '' : ',') + lines))
      if (rows.length < PAGE) break
      last = rows.at(-1)
      await Bun.sleep(0)
    }
    parts.push(enc.encode('\n  ]'))
  }
  await list(
    'posts',
    (last?: { id: string }) => postList.list(inst, { limit: PAGE, after: last?.id ?? '' }),
    onlySet,
  )
  await list('inbox', (last?: { id: string; threadKey: string; createdAt: Date }) =>
    inst.db
      .select({
        id: inbox.id,
        channelId: inbox.channelId,
        postId: inbox.postId,
        postText: inbox.postText,
        threadKey: inbox.threadKey,
        authorName: inbox.authorName,
        authorHandle: inbox.authorHandle,
        text: inbox.text,
        mine: inbox.mine,
        createdAt: inbox.createdAt,
      })
      .from(inbox)
      .where(
        last &&
          sql`(${inbox.threadKey}, ${inbox.createdAt}, ${inbox.id}) > (${last.threadKey}, ${+last.createdAt}, ${last.id})`,
      )
      // A conversation at a time (its index keeps each page quick), oldest first.
      .orderBy(asc(inbox.threadKey), asc(inbox.createdAt), asc(inbox.id))
      .limit(PAGE)
      .all(),
  )
  await list('metrics', (last?: typeof metrics.$inferSelect) =>
    inst.db
      .select()
      .from(metrics)
      .where(
        last &&
          sql`(${metrics.postId}, ${metrics.channelId}) > (${last.postId}, ${last.channelId})`,
      )
      .orderBy(asc(metrics.postId), asc(metrics.channelId))
      .limit(PAGE)
      .all(),
  )
  await list('media', (last?: (typeof files)[number]) =>
    files.slice(last ? files.indexOf(last) + 1 : 0).slice(0, PAGE),
  )
  parts.push(enc.encode('\n}\n'))
  const entries: TarSource[] = [{ name: 'export.json', data: parts }]
  for (const m of files) {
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
