import type { Actor } from '../../core/auth/provider'
import { errMsg, UserError } from '../../core/errors'
import type { Instance } from '../../core/instance'
import { andList, clean } from '../../core/words'
import { from } from './client-brand'
import * as media from './media'
import { notify } from './push'
import { asker } from './settings'

// A link for the people who have the photos: staff, or a client. They add files to the library from
// their own phone, without a sign-in, and see nothing of what is here.

const KEY = 'filesLink'
/** Before the signature, in the link. */
const FILES = 'files-'
/** Those who have the link are trusted, but a leaked one must not fill the disk. */
const A_DAY = 500
/** Several files are told of together, once none has come for this long. */
const QUIET_MS = 2 * 60_000

const words = (since: number) => `files|${since}`
const since = (inst: Instance) => inst.settings.get<number | null>(KEY, null)

export function link(inst: Instance) {
  const at = since(inst)
  return { link: at ? inst.url(`u/${FILES}${media.signature(inst, words(at))}`) : null }
}

export function setLink(inst: Instance, actor: Actor, on: boolean) {
  if (on === !since(inst)) {
    // Off and on again, it is another link.
    if (on) inst.settings.set(KEY, +inst.now())
    else inst.settings.delete(KEY)
    const said = on ? 'Made a link for others to send files' : 'Stopped the link to send files'
    inst.audit.add(actor, 'media.link', said)
  }
  return link(inst)
}

/** What came with the link, for the covers of its videos, and when. */
const added = new WeakMap<Instance, Map<string, number>>()

/** What a page to add files may do: the one behind this link, or one made for an assistant's chat. */
export function passOf(inst: Instance, key: string | null, by = ''): media.Pass | undefined {
  if (!key || !isGuest(key)) return media.passOf(inst, key)
  const at = since(inst)
  if (!at || !media.isSignature(inst, words(at), key.slice(FILES.length))) return
  const who = clean(by).slice(0, 60)
  const all = added.get(inst) ?? new Map<string, number>()
  added.set(inst, all)
  return {
    actor: {
      kind: 'token',
      id: KEY,
      name: who ? `${who}, with your link for files` : 'Your link for files',
      scope: 'draft',
    },
    stopped: () => {
      if (since(inst) !== at) return OVER
      const now = +inst.now()
      for (const [id, t] of all) if (t < now - 86400_000) all.delete(id)
      return all.size >= A_DAY
        ? 'That is all this link takes in a day. Send the rest tomorrow.'
        : undefined
    },
    has: (id) => all.has(id),
    add: (id) => {
      if (all.has(id)) return
      all.set(id, +inst.now())
      const got = inst.settings.get<Got>(GOT, { n: 0, by: [] })
      inst.settings.set(GOT, { n: got.n + 1, by: [...new Set([...got.by, who || 'Someone'])] })
      inst.jobs.enqueue(
        'files.got',
        {},
        { runAt: new Date(+inst.now() + QUIET_MS), dedupeKey: 'files.got' },
      )
    },
  }
}

const OVER = 'This link does not work any more. Ask the person who sent it to you for a new one.'
const isGuest = (key: string) => key.startsWith(FILES)
export const over = (key: string) => (isGuest(key) ? OVER : media.PASS_OVER)

/** For whom the page is, or why it does not open. */
export function about(inst: Instance, key: string) {
  const pass = passOf(inst, key)
  if (!pass) throw new UserError(over(key), 'NOT_FOUND')

  return isGuest(key)
    ? { by: asker(inst), brand: from(inst) }
    : { by: pass.actor.name, brand: undefined }
}

type Got = { n: number; by: string[] }
const GOT = 'filesGot'

/** Tells the person what came with their link. */
export function tellGot(inst: Instance) {
  const { n, by } = inst.settings.get<Got>(GOT, { n: 0, by: [] })
  inst.settings.delete(GOT)
  if (!n) return
  void notify(inst, {
    title: `${by.length > 3 ? `${by.length} people` : andList(by)} sent you ${n === 1 ? 'a file' : `${n} files`}`,
    body: 'In Media, ready for a post.',
    url: inst.url('media'),
    tag: 'files',
    about: 'news',
  }).catch((e) => inst.log.warn('push failed', errMsg(e)))
}
