import { and, desc, eq, inArray, isNull, ne } from 'drizzle-orm'
import { z } from 'zod'

import type { Actor } from '../../core/auth/provider'
import { httpUrl, UserError } from '../../core/errors'
import type { Instance } from '../../core/instance'
import { clean } from '../../core/words'
import { withSource } from '../from-channel'
import { pageLinkOf } from '../page-link'
import { platform } from '../platforms'
import { posts, postTargets } from '../schema'
import { orFile, snip } from './audit'
import { pageLink } from './by-hand'
import * as channels from './channels'
import { from } from './client-brand'
import { count } from './links-count'
import * as media from './media'
import * as postList from './post-list'
import { general, type LinksPage, linksPage } from './settings'

// The page behind the one link a profile on Instagram or TikTok has: links of the person's own, and
// the posts there, each with where it leads to. Anyone can open it.

export const LINKS_PATH = 'links'
/** Before what was pressed: it is counted on the way to where it leads. */
const TO = `${LINKS_PATH}/to/`
const MAX_POSTS = 30

export const linksInput = z.object({
  on: z.boolean(),
  about: z.string().transform(clean).pipe(z.string().max(200)),
  links: z
    .array(
      z.object({
        name: z.string().transform(clean).pipe(z.string().min(1).max(60)),
        url: pageLink,
      }),
    )
    .max(30, 'The page takes at most 30 links.'),
  accounts: z.array(z.string()).max(100).default([]),
})
export function saveLinks(inst: Instance, actor: Actor, page: LinksPage) {
  const was = linksPage(inst)
  const accounts = channels.all(inst).flatMap((c) => (page.accounts.includes(c.id) ? c.id : []))
  inst.settings.set('linksPage', { ...page, accounts })
  const what = was.on === page.on ? 'Changed' : page.on ? 'Turned on' : 'Turned off'
  inst.audit.add(actor, 'settings.links', `${what} the links page`)
  return { ok: true }
}

/** The posts on the page, the newest first: out for everyone, where a link in the text leads nowhere. `id`: only this one. */
function onPage(inst: Instance, id?: string) {
  const there = channels.all(inst).filter((c) => platform(c.platform).bioLink)
  const ids = there.map((c) => c.id)
  const out = inst.db
    .select({ id: postTargets.postId })
    .from(postTargets)
    .where(
      and(
        inArray(postTargets.channelId, ids),
        eq(postTargets.status, 'published'),
        // Not one that waits for the person, or is being taken down.
        ne(postTargets.remoteId, ''),
        isNull(postTargets.takedown),
      ),
    )
  const rows = inst.db
    .select()
    .from(posts)
    .where(
      and(
        id ? eq(posts.id, id) : undefined,
        inArray(posts.id, out),
        eq(posts.story, false),
        isNull(posts.visibility),
      ),
    )
    .orderBy(desc(posts.publishedAt))
    .limit(200)
    .all()
  const shows = new Set<string>()
  return postList
    .load(inst, rows)
    .flatMap((p) => {
      const link = pageLinkOf(p)
      const file = p.media.find((m) =>
        p.channels.some((c) => ids.includes(c) && !m.skip.includes(c)),
      )
      // One that goes out again and again is there once.
      const same = `${link} ${file?.id}`
      if (!link || !httpUrl(link) || shows.has(same)) return []
      shows.add(same)
      return { post: p, link, file }
    })
    .slice(0, MAX_POSTS)
}

const off = () => new Response('Not found', { status: 404 })

/** Short for the address of a link, in the page. */
const short = (url: string) => Bun.hash(url).toString(36)

/** The page, the picture of a post on it, or the way to where one of its links leads. */
export async function linksRoute(
  inst: Instance,
  { path, req, actor }: { path: string; req: Request; actor: Actor | null },
) {
  if (path !== LINKS_PATH && !path.startsWith(`${LINKS_PATH}/`)) return
  const page = linksPage(inst)
  if (!page.on) return off()
  // Your own looks are not counted.
  const seen = (key?: string) => actor || count(inst, req, key)
  if (path.startsWith(TO)) {
    const it = path.slice(TO.length)
    const own = page.links.find((l) => short(l.url) === it)?.url
    const link = own ?? (it && onPage(inst, it)[0]?.link)
    if (link) seen(own ?? it)
    const { sites } = general(inst)
    return new Response(null, {
      status: 302,
      headers: {
        // One taken off the page meanwhile leads back to it.
        'location': link
          ? httpUrl(withSource(link, 'link_in_bio', sites))!.href
          : inst.url(LINKS_PATH),
        'cache-control': 'no-store',
      },
    })
  }
  const id = path.slice(LINKS_PATH.length + 1)
  if (!id) {
    seen()
    return html(inst, page)
  }
  const key = onPage(inst, id)[0]?.file?.path.slice('media/'.length)
  const small = key && (await pictureOf(inst, key))
  if (!small) return off()
  return new Response(small, {
    headers: { 'content-type': 'image/webp', 'cache-control': 'public, max-age=3600' },
  })
}

const pictureOf = (inst: Instance, key: string) =>
  media.byKey(inst, key)?.kind === 'video' ? media.still(inst, key) : media.thumb(inst, key)

/**
 * The accounts to show. Straight to each: Mastodon ticks a page off as the person's own where it
 * links back (rel="me").
 */
