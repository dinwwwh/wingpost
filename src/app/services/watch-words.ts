// Words to watch for: posts of others that speak of you without naming your account come to the
// Inbox too.
import { z } from 'zod'

import type { Actor } from '../../core/auth/provider'
import { errMsg } from '../../core/errors'
import type { Instance } from '../../core/instance'
import { andList, clean } from '../../core/words'
import type { Platform, PlatformCtx } from '../platforms'
import { type RemoteReply, tagOf } from '../platforms/types'
import * as channels from './channels'

const KEY = 'watchWords'

export const words = (inst: Instance) => inst.settings.get<string[]>(KEY, [])

export const wordsInput = z
  .array(z.string().transform(clean).pipe(z.string().max(60)))
  .transform((all) => [...new Set(all.filter(Boolean))])
  .refine((all) => all.every(tagOf), 'Each word needs a letter or a number.')
  // Each is a search of its own, on every channel, every few minutes.
  .pipe(z.array(z.string()).max(5, 'Up to 5 words.'))

export function setWords(inst: Instance, actor: Actor, now: string[]) {
  if (Bun.deepEquals(now, words(inst))) return now
  inst.settings.set(KEY, now)
  inst.audit.add(
    actor,
    'settings.inbox',
    now.length
      ? `Set words to watch for: ${andList(now.map((w) => `“${w}”`))}`
      : 'Stopped watching for words',
  )
  return now
}

/** Posts with these words on a channel since each was last looked for: the last week for a new one. */
export async function watched(
  inst: Instance,
  r: ReturnType<typeof channels.row>,
  p: Platform,
  ctx: PlatformCtx,
) {
  const all = p.watch ? words(inst) : []
  if (!all.length) return []
  const key = `watched:${r.id}`
  // Yours are not news to you: "@me@social.example", who is "@me" on that server.
  const own = new Set(channels.all(inst).map((c) => c.accountHandle))
  const home = r.accountHandle?.split('@')[2]
  const yours = (name = '') => own.has(name) || own.has(`${name}@${home}`)
  const last = inst.settings.get<Record<string, number>>(key, {})
  const looked: Record<string, number> = {}
  const found: RemoteReply[] = []
  for (const word of all) {
    const now = +inst.now()
    const since = Math.min(last[word] ?? now - 7 * 86400_000, now)
    try {
      for (const it of await p.watch!(ctx, word, new Date(since)))
        if (!yours(it.authorHandle)) found.push({ ...it, foundBy: word })
      // A post can take some minutes until a search finds it.
      looked[word] = now - 10 * 60_000
    } catch (e) {
      // The next check looks through the last week again.
      ctx.log(`watch for ${word}`, errMsg(e))
    }
  }
  inst.settings.set(key, looked)
  return found
}
