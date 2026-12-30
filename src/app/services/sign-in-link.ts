import type { Actor } from '../../core/auth/provider'
import { errMsg, UserError } from '../../core/errors'
import type { Instance } from '../../core/instance'
import * as channels from './channels'
import { isSignature, signature } from './media'
import { notify } from './push'
import { general } from './settings'

// A link to sign in on a platform for a channel here, without signing in to Wingpost: a client
// connects their own account on their own device. It works once, for a day.

export const KEY = 'signInLinks'
const LASTS = 86400_000
const words = (id: string, since: number) => `connect|${id}|${since}`

/** By channel, when its link was made. */
const links = (inst: Instance) =>
  Object.fromEntries(
    Object.entries(inst.settings.get<Record<string, number>>(KEY, {})).filter(
      ([, since]) => since + LASTS > +inst.now(),
    ),
  )

const linkOf = (inst: Instance, id: string, since: number) =>
  `${id}.${signature(inst, words(id, since))}`

/** The link of a channel, if it has one. */
export function get(inst: Instance, id: string) {
  const since = links(inst)[id]
  return { link: since ? inst.url(`c/${linkOf(inst, id, since)}`) : null }
}

export function set(inst: Instance, actor: Actor, id: string, on: boolean) {
  const name = channels.nameOf(inst, id)
  if (on === !get(inst, id).link) {
    if (on) inst.settings.set(KEY, { ...links(inst), [id]: +inst.now() })
    else forget(inst, id)
    const said = on ? `Made a link to connect ${name}` : `Stopped the link to connect ${name}`
    inst.audit.add(actor, 'channel.link', said, id)
  }
  return get(inst, id)
}

/** Used, stopped, or its channel is removed. */
export function forget(inst: Instance, id: string) {
  const { [id]: _, ...others } = links(inst)
  inst.settings.set(KEY, others)
}

function channelOf(inst: Instance, link: string) {
  const [id, sig = ''] = link.split('.')
  const since = links(inst)[id]
  if (!since || !isSignature(inst, words(id, since), sig))
    throw new UserError('This link does not work any more.', 'NOT_FOUND')
  return channels.describe(inst, id)
}

/** What its page says: for whom, and on which platform. */
export function about(inst: Instance, link: string) {
  const c = channelOf(inst, link)
  return {
    platform: c.platform,
    platformName: c.platformName,
    short: c.short,
    /** Connected before: the account to sign in as again. */
    account: c.account && (c.account.handle || c.account.name),
    workspace: general(inst).workspaceName,
  }
}

export const start = (inst: Instance, link: string) =>
  channels.startOAuth(inst, channelOf(inst, link).id, link)

/** Signed in on the platform, which sent them back. */
export async function finish(
  inst: Instance,
  link: string,
  platform: string,
  params: URLSearchParams,
) {
  const { id } = channelOf(inst, link)
  const c = await channels.finishOAuth(inst, null, platform, params)
  forget(inst, id)
  void notify(inst, {
    title: `${c.name} is connected`,
    body: `Someone used your link to sign in as ${c.account?.handle || c.account?.name}`,
    url: inst.url(`settings/channels?ch=${encodeURIComponent(id)}`),
    tag: `connected-${id}`,
    about: 'news',
  }).catch((e) => inst.log.warn('push failed', errMsg(e)))
}
