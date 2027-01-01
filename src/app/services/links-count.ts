import { and, between, desc, eq, ne, notLike, type SQL, sql, sum } from 'drizzle-orm'

import type { Instance } from '../../core/instance'
import { linkVisits, posts } from '../schema'
import { zoned } from '../time'
import { orFile, snip } from './audit'
import { COUNTED_PATH, linksPage, tz } from './settings'

/** The page itself, beside what is pressed on it: an own link by its address, a post by its id. */
const OPENED = ''
const TOP = 10

/**
 * A browser with someone in front of it, as far as it says: each calls itself Mozilla. What reads a
 * page for a link card does not (every Mastodon server), or says "compatible". (Cubot makes phones.)
 */
const isPerson = ({ headers }: Request) =>
  /^(mozilla|opera)\/(?!.*(?<!cu)bot\b)(?!.*(compatible|crawl|spider|preview|externalhit|monitor|uptime))/i.test(
    headers.get('user-agent') ?? '',
  ) && !/prefetch|preview/i.test(headers.get('sec-purpose') ?? headers.get('purpose') ?? '')

/** Counts that someone opened the links page, or pressed `key` on it. Nothing is kept of who. */
export function count(inst: Instance, req: Request, key = OPENED) {
  if (req.method !== 'GET' || !isPerson(req)) return
  inst.db
    .insert(linkVisits)
    .values({ key, day: zoned(inst.now(), tz(inst)).date, count: 1 })
    .onConflictDoUpdate({
      target: [linkVisits.key, linkVisits.day],
      set: { count: sql`${linkVisits.count} + 1` },
    })
    .run()
}

/** How often the page was opened from `first` to `last` (dates), and what was pressed there most. */
export function visits(inst: Instance, first: string, last: string) {
  const { on, links } = linksPage(inst)
  const during = between(linkVisits.day, first, last)
  const n = sum(linkVisits.count).mapWith(Number)
  const total = (which?: SQL) =>
    inst.db.select({ n }).from(linkVisits).where(and(during, which)).get()?.n ?? 0
  const opened = total(eq(linkVisits.key, OPENED))
  // Not those in posts (counted-links.ts).
  const onPage = and(ne(linkVisits.key, OPENED), notLike(linkVisits.key, `${COUNTED_PATH}%`))
  const pressed = total(onPage)
  if (!on && !opened && !pressed) return null
  const top = inst.db
    .select({ key: linkVisits.key, text: posts.text, n })
    .from(linkVisits)
    .leftJoin(posts, eq(posts.id, linkVisits.key))
    .where(and(during, onPage))
    .groupBy(linkVisits.key)
    .orderBy(desc(n), linkVisits.key)
    .limit(TOP)
    .all()
  return {
    opened,
    pressed,
    top: top.map(({ key, text, n }) => ({
      /** The post, when it is not a link of the person's own. */
      post: text === null ? null : key,
      name:
        text !== null
          ? snip(orFile(inst, key, text))
          : (links.find((l) => l.url === key)?.name ??
            (/^https?:/i.test(key) ? key.replace(/^https?:\/\//i, '') : 'A deleted post')),
      pressed: n,
    })),
  }
}
