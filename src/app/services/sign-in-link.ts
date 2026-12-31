import type { Actor } from '../../core/auth/provider'
import { errMsg, UserError } from '../../core/errors'
import type { Instance } from '../../core/instance'
import { andList } from '../../core/words'
import { platform } from '../platforms'
import * as channels from './channels'
import { from } from './client-brand'
import * as groups from './groups'
import { isSignature, signature } from './media'
import { notify } from './push'
import { asker } from './settings'

// A link to sign in on a platform for a channel here, without signing in to Wingpost: a client
// connects their own account on their own device. It works once, for a day.

// The link of a channel group (`g-`) opens a list of the links of its accounts.
const GROUP = 'g-'

const guestOf = (inst: Instance, id: string) => platform(channels.row(inst, id).platform).guest

const LASTS = 86400_000
const words = (id: string, since: number) => `connect|${id}|${since}`
const linkOf = (inst: Instance, id: string, since: number | null) =>
  since ? `${id}.${signature(inst, words(id, since))}` : null

/** When the channel's link was made, if it still works. */
const sinceOf = (inst: Instance, id: string) => {
  const since = channels.linkSince(inst, id)
  return since + LASTS > +inst.now() ? since : null
}

/** The link of a channel, if it has one, and what to do before sending it. */
export function get(inst: Instance, id: string) {
  const since = sinceOf(inst, id)
  return {
    link: since ? inst.url(`c/${linkOf(inst, id, since)}`) : null,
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

/** The accounts of a group that wait for someone to sign in. */
const waiting = (inst: Instance, id: string) =>
  groups
    .channelsOf(inst, id)
    .map((ch) => channels.describe(inst, ch))
    .filter((c) => c.guest && ['need', 'ready', 'expired'].includes(c.status))
/** Its app comes first: only the person makes that one. */
const noApp = (c: channels.Described) => c.oauth && c.fields.some((f) => !f.optional && !f.set)

/** One link for all of those. */
export function getAll(inst: Instance, id: string) {
  const since = sinceOf(inst, GROUP + id)
  const all = waiting(inst, id)
  // One added to the group later is not behind a link made before.
  const ask = all.filter((c) => !noApp(c) && (!since || sinceOf(inst, c.id)))
  return {
    link: since ? inst.url(`c/${linkOf(inst, GROUP + id, since)}`) : null,
    names: ask.map((c) => c.name),
    needApp: all.filter(noApp).map((c) => c.name),
    first: [...new Set(ask.map((c) => guestOf(inst, c.id)?.you))].filter(Boolean).join(' '),
  }
}

export function setAll(inst: Instance, actor: Actor, id: string, on: boolean) {
  const was = getAll(inst, id)
  if (on !== !was.link) return was
  if (on && !was.names.length) throw new UserError('No account of this group waits for a sign-in.')
  const those = on
    ? waiting(inst, id).filter((c) => !noApp(c))
    : groups.channelsOf(inst, id).map((ch) => channels.describe(inst, ch))
  for (const c of those) if (on === !sinceOf(inst, c.id)) channels.setLink(inst, c.id, on)
  const key = `link:${GROUP}${id}`
  if (on) inst.settings.set(key, +inst.now())
  else inst.settings.delete(key)
  const { name } = groups.list(inst).find((g) => g.id === id)!
  inst.audit.add(
    actor,
    'group.link',
    on
      ? `Made a link to connect the accounts of ${name}: ${andList(was.names)}`
      : `Stopped the link to connect the accounts of ${name}`,
    id,
  )
  return getAll(inst, id)
}

/** What a link is for, if it works. */
function behind(inst: Instance, link: string) {
  const [id, sig = ''] = link.split('.')
  const since = sinceOf(inst, id)
  if (!since || !isSignature(inst, words(id, since), sig))
    throw new UserError('This link does not work any more.', 'NOT_FOUND')
  return { id, since }
}

const channelOf = (inst: Instance, link: string) => channels.describe(inst, behind(inst, link).id)

/** What the page of a group's link lists: each account with its own link, until it is connected. */
export function aboutAll(inst: Instance, link: string) {
  const { id, since } = behind(inst, link)
  const accounts = groups.channelsOf(inst, id.slice(GROUP.length)).flatMap((ch) => {
    const c = channels.describe(inst, ch)
    const own = linkOf(inst, ch, sinceOf(inst, ch))
    // Connected before the link was made: not asked for.
    const done = c.status === 'ok' && +(c.lastTestAt ?? 0) >= since
    if (!own && !done) return []
    return {
      platform: c.platform,
      platformName: c.platformName,
      short: c.short,
      account: c.account && (c.account.handle || c.account.name),
      link: own,
    }
  })
  return { asker: asker(inst), by: from(inst), accounts }
}
export const isAll = (link: string) => link.startsWith(GROUP)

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
          .map(({ key, label, placeholder, secret, page }) => ({
            key,
            label,
            placeholder,
            secret,
            page,
          })),
    at: guestOf(inst, c.id)?.link,
    asker: asker(inst),
    by: from(inst),
  }
}

export async function start(inst: Instance, link: string) {
  const { id } = channelOf(inst, link)
  try {
    return await channels.startOAuth(inst, id, link)
  } catch (e) {
    // Keys of the app, which are not theirs to look after.
    if (!(e instanceof UserError)) throw e
    throw new UserError(`${asker(inst)} has to fix something first: ${e.message}`)
  }
}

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
