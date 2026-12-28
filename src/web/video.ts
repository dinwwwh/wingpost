import type * as Mediabunny from 'mediabunny'

import { dependencies } from '../../package.json'
import { COPY_SIDE } from '../app/platforms/types'
import { url } from './lib'

/** Older browsers cannot make a video, and the others only over https (or on localhost). */
export const canMakeVideos = () => 'VideoEncoder' in window

/** Bits for each second: as many as a video needs, and too few to look at. */
const GOOD = 6_000_000
const POOR = 300_000
const LEAST = 100_000

/** Mediabunny is large, so it is loaded when the first video is made. */
async function mediabunny(): Promise<typeof Mediabunny> {
  const at = `assets/mediabunny-${dependencies.mediabunny}/mediabunny.min.mjs`
  const lib = new URL(at, document.baseURI).href
  // As in pdf.ts: a browser may keep an import that failed.
  await fetch(lib)
  return import(lib)
}

/** As much as a browser holds in memory. */
const MOST = 500_000_000

/**
 * A copy of a video as MP4 (H.264), of at most `most` bytes, or of the part between two seconds. The browser makes it: nothing on the
 * server reads video.
 */
export async function copyOf(
  m: { name: string; path?: string },
  { most = MOST, from = 0, to }: { most?: number; from?: number; to?: number },
  signal: AbortSignal,
  done: (part: number) => void,
): Promise<Blob> {
  const mb = await mediabunny()
  const input = new mb.Input({
    formats: mb.ALL_FORMATS,
    source: new mb.UrlSource(new URL(url(m.path!), document.baseURI)),
  })
  try {
    const video = (await input.canRead()) && (await input.getPrimaryVideoTrack())
    if (!video || !(await video.canDecode()))
      throw new Error(
        `This browser cannot read ${m.name}. Open Wingpost in Safari or Chrome, or save the video again as MP4 (H.264).`,
      )
    const whole = await input.computeDuration()
    const seconds = Math.min(to ?? whole, whole) - from
    const audio = await input.getPrimaryAudioTrack()
    const sound = audio ? (await audio.computePacketStats(500)).averageBitrate : 0
    const [w, h] = [await video.getDisplayWidth(), await video.getDisplayHeight()]
    const hdr = await video.hasHighDynamicRange()
    // HEVC does with half of what H.264 needs. More than that adds nothing, but of a picture that
    // stands still that is next to nothing, which Firefox cannot make.
    const { averageBitrate } = await video.computePacketStats(500)
    const enough = Math.max(LEAST, Math.min(GOOD, 2 * averageBitrate))
    // What there is room for.
    let bits = (most * 0.92 * 8) / seconds - sound
    let longest = Math.max(w, h)
    // Only its end is cut off: the rest stays as it was filmed.
    let asIs = to !== undefined && !from && (await video.getCodec()) === 'avc'
    for (let tries = 1; ; tries++) {
      if (bits < POOR)
        throw new Error(
          `${m.name} is too long for a copy of ${Math.floor(most / 1_000_000)} MB. Cut it shorter.`,
        )
      longest = Math.min(longest, bits > 2_500_000 ? COPY_SIDE : bits > 1_000_000 ? 1280 : 854)
      const small = longest / Math.max(w, h)
      const [width, height] = [w, h].map((n) => Math.round((n * small) / 2) * 2)
      const canvas = new OffscreenCanvas(width, height)
      const target = new mb.BufferTarget()
      const making = await mb.Conversion.init({
        input,
        output: new mb.Output({ format: new mb.Mp4OutputFormat(), target }),
        tracks: 'primary',
        trim: to === undefined ? undefined : { start: from, end: from + seconds },
        video: asIs
          ? {}
          : {
              codec: 'avc',
              width,
              height,
              fit: 'fill',
              quality: new mb.Quality({ bitrate: Math.floor(Math.min(bits, enough)) }),
              forceTranscode: true,
              // An iPhone films in HDR, which H.264 lacks: a canvas turns it into ordinary colours.
              process: hdr
                ? (frame) => {
                    frame.draw(canvas.getContext('2d')!, 0, 0, width, height)
                    return canvas
                  }
                : undefined,
            },
        // Every phone and camera records AAC, which is copied as it is.
        audio: { codec: 'aac' },
        // Where it was filmed stays here.
        tags: {},
        showWarnings: false,
      })
      if (making.discardedTracks.length)
        throw new Error(
          `This browser cannot make a copy of ${m.name}. Open Wingpost in Safari or Chrome, or save the video again as MP4 (H.264).`,
        )
      making.onProgress = done
      const stop = () => void making.cancel()
      signal.addEventListener('abort', stop)
      signal.throwIfAborted()
      await making.execute().finally(() => signal.removeEventListener('abort', stop))
      const size = target.buffer!.byteLength
      if (size <= most) return new Blob([target.buffer!])
      if (asIs) {
        asIs = false
        continue
      }
      if (tries >= 3)
        throw new Error(`${m.name} did not get small enough. Save a smaller copy of it yourself.`)
      // Some encoders use more than they were given: once more, with less.
      bits = Math.min(bits, enough) * (most / size) * 0.85
      longest *= 0.75
    }
  } finally {
    input.dispose()
  }
}

