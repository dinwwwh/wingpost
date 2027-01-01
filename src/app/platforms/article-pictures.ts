import { errMsg } from '../../core/errors'
import { article, attribute, PLAIN } from './article'
import { articleWords } from './count'
import { smaller } from './link-card'
import { type Media, type MediaFile, type PlatformCtx, uploadEach } from './types'

/** What sending one takes of a file. */
export type PictureFile = Pick<
  MediaFile,
  'name' | 'kind' | 'mime' | 'size' | 'alt' | 'file' | 'width' | 'height'
>

/**
 * Sends the pictures that the words of an article name by their address, for a place that shows only
 * its own: `sent` is what it has now, by address. One that cannot be sent is left to be a link.
 * `opens`: the one that the article begins with, which can be its cover.
 */
export async function sendPictures<T>(
  ctx: PlatformCtx,
  words: string,
  { imageTypes, maxImageBytes }: Pick<Media, 'imageTypes' | 'maxImageBytes'>,
  most: number,
  send: (m: PictureFile) => Promise<T>,
) {
  const html = article(articleWords(words).body, PLAIN)
  const pictures = Array.from(html.matchAll(/<img [^>]*>/g), ([tag]) => ({
    url: attribute(tag, 'src'),
    alt: attribute(tag, 'alt'),
  }))
  const sent = new Map<string, T>()
  const byUrl = new Map(pictures.map((p) => [p.url, p]))
  await uploadEach([...byUrl.values()].slice(0, most), async ({ url, alt }) => {
    try {
      const got: Blob = await ctx.fetchPublic(url, 10_000_000)
      const type = got.type.split(';')[0]
      const fits =
        (!imageTypes || imageTypes.includes(type)) && got.size <= (maxImageBytes ?? Infinity)
      const file = fits ? got : await smaller(got)
      if (!file) throw new Error('It is no picture.')
      const size = await new Bun.Image(await file.bytes()).metadata().catch(() => null)
      const name = decodeURIComponent(new URL(url).pathname.split('/').at(-1)!)
      const mime = fits ? type : 'image/jpeg'
      const { width, height } = size ?? {}
      const m = { name, kind: 'image' as const, mime, size: file.size, alt, file, width, height }
      sent.set(url, await send(m))
    } catch (e) {
      ctx.log(`Article: ${url} stays a link`, errMsg(e))
    }
  })
  const opens = /^(?:<p>|<a [^>]*>)+<img /.test(html) ? pictures[0].url : ''
  return { sent, opens: sent.has(opens) ? opens : undefined }
}
