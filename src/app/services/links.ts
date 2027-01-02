import { UserError } from '../../core/errors'
import type { Instance } from '../../core/instance'
import { fetchPublic, openPublic } from '../../core/public-fetch'
import { MAX_UPLOAD } from '../platforms/count'
import { pagePicture } from '../platforms/link-card'
import { openICloud } from './icloud'
import { filesIn, googlePhotos, ON_OWN } from './shared-folder'
import { driveFile } from './sheet-script'
import { trelloFile } from './trello'

/** A folder or an album: its one file, or their links for who asks for all (`several`). */
function oneOf(links: string[]) {
  if (links.length > 1)
    throw new UserError(
      `It holds ${links.length} files. Open the one you want there, and use its address.`,
      'BAD_REQUEST',
      { several: links },
    )
  if (!links.length) throw new Error('There are no photos or videos in this folder.')
  return links[0]
}
const typeOf = (res: Response) => res.headers.get('content-type') ?? ''
const isPage = (res: Response) => /^text\/html/i.test(typeOf(res))
const ONLY_PAGES = /(^|\.)(1drv\.ms|onedrive\.live\.com|sharepoint\.com|icloud\.com)$/
/** Where the page of a file that is not shared has only the site's own logo. */
const NOT_SHARED = /(^|\.)(google|dropbox|giphy)\.com$/
const DROPBOX_FOLDER = /^https:\/\/(?:www\.)?dropbox\.com\/(?:sh|scl\/fo)\//
const isHeic = (res: Response) => /^image\/hei[cf]/i.test(typeOf(res))

/**
 * A file someone gave the link of. The share links of Google Drive, Google Photos, iCloud, Dropbox,
 * Giphy, Nextcloud and Immich open a page: this asks for its file. Of a folder or an album there, it fails
 * with the links of its photos and videos. Of any other page, the picture it shows of itself.
 */
export async function openLink(inst: Instance, url: string, most = MAX_UPLOAD) {
  const u = new URL(url)
  const res = await fileOf(inst, u, most)
  if (isPage(res))
    throw new Error(
      ONLY_PAGES.test(u.hostname)
        ? 'Links of OneDrive and iCloud Drive open only a page. Download the file there, then add it here.'
        : DROPBOX_FOLDER.test(u.href)
          ? 'Dropbox opens only a page for a folder. Use the links of the files in it.'
          : 'It opens a page, not a file. Is it shared with anyone who has the link?',
    )
  return res
}

async function fileOf(inst: Instance, u: URL, most: number): Promise<Response> {
  const open = (url: string) => openPublic(inst, url, most)
  const { hostname, pathname, searchParams } = u
  if (u.origin === 'https://trello.com' && pathname.includes('/attachments/')) {
    const file = await trelloFile(inst, u.href)
    if (file) return open(file)
  }
  if (hostname === 'drive.google.com') {
    const id = /^\/file\/d\/([^/]+)/.exec(pathname)?.[1] ?? searchParams.get('id')
    if (id)
      return (
        (await driveFile(inst, id)) ??
        open(`https://drive.usercontent.google.com/download?export=download&confirm=t&id=${id}`)
      )
  }
  if (/^(?:drive|photos)\.(?:google\.com|app\.goo\.gl)$|\.icloud\.com$/.test(hostname)) {
    const file = await openICloud(inst, u, most)
    if (file) return file
    const folder = await filesIn(inst, u)
    if (folder) return fileOf(inst, new URL(oneOf(folder.links)), most)
    if (hostname === 'photos.google.com') return googlePhoto(inst, u)
  }
  if (/(^|\.)dropbox\.com$/.test(hostname)) {
    searchParams.delete('dl')
    searchParams.set('raw', '1')
  }
  // A page there, or a picture dragged from one: a WebP, which no channel takes.
  const giphy =
    /(^|\.)giphy\.com$/.test(hostname) &&
    /^\/(?:(?:gifs|stickers)\/(?:.*-)?|media\/(?:v1\.[^/]+\/)?)?(\w+)(?:\/[^/]*|\.\w+)?$/.exec(
      pathname,
    )
  if (giphy) return open(`https://i.giphy.com/${giphy[1]}.gif`)
  // Nextcloud and Immich are on anyone's server: the path tells.
  const [, before, kind, key, photo] = ON_OWN.exec(pathname) ?? []
  const who = `${kind === 's' ? 'slug' : 'key'}=${key}`
  const immich = async (id: string) => {
    const at = `${u.origin}/api/assets/${id}`
    const res = await open(`${at}/original?${who}`)
    if (!isHeic(res)) return res
    // Of an iPhone photo (HEIC) it has a JPEG too: as large, or its large preview.
    await res.body?.cancel()
    return open(`${at}/thumbnail?size=fullsize&${who}`)
  }
  if (photo) return immich(photo)
  // A free photo: Pexels shows a server no page.
  const pexels =
    /(^|\.)pexels\.com$/.test(hostname) && /\/photo\/(?:[^/]*-)?(\d+)\/?$/.exec(pathname)?.[1]
  if (pexels) return open(`https://images.pexels.com/photos/${pexels}/pexels-photo-${pexels}.jpeg`)
  const res = await open(u.href)
  if (!isPage(res)) return res
  if (!key) {
    if (ONLY_PAGES.test(hostname) || NOT_SHARED.test(hostname)) return res
    const get = (url: string, most: number, cut?: boolean) => fetchPublic(inst, url, most, cut)
    const picture = await pagePicture(get, u.href)
    await res.body?.cancel()
    if (!picture)
      throw new Error('It opens a page, not a file, and the page names no picture of its own.')
    return open(picture)
  }
  const folder = await filesIn(inst, u)
  if (kind === 'share' && !folder) return res
  await res.body?.cancel()
  if (folder) return fileOf(inst, new URL(oneOf(folder.links)), most)
  return open(`${u.origin}${before}/s/${key}/download`)
}

/** The photo or video that is open in an album of Google Photos. */
async function googlePhoto(inst: Instance, u: URL) {
  const { files, at: page } = await googlePhotos(inst, u)
  const at = files.get(/\/photo\/([\w-]+)/.exec(page.pathname)?.[1] ?? '')
  if (!at) throw new Error('Is it shared with anyone who has the link?')
  const open = (as: string) => openPublic(inst, `${at}=${as}`, MAX_UPLOAD)
  const res = await open('d')
  // Of a video this is a picture, named "party.mov.jpg".
  const video = /\.(mp4|mov|m4v|webm|mkv|avi|3gp)\.jpg"?$/i.test(
    res.headers.get('content-disposition') ?? '',
  )
  if (!video && !isHeic(res)) return res
  await res.body?.cancel()
  return open(video ? 'dv' : 's0')
}
