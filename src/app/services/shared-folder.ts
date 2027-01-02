import type { Instance } from '../../core/instance'
import { fetchPublic, followPublic, shortText } from '../../core/public-fetch'
import { byName } from '../../core/words'
import { titleIn } from '../platforms/link-card'
import { inICloud } from './icloud'
import { plain } from './media'

/** A folder or an album that anyone with its link can open: a link for each photo and video in it. */
export type Folder = { title: string; links: string[] }

/** As many files as are read of a long album. */
const MOST = 20_000
/** And as many folders in a folder. */
const MOST_FOLDERS = 100

/** What stands behind the link of one on someone's own Nextcloud or Immich. */
export const ON_OWN = /^(.*)\/(s|share)\/([\w-]+)(?:\/photos\/([\da-f-]{36}))?\/?$/

const inDriveUrl = (u: URL) =>
  u.hostname === 'drive.google.com' ? /\/folders\/([\w-]+)/.exec(u.pathname)?.[1] : undefined

/** The same for every link of one folder: "?usp=sharing" and "/u/0/" say nothing of it. */
export function folderOf(link: string) {
  const u = new URL(link)
  const own = ['key', 'path', 'dir'].map((name) => [name, u.searchParams.get(name) ?? ''])
  u.search = `${new URLSearchParams(own.filter(([, value]) => value))}`
  return inDriveUrl(u) ?? u.href.replace(/\/$/, '')
}

/** Null where the link is that of no folder on Google Drive, Google Photos, iCloud, Immich or Nextcloud. */
export async function filesIn(inst: Instance, u: URL): Promise<Folder | null> {
  const { hostname, pathname } = u
  if (hostname === 'drive.google.com') {
    const id = inDriveUrl(u)
    return id ? inDrive(inst, id) : null
  }
  if (hostname === 'photos.app.goo.gl' || hostname === 'photos.google.com')
    return pathname.includes('/photo/') ? null : inGooglePhotos(inst, u)
  if (hostname.endsWith('.icloud.com')) return inICloud(inst, u)
  const [, before, kind, key, photo] = ON_OWN.exec(pathname) ?? []
  if (!key || photo) return null
  const album = await inImmich(inst, u, kind, key).catch(() => null)
  return album ?? (kind === 's' ? inNextcloud(inst, u, before, key) : null)
}

/** What lies right in a folder, and the folders in it. */
type Part = { links: string[]; folders: (() => Promise<Part>)[] }

/** All in it: after its own files come those of the folders in it, each by name. */
async function allIn({ links, folders }: Part) {
  const all = [...links]
  for (let next = folders, read = 0; next.length;) {
    read += next.length
    if (read > MOST_FOLDERS)
      throw new Error(
        `It has more than ${MOST_FOLDERS} folders in it. Use the link of one of them.`,
      )
    const parts: Part[] = []
    for (let i = 0; i < next.length; i += 5)
      parts.push(...(await Promise.all(next.slice(i, i + 5).map((open) => open()))))
    all.push(...parts.flatMap((x) => x.links))
    next = parts.flatMap((x) => x.folders)
  }
  return all
}

async function inDrive(inst: Instance, id: string): Promise<Folder> {
  const pageOf = async (id: string) => {
    const at = `https://drive.google.com/embeddedfolderview?id=${id}`
    const list = await fetchPublic(inst, at, 20_000_000).catch(() => {
      throw new Error('Is this folder shared with anyone who has the link?')
    })
    return list.text()
  }
  const partOf = (page: string): Part => {
    const inIt = page
      .split('id="entry-')
      .slice(1)
      .map((entry) => ({
        name: /-title">([^<]*)</.exec(entry)?.[1] ?? '',
        // Its icon tells what it is.
        file: /\/type\/(?:image|video)\//.test(entry) && /\/file\/d\/([\w-]+)/.exec(entry)?.[1],
        folder: /\/folders\/([\w-]+)/.exec(entry)?.[1],
      }))
      .toSorted((a, b) => byName(a.name, b.name))
    return {
      links: inIt.flatMap((x) => (x.file ? `https://drive.google.com/file/d/${x.file}/view` : [])),
      folders: inIt.flatMap(({ folder }) =>
        folder ? async () => partOf(await pageOf(folder)) : [],
      ),
    }
  }
  const page = await pageOf(id)
  return { title: titleIn(page), links: await allIn(partOf(page)) }
}

