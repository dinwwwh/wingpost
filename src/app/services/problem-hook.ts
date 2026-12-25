import { z } from 'zod'

import type { Actor } from '../../core/auth/provider'
import { errMsg, UserError } from '../../core/errors'
import type { Instance } from '../../core/instance'

/** The address holds the right to post there, so it is kept as a secret. */
const URL_OF = 'push.hook'
const ERROR = 'push:hook:error'

export type HookMessage = { title: string; body: string; url?: string }

/** Whether problems are also sent somewhere: never where. */
export const status = (inst: Instance) => ({
  updatedAt: inst.secrets.updatedAt(URL_OF),
  error: inst.settings.get<string | null>(ERROR, null),
})
export const isSet = (inst: Instance) => !!inst.secrets.updatedAt(URL_OF)

export const saveInput = z.object({
  url: z
    .string()
    .trim()
    .max(2000)
    .refine((u) => /^https?:$/.test(URL.parse(u)?.protocol ?? ''), {
      error: 'Enter the whole address, starting with https://.',
    }),
})

/** Sends a first message there, and keeps the address only once that worked. */
export async function save(inst: Instance, actor: Actor, { url }: z.infer<typeof saveInput>) {
  const first = { title: 'Wingpost', body: 'You will hear here when something goes wrong.' }
  try {
    const res = await post(inst, url, first)
    if (!res.ok) throw new Error(`It answered with an error (${res.status}).`)
  } catch (e) {
    throw new UserError(`The first message did not get there. ${errMsg(e)}`)
  }
  inst.secrets.set(URL_OF, url)
  inst.settings.delete(ERROR)
  inst.audit.add(actor, 'settings.notifications', 'Set an address that hears of problems')
  return { ok: true }
}

export function remove(inst: Instance, actor: Actor) {
  if (!isSet(inst)) return { ok: true }
  inst.secrets.delete(URL_OF)
  inst.settings.delete(ERROR)
  inst.audit.add(actor, 'settings.notifications', 'Removed the address that hears of problems')
  return { ok: true }
}

/** `later`: it could not be reached or is busy. A failure shows in Settings until one gets there. */
export async function send(
  inst: Instance,
  msg: HookMessage,
): Promise<'sent' | 'refused' | 'later'> {
  const url = inst.secrets.get<string>(URL_OF)
  if (!url) return 'refused'
  const failed = (error: string) => {
    // Another address may have been set meanwhile: this says nothing about that one.
    if (inst.secrets.get(URL_OF) === url) inst.settings.set(ERROR, error)
  }
  let res: Response
  try {
    res = await post(inst, url, msg)
  } catch (e) {
    failed(errMsg(e))
    return 'later'
  }
  if (res.ok) {
    inst.settings.delete(ERROR)
    return 'sent'
  }
  failed(`It answered with an error (${res.status}).`)
  return res.status === 429 || res.status >= 500 ? 'later' : 'refused'
}

/** Discord and Slack take their own JSON. Others, such as ntfy, take the words as they are. */
function post(inst: Instance, url: string, msg: HookMessage) {
  const to = new URL(url)
  const { hostname } = to
  const text = [msg.title, msg.body, msg.url].filter(Boolean).join('\n')
  const discord = /(^|\.)discord(app)?\.com$/.test(hostname)
  // Without it, Discord says yes even to a message it then drops.
  if (discord) to.searchParams.set('wait', 'true')
  const json = discord
    ? // Words of a post never call everyone.
      { content: text.slice(0, 2000), allowed_mentions: { parse: [] } }
    : hostname === 'hooks.slack.com'
      ? { text: text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;') }
      : null
  // It may be on your own network: only a Full session sets it.
  return inst.fetch(to, {
    method: 'POST',
    redirect: 'manual',
    headers: { 'content-type': json ? 'application/json' : 'text/plain; charset=utf-8' },
    body: json ? JSON.stringify(json) : text,
  })
}
