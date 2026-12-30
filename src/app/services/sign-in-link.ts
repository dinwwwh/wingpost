import type { Actor } from '../../core/auth/provider'
import { errMsg, UserError } from '../../core/errors'
import type { Instance } from '../../core/instance'
import { platform } from '../platforms'
import * as channels from './channels'
import { isSignature, signature } from './media'
import { notify } from './push'
import { asker } from './settings'

// A link to sign in on a platform for a channel here, without signing in to Wingpost: a client
// connects their own account on their own device. It works once, for a day.

const guestOf = (inst: Instance, id: string) => platform(channels.row(inst, id).platform).guest

const LASTS = 86400_000
const words = (id: string, since: number) => `connect|${id}|${since}`

/** When the channel's link was made, if it still works. */
const sinceOf = (inst: Instance, id: string) => {
  const since = channels.linkSince(inst, id)
  return since + LASTS > +inst.now() ? since : null
}

/** The link of a channel, if it has one, and what to do before sending it. */
export function get(inst: Instance, id: string) {
  const since = sinceOf(inst, id)
  return {
    link: since ? inst.url(`c/${id}.${signature(inst, words(id, since))}`) : null,
    first: guestOf(inst, id)?.you,
  }
}

export function set(inst: Instance, actor: Actor, id: string, on: boolean) {
  const name = channels.nameOf(inst, id)
  if (on === !get(inst, id).link) {
    channels.setLink(inst, id, on)
    const said = on ? `Made a link to connect ${name}` : `Stopped the link to connect ${name}`
    inst.audit.add(actor, 'channel.link', said, id)
  }
  return get(inst, id)
}

function channelOf(inst: Instance, link: string) {
  const [id, sig = ''] = link.split('.')
  const since = sinceOf(inst, id)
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
    first: guestOf(inst, c.id)?.they,
    /** Nothing to sign in on: what they paste, and where they make it. */
    fields: c.oauth
      ? []
      : c.fields
          .filter((f) => !f.optional)
          .map(({ key, label, placeholder, secret }) => ({ key, label, placeholder, secret })),
    at: guestOf(inst, c.id)?.link,
    asker: asker(inst),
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
  const was = channelOf(inst, link)
  tell(inst, was, await channels.finishOAuth(inst, null, platform, params))
}

/** Pasted the keys of their account, where there is no page to sign in on. */
export async function paste(inst: Instance, link: string, keys: Record<string, string>) {
  const was = channelOf(inst, link)
  tell(inst, was, await channels.pasteKeys(inst, was.id, keys))
}

function tell(inst: Instance, was: channels.Described, c: channels.Described) {
  const who = c.account?.handle || c.account?.name
  // A new one took the first: only the owner can pick another.
  const more =
    !was.accountId && c.choices.length > 1
      ? `. They gave ${c.choices.length} accounts: check that this is the right one`
      : ''
  void notify(inst, {
    title: `${c.name} is connected`,
    body: `Someone used your link to sign in as ${who}${more}`,
    url: inst.url(`settings/channels?ch=${encodeURIComponent(c.id)}`),
    tag: `connected-${c.id}`,
    about: 'news',
  }).catch((e) => inst.log.warn('push failed', errMsg(e)))
}