/** The address of each file that Google Photos names in a text, by its id. */
const filesOn = (said: string) =>
  new Map(
    [
      ...said.matchAll(/"(AF1Qip[\w-]+)",\["(https:\/\/lh3\.googleusercontent\.com\/pw\/[\w-]+)"/g),
    ].map(([, id, at]) => [id, at]),
  )

/** What the page of a link of Google Photos shows. */
export async function googlePhotos(inst: Instance, u: URL) {
  const got = await fetchPublic(inst, u.href, 10_000_000)
  const page = await got.text()
  const files = filesOn(page)
  if (!files.size) throw new Error('Is it shared with anyone who has the link?')
  return { page, files, at: new URL(got.url) }
}

async function inGooglePhotos(inst: Instance, u: URL): Promise<Folder> {
  const { page, files, at } = await googlePhotos(inst, u)
  // The short link may be that of one photo in an album.
  const [album, opened] = at.pathname.split('/photo/')
  const ids = new Set(opened ? [opened] : files.keys())
  // A long album comes in parts: each ends with what to ask for the next, before the album's id.
  let part = opened ? '' : page
  while (ids.size < MOST) {
    const [, next, id] = /"([^"]+)",\["(AF1Qip[\w-]+)","/.exec(part) ?? []
    if (!next) break
    const ask = JSON.stringify([id, next, null, at.searchParams.get('key')])
    const { res } = await followPublic(
      inst,
      new URL('https://photos.google.com/_/PhotosUi/data/batchexecute'),
      {
        method: 'POST',
        body: new URLSearchParams({ 'f.req': JSON.stringify([[['snAcKc', ask]]]) }),
      },
    )
    part = (await shortText(res)).replaceAll('\\"', '"')
    const before = ids.size
    for (const more of filesOn(part).keys()) ids.add(more)
    if (ids.size === before)
      throw new Error('Google Photos did not show all of this album. Try again later.')
  }
  return {
    // As in "Spring · Mar 2 – 3, 2026 📸".
    title: titleIn(page).replace(/ · [^·]*$/, ''),
    links: [...ids].map((id) => `${at.origin}${album}/photo/${id}${at.search}`),
  }
}

async function inImmich(inst: Instance, u: URL, kind: string, key: string): Promise<Folder | null> {
  const ask = async (path: string): Promise<any> => {
    const who = `${kind === 's' ? 'slug' : 'key'}=${key}`
    const answer = await fetchPublic(inst, `${u.origin}/api/${path}${who}`, 10_000_000)
    return answer.json()
  }
  const { assets, album } = await ask('shared-links/me?')
  if (!assets) return null
  const ids: string[] = assets.map((x: { id: string }) => x.id)
  // An album has them by month, the newest first.
  if (album)
    for (const { timeBucket } of await ask(`timeline/buckets?albumId=${album.id}&`)) {
      const month = encodeURIComponent(timeBucket)
      const its = await ask(`timeline/bucket?timeBucket=${month}&albumId=${album.id}&`)
      ids.push(...its.id)
    }
  return {
    title: album?.albumName ?? '',
    links: ids.map((id) => `${u.origin}${u.pathname.replace(/\/$/, '')}/photos/${id}`),
  }
}

async function inNextcloud(
  inst: Instance,
  u: URL,
  before: string,
  key: string,
): Promise<Folder | null> {
  const from = (u.searchParams.get('path') ?? u.searchParams.get('dir') ?? '').replace(/\/?$/, '/')
  const headers = { depth: '1', authorization: `Basic ${btoa(`${key}:`)}` }
  const partOf = async (path: string): Promise<Part | null> => {
    const list = new URL(u.origin)
    list.pathname = `${before.replace(/\/index\.php$/, '')}/public.php/webdav${path.split('/').map(encodeURIComponent).join('/')}`
    const { res } = await followPublic(inst, list, { method: 'PROPFIND', headers })
    if (res.status !== 207 && path !== from)
      throw new Error(`The folder ${path} in it cannot be read. Try again later.`)
    const said = res.status === 207 ? await shortText(res) : ''
    const [own, ...inIt] = said.split(/<\/\w+:response>/)
    // The link of one file.
    if (!own.includes('collection/>')) return null
    const names = (of: RegExp) =>
      inIt
        .flatMap((entry) => {
          const name = /<\w+:href>[^<]*\/([^/<]+)\/?</.exec(entry)?.[1]
          return name && of.test(entry) ? plain(name) : []
        })
        .toSorted(byName)
    return {
      links: names(/getcontenttype>(?:image|video)\//).map((name) => {
        const q = new URLSearchParams({ path, files: name })
        return `${u.origin}${before}/s/${key}/download?${q}`
      }),
      folders: names(/collection\/>/).map(
        (name) => async () => (await partOf(`${path}${name}/`)) ?? { links: [], folders: [] },
      ),
    }
  }
  const first = await partOf(from)
  return first && { title: from.split('/').findLast(Boolean) ?? '', links: await allIn(first) }
}
