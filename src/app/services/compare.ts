// Accounts like yours: how many follow them, how often they post and what works for them.
import { and, asc, eq, gte } from 'drizzle-orm'

import type { Actor } from '../../core/auth/provider'
import { errMsg, UserError } from '../../core/errors'
import type { Instance } from '../../core/instance'
import { oneLine } from '../../core/words'
import { ApiError } from '../platforms'
import { cut } from '../platforms/count'
import type { AnAccount } from '../platforms/types'
import { followers } from '../schema'
import { addDays, zoned } from '../time'
import { resting } from './background'
import * as channels from './channels'
import { tz } from './settings'

const DAY = 86400_000
/** Each is asked for once a day. */
const MAX = 10

/** An account as last seen. */
type Seen = Omit<AnAccount, 'posts' | 'back'> & {
  /** Posts a week, in the last four. */
  aWeek: number
  /** Engagements of a post in the middle of them; null without posts. */
  usual: number | null
  /** The same for how often it was seen, where the platform shows that. */
  usualViews?: number
  /** The one that did best. */
  best: { url: string; text: string; engagements: number } | null
}
/** `day`: when all of them were last asked for. */
type Kept = { day?: string; mine?: Seen; others: Seen[] }

const keptOf = (inst: Instance, id: string) =>
  inst.settings.get<Kept>(`compared:${id}`, { others: [] })

/** Of its newest posts, those of the last four weeks. */
function summed({ posts, back, ...a }: AnAccount, now: number): Seen {
  const lately = posts.filter((p) => +p.at > now - 28 * DAY)
  // Someone who posts all day: not all of the four weeks were read.
  const days = back ? Math.min(28, Math.max(1, (now - +back) / DAY)) : 28
  const by = lately.toSorted((x, y) => y.engagements - x.engagements)
  const views = lately.flatMap((p) => p.views ?? []).toSorted((x, y) => y - x)
  return {
    ...a,
    aWeek: Math.round((lately.length / days) * 70) / 10,
    usual: by[by.length >> 1]?.engagements ?? null,
    usualViews: views[views.length >> 1],
    best: by[0]
      ? { url: by[0].url, text: cut(oneLine(by[0].text), 140), engagements: by[0].engagements }
      : null,
  }
}

/** Asks for one account, and keeps how many follow it today. */
async function look(inst: Instance, id: string, handle: string) {
  const p = channels.platformOf(inst, id)
  const ctx = channels.ctxFor(inst, id)
  const it = summed(await p.compare!(ctx, handle), +inst.now())
  if (Number.isInteger(it.followers) && channels.find(inst, id)) {
    const day = zoned(inst.now(), tz(inst)).date
    const count = it.followers!
    inst.db
      .insert(followers)
      .values({ channelId: id, accountId: it.id, day, count })
      .onConflictDoNothing()
      .run()
  }
  return it
}
/** Your own account, by the name it has there. */
const ownName = (r: ReturnType<typeof channels.row>) =>
  r.accountHandle?.replace(/^@/, '') ?? r.accountId!

/** The name in what was typed: "@ana", or the address of the account. */
function nameIn(typed: string, home: boolean) {
  const url = URL.parse(typed)
  if (!url?.protocol.startsWith('http')) return typed.replace(/^@/, '')
  // ".../@ana/videos", ".../profile/ana.example", ".../ana/reels"
  const found =
    /\/@([^/]+)/.exec(url.pathname) ??
    /\/(?:profile|channel|c|video-channels|user)\/([^/]+)/.exec(url.pathname) ??
    /^\/([^/]+)/.exec(url.pathname)
  const name = new URLSearchParams(`name=${found?.[1] ?? ''}`).get('name')!
  return home && !name.includes('@') ? `${name}@${url.host}` : name
}

