// Shared albums of iCloud, read without an Apple account, as Apple's own pages for them do.
import type { Instance } from '../../core/instance'
import { followPublic, openPublic } from '../../core/public-fetch'
import type { Folder } from './shared-folder'

/** Albums made before iOS 27, when its settings have "Public Website" on. */
const OLD = /^https:\/\/www\.icloud\.com\/sharedalbum\/[^#]*#([\w-]+)(?:;([\w-]+))?/
/** Albums since, and the link that Photos makes for some photos. Behind "#" is one in it: our own. */
const NEW =
  /^https:\/\/(?:photos\.icloud\.com\/shared\/album|share\.icloud\.com\/photos|www\.icloud\.com\/photos\/#(?:\/sc,)?)\/?([\w-]+)[^#]*(?:#([\w-]+))?$/

/** An album. Null for any other link, such as that of one file in it. */
export async function inICloud(inst: Instance, { href }: URL): Promise<Folder | null> {
  const [, old, photo] = OLD.exec(href) ?? []
  if (old) return photo ? null : listOld(inst, old).catch(unread)
  const [, key, asset] = NEW.exec(href) ?? []
  return key && !asset
    ? resolve(inst, key)
        .then((album) => listNew(album, key))
        .catch(unread)
    : null
}

/** One file of an album. */
export async function openICloud(inst: Instance, { href }: URL, most: number) {
  const [, old, photo] = OLD.exec(href) ?? []
  if (photo) return openOld(inst, old, photo, most).catch(unread)
  const [, key, asset] = NEW.exec(href) ?? []
  return asset
    ? resolve(inst, key)
        .then((album) => openNew(album, asset, most))
        .catch(unread)
    : null
}

/** Nobody but Apple knows what its pages will be told tomorrow. */
const unread = (e: unknown) => {
  if (!(e instanceof TypeError)) throw e
  throw new Error('iCloud answered in a way that Wingpost cannot read.', { cause: e })
}
const gone = () => {
  throw new Error('This file is not in the album any more.')
}

const DB = 'database/1/com.apple.photos.cloud/production'

async function ask(inst: Instance, url: string, body: unknown): Promise<any> {
  const headers = { 'content-type': 'application/json' }
  const init = { method: 'POST', headers, body: JSON.stringify(body) }
  const { res } = await followPublic(inst, new URL(url), init)
  return res.json().catch(() => null)
}

/** Each album is on one of many servers, and any other names the right one. */
async function askOld(inst: Instance, token: string, what: string, body: unknown) {
  let host = 'p01-sharedstreams.icloud.com'
  for (let i = 0; i < 3; i++) {
    const said = await ask(inst, `https://${host}/${token}/sharedstreams/${what}`, body)
    if (!said) break
    if (!said['X-Apple-MMe-Host']) return said
    host = said['X-Apple-MMe-Host']
  }
  throw new Error('Is “Public Website” on in the settings of this album?')
}

async function listOld(inst: Instance, token: string): Promise<Folder> {
  const { streamName, photos } = await askOld(inst, token, 'webstream', { streamCtag: null })
  return {
    title: streamName ?? '',
    links: photos.map(
      (p: { photoGuid: string }) => `https://www.icloud.com/sharedalbum/#${token};${p.photoGuid}`,
    ),
  }
}

/** It is there in some sizes, and of a video a picture too: the largest is it. */
async function openOld(inst: Instance, token: string, photo: string, most: number) {
  const { items } = await askOld(inst, token, 'webasseturls', { photoGuids: [photo] })
  let best: Response | undefined
  const size = (r?: Response) => Number(r?.headers.get('content-length') ?? 0)
  for (const { url_location, url_path } of Object.values<Record<string, string>>(items)) {
    const res = await openPublic(inst, `https://${url_location}${url_path}`, most)
    const [less, more] = size(res) > size(best) ? [best, res] : [res, best]
    await less?.body?.cancel()
    best = more
  }
  return best ?? gone()
}

/** What its page may read of an album for 20 minutes. */
async function resolve(inst: Instance, key: string) {
  const [found] =
    (
      await ask(
        inst,
        `https://ckdatabasews.icloud.com/${DB}/public/records/resolve?remapEnums=true&sharing_url_key=${key}`,
        { shortGUIDs: [{ value: key }] },
      )
    )?.results ?? []
  const may = found?.anonymousPublicAccess
  if (!may)
    throw new Error('Is “Anyone with the link” chosen in the sharing options of this album?')
  const q = new URLSearchParams({
    remapEnums: 'true',
    sharing_url_key: key,
    publicAccessAuthToken: may.token,
  })
  return {
    inst,
    zoneID: found.zoneID,
    title: String(found.share?.fields?.['cloudkit.title']?.value ?? ''),
    ask: async (what: string, body: unknown) => {
      const said = await ask(inst, `${may.databasePartition}/${DB}/shared/${what}?${q}`, body)
      if (!said || said.serverErrorCode) throw new Error('iCloud did not show this album.')
      return said
    },
  }
}
type Album = Awaited<ReturnType<typeof resolve>>
type Fields = Record<string, { value: any } | undefined>
type Item = { recordType: string; recordName: string; deleted?: boolean; fields?: Fields }

async function listNew(album: Album, key: string): Promise<Folder> {
  const items: Item[] = []
  let syncToken: string | undefined
  for (let more = true, parts = 0; more; parts++) {
    if (parts === 100) throw new Error('This album is too long. Use one with fewer photos.')
    const zone = { zoneID: album.zoneID, syncToken, resultsLimit: 200, desiredKeys: ['isHidden'] }
    const [part] = (await album.ask('changes/zone', { zones: [zone] })).zones
    if (part.serverErrorCode) throw new Error('iCloud did not show this album.')
    items.push(...part.records)
    more = part.moreComing
    syncToken = part.syncToken
  }
  return {
    title: album.title,
    links: items
      .filter((x) => x.recordType === 'CPLAsset' && !x.deleted && !x.fields?.isHidden?.value)
      .map((x) => `https://photos.icloud.com/shared/album/${key}#${x.recordName}`),
  }
}

/** What iCloud calls the types of files that Media takes. An iPhone's own, HEIC, has a JPEG beside it. */
const PICTURES: Record<string, string> = {
  'public.jpeg': 'jpg',
  'public.png': 'png',
  'com.compuserve.gif': 'gif',
  'org.webmproject.webp': 'webp',
}
const VIDEOS: Record<string, string> = {
  'com.apple.quicktime-movie': 'mov',
  'public.mpeg-4': 'mp4',
}

async function openNew(album: Album, asset: string, most: number) {
  const look = async (recordName: string): Promise<Fields> => {
    const { zoneID } = album
    const { records } = await album.ask('records/lookup', { zoneID, records: [{ recordName }] })
    return records[0]?.fields ?? gone()
  }
  const shown = await look(asset)
  const file = await look(shown.masterRef?.value.recordName)
  const video = String(file.itemType?.value) in VIDEOS
  const types = video ? VIDEOS : PICTURES
  const sizes = video
    ? ['VidFull', 'VidLarge', 'Original', 'VidMed']
    : ['Original', 'JPEGFull', 'JPEGLarge', 'JPEGMed']
  // As it was edited, if it was: that is beside what the album says of it.
  for (const f of [shown, file])
    for (const size of sizes) {
      const url = f[`res${size}Res`]?.value.downloadURL
      const ext = types[f[`res${size}FileType`]?.value]
      if (!url || !ext) continue
      const name = Buffer.from(file.filenameEnc?.value ?? '', 'base64').toString()
      const as = `${name.replace(/\.\w+$/, '') || 'photo'}.${ext}`
      return openPublic(album.inst, url.replace('${f}', encodeURIComponent(as)), most)
    }
  throw new Error('It is of a type that Wingpost cannot take.')
}
