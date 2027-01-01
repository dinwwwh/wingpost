import { asLength } from '../../core/words'
import { letters } from '../platforms/count'
import { COPY_SIDE, type Media, type Platform, SEE_THROUGH } from '../platforms/types'
import type { media } from '../schema'
import { maxPixels, shrinks, tooLarge } from './media'

type File = Pick<
  typeof media.$inferSelect,
  | 'name'
  | 'kind'
  | 'mime'
  | 'size'
  | 'alt'
  | 'width'
  | 'height'
  | 'seconds'
  | 'seeThrough'
  | 'hevc'
  | 'cover'
  | 'coverPhoto'
>

/** 10_000_000 -> 10, in MB with at most one decimal. */
const mb = (bytes: number) => +(bytes / 1_000_000).toFixed(1)

/** '4:5' -> 0.8, width over height. */
const shape = (s: string) => {
  const [w, h] = s.split(':').map(Number)
  return w / h
}

/** video/mp4 -> MP4, video/quicktime -> MOV. */
const typeName = (mime: string) =>
  ({ 'video/quicktime': 'MOV', 'image/jpeg': 'JPEG', 'image/webp': 'WebP' })[mime] ??
  mime.split('/')[1].toUpperCase()

/** "A", "A or B", "A, B or C". */
const orList = (xs: string[]) =>
  xs.length > 1 ? `${xs.slice(0, -1).join(', ')} or ${xs.at(-1)}` : xs[0]

