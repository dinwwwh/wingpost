import type { Instance } from '../../core/instance'
import { fetchPublic, openPublic } from '../../core/public-fetch'
import { MAX_UPLOAD } from '../platforms/count'
import { pagePicture } from '../platforms/link-card'

const SEVERAL = 'It holds several files. Open the one you want there, and use its address.'
const typeOf = (res: Response) => res.headers.get('content-type') ?? ''
const isPage = (res: Response) => /^text\/html/i.test(typeOf(res))
const ONLY_PAGES = /(^|\.)(1drv\.ms|onedrive\.live\.com|sharepoint\.com|icloud\.com)$/
/** Where the page of a file that is not shared has only the site's own logo. */
const NOT_SHARED = /(^|\.)(google|dropbox|giphy)\.com$/
const isHeic = (res: Response) => /^image\/hei[cf]/i.test(typeOf(res))

/**
 * A file someone gave the link of. The share links of Google Drive, Google Photos, Dropbox, Giphy,
 * Nextcloud and Immich open a page: this asks for its file. Of any other page, the picture it shows
 * of itself.
 */
export async function openLink(inst: Instance, url: string, most = MAX_UPLOAD) {
  const u = new URL(url)
  const res = await fileOf(inst, u, most)
  if (isPage(res))
    throw new Error(
      ONLY_PAGES.test(u.hostname)
        ? 'OneDrive and iCloud links open only a page. Download the file there, then add it here.'
        : 'It opens a page, not a file. Is it shared with anyone who has the link?',
    )
  return res
}

async function fileOf(inst: Instance, u: URL, most: number): Promise<Response> {
  const open = (url: string) => openPublic(inst, url, most)
  const { hostname, pathname, searchParams } = u
  if (hostname === 'drive.google.com') {
    const id = /^\/file\/d\/([^/]+)/.exec(pathname)?.[1] ?? searchParams.get('id')
    if (id)
      return open(
        `https://drive.usercontent.google.com/download?export=download&confirm=t&id=${id}`,
      )
  }
  if (['photos.app.goo.gl', 'photos.google.com'].includes(hostname)) return googlePhoto(inst, u)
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
  const [, folder, kind, key, photo] =
    /^(.*)\/(s|share)\/([\w-]+)(?:\/photos\/([\da-f-]{36}))?\/?$/.exec(pathname) ?? []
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
  const shared: { assets?: { id: string }[] } | null = await openPublic(
    inst,
    `${u.origin}/api/shared-links/me?${who}`,
    10_000_000,
  )
    .then((r) => r.json())
    .catch(() => null)
  const files = shared?.assets
  if (files && files.length !== 1) throw new Error(SEVERAL)
  if (!files && kind === 'share') return res
  await res.body?.cancel()
  return files ? immich(files[0].id) : open(`${u.origin}${folder}/s/${key}/download`)
}

/** The photo or video of a Google Photos link. Its page names the address of each one it shows. */
async function googlePhoto(inst: Instance, u: URL) {
  const page = await fetchPublic(inst, u.href, 10_000_000)
  const files = new Map(
    [
      ...(await page.text()).matchAll(
        /"(AF1Qip[\w-]+)",\["(https:\/\/lh3\.googleusercontent\.com\/pw\/[\w-]+)"/g,
      ),
    ].map(([, id, at]) => [id, at]),
  )
  const opened = /\/photo\/([\w-]+)/.exec(new URL(page.url).pathname)?.[1]
  const at = opened ? files.get(opened) : files.size === 1 && [...files.values()][0]
  if (!at) throw new Error(files.size ? SEVERAL : 'Is it shared with anyone who has the link?')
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
