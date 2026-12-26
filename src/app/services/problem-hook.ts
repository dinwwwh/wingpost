import { z } from 'zod'

import type { Actor } from '../../core/auth/provider'
import { errMsg, UserError } from '../../core/errors'
import type { Instance } from '../../core/instance'
import { type Hears, HEARS_LABEL } from '../hears'

/** The address holds the right to post there, so it is kept as a secret. */
const URL_OF = 'push.hook'
const ERROR = 'push:hook:error'
const HEARS_IT = 'push:hook:hears'

export type HookMessage = { title: string; body: string; url?: string; links?: string[] }

/** Whether it is set, never where, and what is sent there. */
export const status = (inst: Instance) => ({
  updatedAt: inst.secrets.updatedAt(URL_OF),
  error: inst.settings.get<string | null>(ERROR, null),
  hears: inst.settings.get<Hears>(HEARS_IT, 'problems'),
})
/**
 * Stands for the address where a device has its endpoint. Another address gets another one, so what
 * still waits for the old address never goes to the new one.
 */
export const endpoint = (inst: Instance) => {
  const set = inst.secrets.updatedAt(URL_OF)
  return set && `hook:${set.getTime()}`
}
/** It is set, and the last message got there. */
export const works = (inst: Instance) => {
  const { updatedAt, error } = status(inst)
  return !!updatedAt && !error
}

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
  const first = { title: 'Wingpost', body: 'You will hear from Wingpost here.' }
  try {
    const res = await post(inst, url, first)
    if (!res.ok) throw new Error(`It answered with an error (${res.status}).`)
  } catch (e) {
    throw new UserError(`The first message did not get there. ${errMsg(e)}`)
  }
  inst.secrets.set(URL_OF, url)
  inst.settings.delete(ERROR)
  inst.audit.add(
    actor,
    'settings.notifications',
    'Set an ntfy, Discord or Slack address to send notifications to',
  )
  return { ok: true }
}

export function change(inst: Instance, actor: Actor, { hears }: { hears: Hears }) {
  if (hears === status(inst).hears) return { ok: true }
  inst.settings.set(HEARS_IT, hears)
  const said = `Set what the ntfy, Discord or Slack address hears to “${HEARS_LABEL[hears]}”`
  inst.audit.add(actor, 'settings.notifications', said)
  return { ok: true }
}

export function remove(inst: Instance, actor: Actor) {
  if (!endpoint(inst)) return { ok: true }
  inst.secrets.delete(URL_OF)
  inst.settings.delete(ERROR)
  inst.settings.delete(HEARS_IT)
  inst.audit.add(
    actor,
    'settings.notifications',
    'Removed the ntfy, Discord or Slack address for notifications',
  )
  return { ok: true }
}

/** `later`: it could not be reached or is busy. A failure shows in Settings until one gets there. */
export async function send(
  inst: Instance,
  msg: HookMessage,
): Promise<'sent' | 'refused' | 'later'> {
  const url = inst.secrets.get<string>(URL_OF)
  if (!url) return 'refused'
  const to = endpoint(inst)
  const say = (error: string | null) => {
    // Another address may have been set meanwhile: this says nothing about that one.
    if (endpoint(inst) !== to) return
    if (error) inst.settings.set(ERROR, error)
    else inst.settings.delete(ERROR)
  }
  let res: Response
  try {
    res = await post(inst, url, msg)
  } catch (e) {
    say(errMsg(e))
    return 'later'
  }
  if (res.ok) {
    say(null)
    return 'sent'
  }
  say(`It answered with an error (${res.status}).`)
  return res.status === 429 || res.status >= 500 ? 'later' : 'refused'
}

/** Discord and Slack take their own JSON. Others, such as ntfy, take the words as they are. */
async function post(inst: Instance, url: string, msg: HookMessage) {
  const to = new URL(url)
  const { hostname } = to
  const text = [msg.title, msg.body, ...(msg.links?.length ? msg.links : [msg.url])]
    .filter(Boolean)
    .join('\n')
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
  const res = await inst.fetch(to, {
    method: 'POST',
    redirect: 'manual',
    headers: { 'content-type': json ? 'application/json' : 'text/plain; charset=utf-8' },
    body: json ? JSON.stringify(json) : text,
  })
  // The link of a Discord channel, or a sign-in page in front of ntfy, also answers "fine".
  const answer = res.ok ? await res.text().catch(() => '') : ''
  if (/^\s*<(!doctype )?html/i.test(answer))
    throw new Error('A web page answered. Copy the address of the webhook or topic itself.')
  return res
}
