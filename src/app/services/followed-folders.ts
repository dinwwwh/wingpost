// Shared folders and albums that others, or a phone, add photos to: what is new in one comes to the library.
import type { Actor } from '../../core/auth/provider'
import { newId } from '../../core/auth/tokens'
import { errMsg, UserError } from '../../core/errors'
import type { Instance } from '../../core/instance'
import { cut } from '../platforms/count'
import { fromLink } from './media'
import { notify } from './push'
import { filesIn, folderOf } from './shared-folder'

const DAY = 24 * 60 * 60_000

const MAX = 20
/** A file that cannot be had is left after as many looks. */
const TRIES = 3

type Followed = {
  id: string
  link: string
  title: string
  /** Those that were there before, or came: each by a short mark of its link. */
  seen: string[]
  failed: Record<string, number>
  error: string | null
  /** Since when it cannot be read, or 0 once you were told. */
  badSince?: number
}

const all = (inst: Instance) => inst.settings.get<Followed[]>('folders', [])
const markOf = (link: string) => Bun.hash(link).toString(36)

export const list = (inst: Instance) =>
  all(inst).map(({ id, link, title, error }) => ({ id, link, title, error }))

export async function add(inst: Instance, actor: Actor, link: string) {
  const folder = await filesIn(inst, new URL(link)).catch((e) => {
    throw new UserError(`Could not open this folder. ${errMsg(e)}`)
  })
  if (!folder)
    throw new UserError(
      'This is not the link of a shared folder or album on iCloud, Google Drive, Google Photos, Nextcloud or Immich.',
    )
  const now = all(inst)
  if (now.some((f) => folderOf(f.link) === folderOf(link)))
    throw new UserError('This folder is followed already.', 'CONFLICT')
  if (now.length >= MAX) throw new UserError(`You can follow ${MAX} folders at most.`)
  const title = cut(folder.title, 100) || new URL(link).hostname
  const seen = folder.links.map(markOf)
  inst.settings.set('folders', [
    ...now,
    { id: newId(), link, title, seen, failed: {}, error: null } satisfies Followed,
  ])
  inst.audit.add(actor, 'media.link', `Follows the folder ${title}: new files in it come to Media`)
  return { title }
}

export function remove(inst: Instance, actor: Actor, id: string) {
  const f = all(inst).find((x) => x.id === id)
  if (!f) return { ok: true }
  inst.settings.set(
    'folders',
    all(inst).filter((x) => x.id !== id),
  )
  inst.audit.add(actor, 'media.link', `Stopped following the folder ${f.title}`)
  return { ok: true }
}

/** Adds what is new in each. */
export async function check(inst: Instance) {
  for (const { id } of all(inst)) await checkOne(inst, id)
}

async function checkOne(inst: Instance, id: string) {
  // It may be stopped while its files are on their way.
  const now = () => all(inst).find((f) => f.id === id)
  const put = (change: (f: Followed) => Partial<Followed>) =>
    inst.settings.set(
      'folders',
      all(inst).map((f) => (f.id === id ? { ...f, ...change(f) } : f)),
    )
  let error: string | null = null
  let bad = false
  let added = 0
  try {
    const folder = await filesIn(inst, new URL(now()!.link))
    if (!folder) throw new Error('This folder is not there any more.')
    const seen = new Set(now()?.seen)
    for (const link of folder.links) {
      const mark = markOf(link)
      if (seen.has(mark)) continue
      const f = now()
      if (!f) return
      try {
        await fromLink(inst, null, link)
        added++
        put(({ seen }) => ({ seen: [...seen, mark] }))
      } catch (e) {
        error = errMsg(e)
        const tries = (f.failed[mark] ?? 0) + 1
        if (tries === TRIES) {
          // Without its link: anyone who has that can open the file.
          const why = error.replace(`Could not add ${link}. `, '')
          inst.audit.add(null, 'media.upload', `Left out a new file in ${f.title}: ${why}`)
        }
        put(({ seen, failed: { [mark]: _, ...others } }) =>
          tries < TRIES
            ? { failed: { ...others, [mark]: tries } }
            : { failed: others, seen: [...seen, mark] },
        )
      }
    }
  } catch (e) {
    error = errMsg(e)
    bad = true
  }
  const f = now()
  if (!f) return
  let badSince = bad ? (f.badSince ?? +inst.now()) : undefined
  if (added)
    void tell(inst, f, {
      title: `${added === 1 ? 'A new file' : `${added} new files`} from ${f.title}`,
      body: 'In Media, ready for a post.',
      url: inst.url('media'),
      about: 'news',
    })
  if (badSince && +inst.now() - badSince >= DAY) {
    const told = await tell(inst, f, {
      title: `No new files from ${f.title} for a day`,
      body: cut(`It could not be read: ${error}`, 160),
      url: inst.url('media'),
    })
    if (told) badSince = 0
  }
  put(() => ({ error, badSince }))
}

const tell = (inst: Instance, f: Followed, what: Omit<Parameters<typeof notify>[1], 'tag'>) =>
  notify(inst, { ...what, tag: `folder-${f.id}` }).catch((e) =>
    inst.log.warn('push failed', errMsg(e)),
  )
