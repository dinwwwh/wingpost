import { and, between, eq, inArray, sql, sum } from 'drizzle-orm'

import type { Actor } from '../../core/auth/provider'
import { httpUrl } from '../../core/errors'
import type { Instance } from '../../core/instance'
import { countedLinks, linkVisits, posts } from '../schema'
import { orFile, snip } from './audit'
import { count } from './links-count'
import { COUNTED_PATH } from './settings'

// Links to the person's own websites in their posts, when they want the clicks counted: each leads
// to `go/<code>` here, which counts the click and sends the browser on to the page.

const TOP = 10
/** Where a click is kept in `link_visits`. */
const clicked = sql`${COUNTED_PATH} || ${countedLinks.code}`

/** The code for a link of a post on a channel: always the same, so a second try says the same words. */
export function codeOf(inst: Instance, postId: string, channelId: string, url: string) {
  const code = Bun.hash(`${postId} ${channelId} ${url}`).toString(36).padStart(8, '0').slice(-8)
  inst.db.insert(countedLinks).values({ code, url, postId, channelId }).onConflictDoNothing().run()
  return code
}

const linkOf = (inst: Instance, code: string) =>
  inst.db.select().from(countedLinks).where(eq(countedLinks.code, code)).get()

/** The page behind a counted link; any other address as it is. */
export function leadsTo(inst: Instance, url: string) {
  const here = inst.url(COUNTED_PATH)
  return (url.startsWith(here) && linkOf(inst, url.slice(here.length))?.url) || url
}

/** On from a counted link to its page. */
export function countedRoute(
  inst: Instance,
  { path, req, actor }: { path: string; req: Request; actor: Actor | null },
) {
  if (!path.startsWith(COUNTED_PATH)) return
  const link = linkOf(inst, path.slice(COUNTED_PATH.length))
  if (!link) return new Response('This link leads nowhere.', { status: 404 })
  // Your own clicks are not counted.
  if (!actor) count(inst, req, path)
  return new Response(null, {
    status: 302,
    // A header takes no “bánh-mì” as it was typed.
    headers: { 'location': httpUrl(link.url)!.href, 'cache-control': 'no-store' },
  })
}

const n = sum(linkVisits.count).mapWith(Number)

/** The clicks on the links of one post, by channel. */
export const clicksOf = (inst: Instance, postId: string) =>
  new Map(
    inst.db
      .select({ id: countedLinks.channelId, n })
      .from(countedLinks)
      .innerJoin(linkVisits, eq(linkVisits.key, clicked))
      .where(eq(countedLinks.postId, postId))
      .groupBy(countedLinks.channelId)
      .all()
      .map((r) => [r.id, r.n]),
  )

/** The clicks from `first` to `last` (dates), by channel, and the posts that got most of them. */
export function clicks(inst: Instance, first: string, last: string, channels?: string[]) {
  const rows = inst.db
    .select({ postId: countedLinks.postId, channelId: countedLinks.channelId, text: posts.text, n })
    .from(linkVisits)
    .innerJoin(countedLinks, eq(linkVisits.key, clicked))
    .leftJoin(posts, eq(posts.id, countedLinks.postId))
    .where(
      and(
        between(linkVisits.day, first, last),
        channels && inArray(countedLinks.channelId, channels),
      ),
    )
    .groupBy(countedLinks.postId, countedLinks.channelId)
    .all()
  if (!rows.length) return null
  const total = (of: typeof rows) => of.reduce((a, r) => a + r.n, 0)
  const most = (by: (r: (typeof rows)[number]) => string) =>
    [...Map.groupBy(rows, by)]
      .map(([id, of]) => ({ id, clicks: total(of), text: of[0].text }))
      .toSorted((a, b) => b.clicks - a.clicks)
  return {
    clicks: total(rows),
    channels: most((r) => r.channelId).map(({ id, clicks }) => ({ id, clicks })),
    top: most((r) => r.postId)
      .slice(0, TOP)
      .map(({ id, clicks, text }) => ({
        /** Null: deleted since. */
        post: text === null ? null : id,
        name: text === null ? 'A deleted post' : snip(orFile(inst, id, text)),
        clicks,
      })),
  }
}