function profiles(inst: Instance, accounts: string[]) {
  const list = channels
    .all(inst)
    .flatMap((c) => (accounts.includes(c.id) && channels.profile(c)) || [])
  return list.map(({ on, name, url }) => {
    const two = list.some((x) => x.on === on && x.url !== url)
    return `<a rel="me" href="${Bun.escapeHTML(url)}">${Bun.escapeHTML(two && name ? `${on}: ${name}` : on)}</a>`
  })
}

async function html(inst: Instance, { about, links, accounts }: LinksPage) {
  const { name, logo } = from(inst)
  const title = Bun.escapeHTML(name ?? 'Links')
  // No <base>: the service worker would take this page for the app.
  const at = (path: string) => Bun.escapeHTML(inst.basePath + path)
  const says = Bun.escapeHTML(about)
  const tiles = await Promise.all(
    onPage(inst).map(async ({ post, link, file }) => {
      // A file's name is for yourself.
      const says = file?.alt || snip(post.text.trim() || httpUrl(link)!.host)
      const words = Bun.escapeHTML(says)
      const seen = file?.kind === 'image' || (file && (await media.still(inst, file.path.slice(6))))
      return `<a href="${at(TO)}${post.id}">${
        seen
          ? `<img src="${at(LINKS_PATH)}/${post.id}" alt="${words}" loading="lazy">`
          : `<span>${words}</span>`
      }</a>`
    }),
  )
  const own = profiles(inst, accounts)
  const mark = logo && `<img src="${at(logo.src)}" alt="${logo.wide ? title : ''}">`
  const page = `<!doctype html>
<html><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title}</title>
<meta name="description" content="${says}">
<meta property="og:title" content="${title}">
<meta property="og:description" content="${says}">
<meta property="og:url" content="${Bun.escapeHTML(inst.url(LINKS_PATH))}">
${logo ? `<meta property="og:image" content="${Bun.escapeHTML(inst.url(logo.src))}"><link rel="icon" href="${at(logo.src)}">` : '<link rel="icon" href="data:,">'}
<style>${CSS}</style></head>
<body><main><header>${mark ?? ''}${logo?.wide ? '' : `<h1>${title}</h1>`}${says && `<p>${says}</p>`}</header>
${links.length ? `<nav>${links.map((l) => `<a href="${at(TO)}${short(l.url)}">${Bun.escapeHTML(l.name)}</a>`).join('')}</nav>` : ''}
${own.length ? `<p class="on" role="group" aria-label="Accounts">${own.join('')}</p>` : ''}
${tiles.length ? `<section aria-label="Posts">${tiles.join('')}</section>` : ''}
</main></body></html>`
  return new Response(page, {
    headers: {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'public, max-age=60',
      'content-security-policy':
        "default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'",
      'x-content-type-options': 'nosniff',
    },
  })
}

const CSS = `
:root{color-scheme:light dark;--bg:#faf8f4;--ink:#1c1917;--soft:#6b645c;--line:#dcd5c9;--tile:#f0ebe2}
@media(prefers-color-scheme:dark){:root{--bg:#191715;--ink:#f3efe8;--soft:#a8a096;--line:#3a3530;--tile:#26221f}}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--ink);font:16px/1.5 system-ui,sans-serif}
main{max-width:600px;margin:0 auto;padding:40px 16px 56px}
header{text-align:center;margin-bottom:28px;overflow-wrap:anywhere}
header img{max-width:240px;max-height:88px}
h1{font:400 32px/1.2 Georgia,serif;margin:12px 0 0}
p{color:var(--soft);margin:8px auto 0;max-width:44ch}
a{color:inherit;text-decoration:none}
a:focus-visible{outline:2px solid var(--ink);outline-offset:2px}
nav a{display:block;padding:14px 16px;margin-bottom:10px;border:1px solid var(--line);border-radius:2px;text-align:center;font-weight:500;overflow-wrap:anywhere}
nav a:hover{border-color:var(--ink)}
.on{display:flex;flex-wrap:wrap;justify-content:center;gap:4px 18px;max-width:none;margin-top:18px}
.on a{padding:6px 0}
.on a:hover{text-decoration:underline}
section{display:grid;grid-template-columns:repeat(3,1fr);gap:4px;margin-top:28px}
section a{aspect-ratio:4/5;background:var(--tile);overflow:hidden}
section img{width:100%;height:100%;object-fit:cover;display:block}
section span{display:block;padding:10px;font-size:13px;overflow-wrap:anywhere}`

/** Where a post that is out leads to on the page, changed afterwards: only the page tells it. */
export function setBioLink(inst: Instance, actor: Actor, id: string, url: string | null) {
  const post = postList.must(inst, id)
  if (post.status !== 'published') throw new UserError('This post is not out yet.', 'CONFLICT')
  inst.db.update(posts).set({ bioLink: url }).where(eq(posts.id, id)).run()
  inst.audit.add(
    actor,
    'post.bio-link',
    `Changed where “${snip(orFile(inst, id, post.text))}” leads to on the links page`,
    id,
  )
  return { ok: true }
}

/** For the settings: the page, and its address. */
export const linksState = (inst: Instance) => ({ ...linksPage(inst), url: inst.url(LINKS_PATH) })