/** Why these files cannot go out in one post on the channel `name`, which takes `takes`. */
export function fileProblems(
  name: string,
  p: Platform,
  takes: Media,
  media: File[],
  as: 'story' | 'carousel' | undefined,
  ai: boolean,
): string[] {
  const out: string[] = []
  const vids = media.filter((m) => m.kind === 'video').length
  if (as === 'story' && p.ai === 'no photo stories' && vids < media.length && ai)
    out.push(
      `${name} has no “made with AI” label for a photo story. Take it off, or turn off Made with AI.`,
    )
  if (p.ai === 'videos' && vids < media.length && ai)
    out.push(
      `${name} takes the “made with AI” label only for a video. Leave the photos out there and post them in its app, or turn off Made with AI.`,
    )
  if (vids && takes.noVideo) out.push(`${name} ${takes.noVideo}`)
  else if (vids > 1 && !takes.mixed) out.push(`${name} takes one video in a post.`)
  else if (vids && media.length > 1 && !takes.mixed)
    out.push(`${name} takes one video on its own, with no images.`)
  else if (takes.gifAlone && media.length > 1 && media.some((m) => m.mime === 'image/gif'))
    out.push(`${name} takes one GIF on its own, with no other files.`)
  if (!takes.maxImages) {
    if (media.length && !vids) out.push(`${name} takes a video, not photos.`)
  } else if (takes.mixed ? media.length > takes.maxImages : media.length - vids > takes.maxImages)
    out.push(
      `${name} takes ${
        as === 'story' && takes.maxImages === 1
          ? 'one photo or video in a story'
          : `at most ${takes.maxImages} ${takes.mixed ? 'photos and videos' : 'images'}`
      }.`,
    )
  // A photo that is too big, or of a type the channel does not show, goes out as a JPEG copy,
  // where the file is sent itself or a JPEG copy is.
  const copies = (m: File) =>
    m.kind === 'image' && shrinks(m.mime) && (!takes.byUrl || !!takes.jpeg)
  // A photo that goes out smaller counts at its smaller size.
  const total = media.reduce(
    (n, m) =>
      n + (copies(m) && takes.maxImageBytes ? Math.min(m.size, takes.maxImageBytes) : m.size),
    0,
  )
  // One file is told of by itself.
  if (media.length > 1 && takes.maxTotalBytes && total > takes.maxTotalBytes)
    out.push(
      `These files are ${mb(total)} MB together; ${name} takes ${mb(takes.maxTotalBytes)} MB in one post.`,
    )
  for (const m of media) {
    const copy = copies(m)
    const types = m.kind === 'video' ? takes.videoTypes : takes.imageTypes
    const wrongType = !!types && !types.includes(m.mime) && !copy
    if (wrongType)
      out.push(
        as === 'carousel' && p.carousel
          ? `${m.name} is a GIF, which a carousel on ${name} cannot show.`
          : `${m.name}: ${name} takes only ${orList(types.map(typeName))} ${m.kind}s.`,
      )
    const max =
      m.kind === 'video'
        ? takes.maxVideoBytes
        : (m.mime === 'image/gif' && takes.maxGifBytes) || takes.maxImageBytes
    // A file that cannot go at all is not also too big.
    if (max && m.size > max && !copy && !wrongType)
      out.push(`${m.name} is larger than ${mb(max)} MB, the ${name} limit.`)
    const big = tooLarge(m, takes)
    const [w, h] = takes.minPhoto ?? [0, 0]
    if (m.kind === 'image' && ((m.width ?? w) < w || (m.height ?? h) < h))
      out.push(
        `${m.name} is ${m.width} × ${m.height} pixels; ${name} takes images from ${w} × ${h} up.`,
      )
    // A photo goes smaller; a GIF or a video cannot.
    const most = maxPixels(m, takes)
    if (most && (m.width ?? 0) * (m.height ?? 0) > most && !copy)
      out.push(
        `${m.name} is ${m.width} × ${m.height} pixels; ${name} takes ${m.kind === 'video' ? 'videos' : m.mime === 'image/gif' ? 'GIFs' : 'images'} up to ${+(most / 1_000_000).toFixed(1)} megapixels.`,
      )
    const asJpeg = takes.byUrl
      ? !!takes.jpeg
      : (!!types && !types.includes(m.mime)) || (!!max && m.size > max) || big
    // A JPEG copy has no see-through parts: they would show black.
    if (copy && m.seeThrough && asJpeg)
      out.push(
        `${m.name} ${SEE_THROUGH}, which would show black on ${name}. Save it with a background first.`,
      )
    if (m.hevc && takes.noHevc)
      out.push(
        `${m.name} is in HEVC, as iPhones and Macs film, which ${name} does not take. Save it again as MP4 (H.264).`,
      )
    if (takes.needsCover && m.kind === 'video' && m.cover == null && !m.coverPhoto)
      out.push(`${m.name} has no cover, and ${name} needs one. Open it in Media and pick it.`)
    const alt = letters(m.alt ?? '')
    const sendsAlt = m.kind === 'image' || takes.videoAlt !== false
    if (takes.maxAlt && sendsAlt && alt > takes.maxAlt)
      out.push(
        `${m.name}: its alt text is ${alt.toLocaleString('en-US')} characters; ${name} takes up to ${takes.maxAlt.toLocaleString('en-US')}.`,
      )
    const longest =
      m.kind === 'video' &&
      ((media.length > 1 && takes.maxMixedVideoSeconds) || takes.maxVideoSeconds)
    if (longest && m.seconds && m.seconds > longest)
      out.push(
        `${m.name} is ${asLength(m.seconds)} long; ${name} takes videos up to ${asLength(longest)}${longest === takes.maxMixedVideoSeconds ? ' with other files' : ''}.${takes.longVideos ? ` ${takes.longVideos}` : ''}`,
      )
    const shortest = m.kind === 'video' && takes.minVideoSeconds
    if (shortest && m.seconds != null && m.seconds < shortest)
      out.push(
        `${m.name} is ${Math.floor(m.seconds * 10) / 10} s long; ${name} takes videos of ${shortest} s or more.`,
      )
    const [narrowest, widest] = takes.aspect ?? []
    // A GIF goes as an animation (Telegram), not a photo: the photo shape rule is not its.
    const ratio =
      m.kind === 'image' && m.mime !== 'image/gif' && m.width && m.height ? m.width / m.height : 1
    // A pixel more or less from cropping is fine.
    if (narrowest && ratio < shape(narrowest) * 0.998)
      out.push(
        `${m.name} is too tall for ${name}, which takes photos up to ${narrowest}. Crop it first.`,
      )
    if (widest && ratio > shape(widest) * 1.002)
      out.push(
        `${m.name} is too wide for ${name}, which takes photos up to ${widest}. Crop it first.`,
      )
  }
  return out
}

/**
 * Whether a channel that refuses this video or GIF takes a copy of it as a video, smaller and in MP4
 * (H.264), and the `seconds` it has to be cut to when it is too long. `still`: it takes the GIF too,
 * which then does not move.
 */
export function copyHelps(p: Platform, takes: Media, m: File, as?: 'story' | 'carousel') {
  if (m.kind !== 'video' && m.mime !== 'image/gif') return null
  const small = Math.min(1, COPY_SIDE / Math.max(m.width ?? 0, m.height ?? 0, 1))
  const longest = takes.maxVideoSeconds
  const seconds = longest && (m.seconds ?? 0) > longest ? longest : null
  const copy = {
    ...m,
    kind: 'video' as const,
    mime: 'video/mp4',
    hevc: false,
    size: Math.min(m.size, takes.maxVideoBytes ?? m.size),
    width: m.width && m.width * small,
    height: m.height && m.height * small,
    seconds: seconds ?? m.seconds,
  }
  const [now, then] = [m, copy].map((x) => fileProblems('', p, takes, [x], as, false).length)
  const still = !now && m.mime === 'image/gif' && !!takes.stillGifs
  return (now || still) && !then ? { seconds, still } : null
}