/** Puts an account beside one of yours from now on. */
export async function add(inst: Instance, actor: Actor, id: string, typed: string) {
  const r = channels.row(inst, id)
  const p = channels.platformOf(inst, id)
  if (!p.compare) throw new UserError(`${p.name} does not show apps the accounts of others.`)
  const why = channels.cannot(inst, id, 'analytics')
  if (why) throw new UserError(why)
  if (keptOf(inst, id).others.length >= MAX)
    throw new UserError(`You compare ${MAX} accounts here. Take one off first.`)
  // Those with servers of their own have names with the server in it.
  const name = nameIn(typed.trim(), ['mastodon', 'misskey', 'pixelfed', 'peertube'].includes(p.id))
  const missing = (e: unknown) => {
    if (!(e instanceof ApiError) || e.status !== 404) throw e
    const more =
      p.look === 'instagram'
        ? 'It must be a Business or Creator account.'
        : p.id === 'mastodon' || p.id === 'pixelfed'
          ? 'If it is on another server, open its profile on yours once, then try again.'
          : 'Check the name.'
    throw new UserError(
      `There is no account “${name}” on ${p.name}. ${more}`,
      undefined,
      undefined,
      e,
    )
  }
  const ctx = channels.ctxFor(inst, id)
  const it = await channels.told(ctx, look(inst, id, name).catch(missing))
  if (it.id === r.accountId) throw new UserError('This is your own account. Enter another one.')
  const { mine } = keptOf(inst, id)
  const own =
    mine?.id === r.accountId ? mine : await look(inst, id, ownName(r)).catch(() => undefined)
  const now = keptOf(inst, id)
  if (now.others.some((x) => x.id === it.id))
    throw new UserError(`You compare with @${it.handle} already.`)
  if (!channels.find(inst, id)) throw new UserError('This channel was removed.', 'NOT_FOUND')
  const day = now.day ?? zoned(inst.now(), tz(inst)).date
  inst.settings.set(`compared:${id}`, { day, mine: own, others: [...now.others, it] })
  inst.audit.add(
    actor,
    'compare.add',
    `Compares ${channels.nameOf(inst, id)} with @${it.handle}`,
    id,
  )
  return report(inst, [id])
}

export function remove(inst: Instance, actor: Actor, id: string, account: string) {
  const kept = keptOf(inst, id)
  const it = kept.others.find((x) => x.id === account)
  if (it) {
    const others = kept.others.filter((x) => x !== it)
    inst.settings.set(`compared:${id}`, { ...kept, others })
    inst.db
      .delete(followers)
      .where(and(eq(followers.channelId, id), eq(followers.accountId, account)))
      .run()
    inst.audit.add(
      actor,
      'compare.remove',
      `Compares ${channels.nameOf(inst, id)} with @${it.handle} no more`,
      id,
    )
  }
  return report(inst, [id])
}

/** Looks at all of them again, once a day. */
export async function lookDaily(inst: Instance) {
  const day = zoned(inst.now(), tz(inst)).date
  for (const { id } of channels.summaries(inst)) {
    const r = channels.find(inst, id)
    const was = keptOf(inst, id)
    if (!r?.accountId || !was.others.length || was.day === day) continue
    if (channels.cannot(inst, id, 'analytics') || resting(inst, id)) continue
    const ctx = channels.ctxFor(inst, id)
    // One that is gone stays as it was last seen.
    const again = (name: string) =>
      look(inst, id, name).catch((e) => ctx.log(`compare: ${name}`, errMsg(e)))
    const mine = await again(ownName(r))
    const now = new Map<string, Seen>()
    for (const x of was.others) {
      // On Bluesky and YouTube an id finds it under its new name too.
      const it = await again(/^(did:|UC)/.test(x.id) ? x.id : x.handle)
      // Elsewhere someone else may have taken the name.
      if (it?.id === x.id) now.set(x.id, it)
    }
    // Added or taken off meanwhile.
    const kept = keptOf(inst, id)
    if (!kept.others.length || channels.find(inst, id)?.accountId !== r.accountId) continue
    const others = kept.others.map((x) => now.get(x.id) ?? x)
    inst.settings.set(`compared:${id}`, { day, mine: mine ?? kept.mine, others })
  }
}

/** Each channel you compare with others: your account and theirs, the one with most followers first. */
export function report(inst: Instance, only?: string[]) {
  const from = addDays(zoned(inst.now(), tz(inst)).date, -30)
  return channels.summaries(inst).flatMap((c) => {
    const { mine, others } = keptOf(inst, c.id)
    if (!others.length || (only && !only.includes(c.id))) return []
    const own = mine?.id === channels.find(inst, c.id)?.accountId ? mine : undefined
    const rows = [...(own ? [own] : []), ...others].map((x) => {
      const [first, ...later] = inst.db
        .select()
        .from(followers)
        .where(
          and(
            eq(followers.channelId, c.id),
            eq(followers.accountId, x.id),
            gte(followers.day, from),
          ),
        )
        .orderBy(asc(followers.day))
        .all()
      const last = later.at(-1)
      return {
        ...x,
        mine: x === own,
        /** In the last 30 days, or since `since`; null until there are two days to compare. */
        change: last ? last.count - first.count : null,
        since: first?.day ?? null,
      }
    })
    return {
      id: c.id,
      name: c.name,
      short: c.short,
      platform: c.platform,
      accounts: rows.toSorted((a, b) => (b.followers ?? 0) - (a.followers ?? 0)),
    }
  })
}