export const isMkv = (f: File) => f.type === 'video/x-matroska' || /\.mkv$/i.test(f.name)

/** An MKV, as OBS records, as MP4. What is H.264 and AAC in it stays as it is, so that takes a moment. */
export async function mkvAsMp4(f: File, signal: AbortSignal): Promise<Blob> {
  const say = 'Save it as MP4 first (in OBS: File › Remux Recordings).'
  if (f.size > MOST) throw new Error(`${f.name} is too large to turn into an MP4 here. ${say}`)
  const mb = await mediabunny()
  const input = new mb.Input({ formats: mb.ALL_FORMATS, source: new mb.BlobSource(f) })
  const unread = new Error(`This browser cannot read ${f.name}. ${say}`)
  try {
    if (!(await input.canRead())) throw unread
    const target = new mb.BufferTarget()
    const making = await mb.Conversion.init({
      input,
      output: new mb.Output({ format: new mb.Mp4OutputFormat(), target }),
      tracks: 'primary',
      video: { codec: 'avc' },
      audio: { codec: 'aac' },
      showWarnings: false,
    })
    if (!making.isValid || making.discardedTracks.length) throw unread
    const stop = () => void making.cancel()
    signal.addEventListener('abort', stop)
    signal.throwIfAborted()
    await making.execute().finally(() => signal.removeEventListener('abort', stop))
    return new Blob([target.buffer!])
  } finally {
    input.dispose()
  }
}

/** Instagram takes no shorter video. */
const SHORTEST = 3

/** A GIF or a WebP that moves as MP4 (H.264), played as often as it takes to be long enough. */
export async function movingAsVideo(
  picture: Blob,
  signal: AbortSignal,
  done = (_part: number) => {},
): Promise<Blob> {
  const mb = await mediabunny()
  const gif = new ImageDecoder({ data: await picture.arrayBuffer(), type: picture.type })
  try {
    await Promise.all([gif.completed, gif.tracks.ready])
    const frames = gif.tracks.selectedTrack!.frameCount
    const first = (await gif.decode()).image
    const small = Math.min(1, COPY_SIDE / Math.max(first.displayWidth, first.displayHeight))
    // H.264 takes even sizes only.
    const even = (n: number) => Math.max(1, Math.round((n * small) / 2)) * 2
    const canvas = new OffscreenCanvas(even(first.displayWidth), even(first.displayHeight))
    first.close()
    const on = canvas.getContext('2d')!
    const target = new mb.BufferTarget()
    const output = new mb.Output({ format: new mb.Mp4OutputFormat(), target })
    const film = new mb.CanvasSource(canvas, {
      codec: 'avc',
      quality: new mb.Quality({ bitrate: GOOD }),
    })
    output.addVideoTrack(film)
    await output.start()
    let at = 0
    do {
      for (let i = 0; i < frames; i++) {
        signal.throwIfAborted()
        const { image } = await gif.decode({ frameIndex: i })
        // A video has no see-through parts.
        on.fillStyle = '#fff'
        on.fillRect(0, 0, canvas.width, canvas.height)
        on.drawImage(image, 0, 0, canvas.width, canvas.height)
        // As browsers do with one that says to hurry.
        const seconds = (image.duration ?? 0) > 10_000 ? image.duration! / 1_000_000 : 0.1
        image.close()
        await film.add(at, seconds)
        at += seconds
        done((i + 1) / frames)
      }
    } while (at < SHORTEST)
    await output.finalize()
    return new Blob([target.buffer!])
  } finally {
    gif.close()
  }
}
