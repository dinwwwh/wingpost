// How long people wait for your answer to what they wrote, and who writes most, for Analytics.
import {
  and,
  asc,
  count,
  desc,
  eq,
  gte,
  inArray,
  isNull,
  lt,
  max,
  notInArray,
  or,
  sql,
} from 'drizzle-orm'

import type { Instance } from '../../core/instance'
import { channels, inbox } from '../schema'

/** Fewer do not show how it usually goes. */
const ENOUGH = 3

/**
 * The usual wait in minutes (half were shorter), from the first message of theirs that you had not
 * answered to your next one: of what they wrote from `from` to `to`, and from `before` to `from`.
 */
export function usualWait(
  inst: Instance,
  { before, from, to }: { before: Date; from: Date; to: Date },
  only?: string[],
) {
  const rows = inst.db
    .select({
      thread: inbox.threadKey,
      at: sql<number>`${inbox.createdAt}`,
      mine: inbox.mine,
    })
    .from(inbox)
    .where(
      and(
        gte(inbox.createdAt, before),
        // Not those sent by themselves to who says a post's word: nobody waited for you.
        or(eq(inbox.mine, false), eq(inbox.saidWord, false)),
        // Nor posts of others that only have a word you watch for.
        isNull(inbox.foundBy),
        inArray(inbox.channelId, only ?? inst.db.select({ id: channels.id }).from(channels)),
      ),
    )
    .orderBy(asc(inbox.createdAt))
    .all()
  const open = new Map<string, number>()
  const waits: { since: number; ms: number }[] = []
  for (const { thread, at, mine } of rows) {
    const since = open.get(thread)
    if (!mine) open.set(thread, since ?? at)
    else if (since !== undefined) {
      waits.push({ since, ms: at - since })
      open.delete(thread)
    }
  }
  const usual = (start: Date, end: Date) => {
    const ms = waits.flatMap((w) => (w.since >= +start && w.since < +end ? [w.ms] : []))
    if (ms.length < ENOUGH) return null
    return Math.max(1, Math.round(ms.toSorted((a, b) => a - b)[ms.length >> 1] / 60_000))
  }
  const now = usual(from, to)
  return now === null ? null : { minutes: now, before: usual(before, from) }
}

/** What someone is called where the platform does not say who they are. */
const UNKNOWN = ['Someone', 'Facebook user', 'A private profile']

/** The people who wrote to you most from `from` to `to`, each on one channel. */
export function regulars(inst: Instance, { from, to }: { from: Date; to: Date }, only?: string[]) {
  const who = sql<string>`coalesce(${inbox.authorHandle}, ${inbox.authorName})`
  return inst.db
    .select({
      channelId: inbox.channelId,
      // With these, and `max`, SQLite takes the other columns from their newest message.
      last: max(inbox.createdAt),
      name: inbox.authorName,
      handle: inbox.authorHandle,
      key: inbox.threadKey,
      messages: count(),
    })
    .from(inbox)
    .where(
      and(
        eq(inbox.mine, false),
        eq(inbox.hidden, false),
        isNull(inbox.foundBy),
        gte(inbox.createdAt, from),
        lt(inbox.createdAt, to),
        notInArray(who, UNKNOWN),
        inArray(inbox.channelId, only ?? inst.db.select({ id: channels.id }).from(channels)),
      ),
    )
    .groupBy(inbox.channelId, who)
    .having(sql`${count()} >= ${ENOUGH}`)
    .orderBy(desc(count()), asc(inbox.authorName))
    .limit(6)
    .all()
}
