import type * as Mediabunny from 'mediabunny'
import { GifReader } from 'omggif'

import { dependencies } from '../../package.json'
import { COPY_SIDE } from '../app/platforms/types'
import { url } from './lib'

/** Older browsers cannot make a video, and the others only over https (or on localhost). */
export const canMakeVideos = () => 'VideoEncoder' in window

/** Bits for each second: as many as a video needs, and too few to look at. */
const GOOD = 6_000_000
const POOR = 300_000
const LEAST = 100_000

type Lib = typeof Mediabunny
/** Mediabunny is large, so it is loaded when the first video is made. */
async function mediabunny(): Promise<Lib> {
  const at = `assets/mediabunny-${dependencies.mediabunny}/mediabunny.min.mjs`
  const lib = new URL(at, document.baseURI).href
  // As in pdf.ts: a browser may keep an import that failed.
  await fetch(lib)
  return import(lib)
}

/** As much as a browser holds in memory. */
const MOST = 500_000_000

/** A new video of this size, and the canvas it is filmed from. Firefox on some systems makes no H.264. */
async function newFilm(mb: Lib, canvas: OffscreenCanvas, bitrate: number, frameRate?: number) {
  if (!(await mb.canEncodeVideo('avc', { width: canvas.width, height: canvas.height })))
    throw new Error('This browser cannot make a video. Open Wingpost in Safari or Chrome.')
  const target = new mb.BufferTarget()
  const output = new mb.Output({ format: new mb.Mp4OutputFormat(), target })
  const film = new mb.CanvasSource(canvas, { codec: 'avc', quality: new mb.Quality({ bitrate }) })
  output.addVideoTrack(film, { frameRate })
  return { output, film, made: () => new Blob([target.buffer!]) }
}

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

export const isRecording = (f: File) => f.type === 'video/x-matroska' || /\.(mkv|ts)$/i.test(f.name)

/** An MKV or a TS, as OBS records, as MP4. What is H.264 and AAC in it stays as it is, so that takes a moment. */
export async function recordingAsMp4(f: File, signal: AbortSignal): Promise<Blob> {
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
  } catch (e) {
    throw signal.aborted ? e : unread
  } finally {
    input.dispose()
  }
}

/** Instagram takes no shorter video. */
const SHORTEST = 3

/** The pictures of a GIF or a WebP that moves, for browsers that read them. */
async function framesOf(picture: Blob) {
  const file = new ImageDecoder({ data: await picture.arrayBuffer(), type: picture.type })
  await Promise.all([file.completed, file.tracks.ready])
  const { image } = await file.decode()
  const [width, height] = [image.displayWidth, image.displayHeight]
  image.close()
  return {
    width,
    height,
    count: file.tracks.selectedTrack!.frameCount,
    /** Draws picture `i`, and says how many seconds it shows. */
    async draw(i: number, on: OffscreenCanvasRenderingContext2D) {
      const { image } = await file.decode({ frameIndex: i })
      on.drawImage(image, 0, 0, on.canvas.width, on.canvas.height)
      image.close()
      return (image.duration ?? 0) / 1_000_000
    },
    close: () => file.close(),
  }
}

/** The same of a GIF, for Safari before 27.3. Each picture only says what changes. */
async function framesOfGif(picture: Blob): ReturnType<typeof framesOf> {
  const gif = new GifReader(new Uint8Array(await picture.arrayBuffer()))
  const { width, height } = gif
  const seen = new ImageData(width, height)
  const canvas = new OffscreenCanvas(width, height)
  // What the picture before leaves behind.
  let after = () => {}
  return {
    width,
    height,
    count: gif.numFrames(),
    async draw(i, on) {
      after()
      if (!i) seen.data.fill(0)
      const { x, y, width: w, height: h, disposal, delay } = gif.frameInfo(i)
      const before = disposal === 3 ? seen.data.slice() : undefined
      after = () => {
        if (before) seen.data.set(before)
        if (disposal === 2)
          for (let row = y; row < y + h; row++)
            seen.data.fill(0, 4 * (row * width + x), 4 * (row * width + x + w))
      }
      gif.decodeAndBlitFrameRGBA(i, seen.data)
      canvas.getContext('2d')!.putImageData(seen, 0, 0)
      on.drawImage(canvas, 0, 0, on.canvas.width, on.canvas.height)
      return delay / 100
    },
    close() {},
  }
}

/** A GIF or a WebP that moves as MP4 (H.264), played as often as it takes to be long enough. */
export async function movingAsVideo(
  picture: Blob,
  signal: AbortSignal,
  done = (_part: number) => {},
): Promise<Blob> {
  const mb = await mediabunny()
  const frames = await ('ImageDecoder' in window ? framesOf : framesOfGif)(picture)
  try {
    const small = Math.min(1, COPY_SIDE / Math.max(frames.width, frames.height))
    // H.264 takes even sizes only.
    const even = (n: number) => Math.max(1, Math.round((n * small) / 2)) * 2
    const canvas = new OffscreenCanvas(even(frames.width), even(frames.height))
    const on = canvas.getContext('2d')!
    const { output, film, made } = await newFilm(mb, canvas, GOOD)
    await output.start()
    let at = 0
    do {
      for (let i = 0; i < frames.count; i++) {
        signal.throwIfAborted()
        // A video has no see-through parts.
        on.fillStyle = '#fff'
        on.fillRect(0, 0, canvas.width, canvas.height)
        const said = await frames.draw(i, on)
        // As browsers do with one that says to hurry.
        const seconds = said > 0.01 ? said : 0.1
        await film.add(at, seconds)
        at += seconds
        done((i + 1) / frames.count)
      }
    } while (at < SHORTEST)
    await output.finalize()
    return made()
  } finally {
    frames.close()
  }
}

export const isSound = (f: File) =>
  f.type.startsWith('audio/') || /\.(mp3|m4a|wav|aac|flac|ogg|opus)$/i.test(f.name)

/** The side of its picture, the bars its sound wave has, and the pictures each second has. */
const [SIDE, BARS, FPS] = [1080, 60, 25]

/** The sound of a voice memo or a song, to go into an MP4. */
async function soundOf(mb: Lib, f: File) {
  if (f.size > MOST) throw new Error(`${f.name} is too large to turn into a video here.`)
  const input = new mb.Input({ formats: mb.ALL_FORMATS, source: new mb.BlobSource(f) })
  try {
    const track =
      (await input.canRead()) &&
      (await input.getPrimaryAudioTrack().catch(() => {
        throw new Error(`${f.name} is damaged, or not all of it is there. Save it again.`)
      }))
    // AAC goes in as it is. Not every browser can make it of something else.
    const asIs = track && (await track.getCodec()) === 'aac'
    const unread = new Error(
      isSecureContext
        ? `This browser cannot turn ${f.name} into a video. Save it as M4A (AAC) first, or open Wingpost in Safari or Chrome on a Mac or Windows PC.`
        : `Your browser can turn ${f.name} into a video only with Wingpost open over https.`,
    )
    if (!canMakeVideos() || !track || !(asIs || (await mb.canEncodeAudio('aac')))) throw unread
    // Decoded whole, more kinds of sound can be read. An hour of it would not fit on a phone.
    const whole = (await input.computeDuration()) < 600
    // To draw it, a little of the sound is enough.
    const sound = await new OfflineAudioContext(1, 1, whole && !asIs ? 48000 : 8000)
      .decodeAudioData(await f.arrayBuffer())
      .catch(() => {
        throw unread
      })
    return {
      input,
      sound,
      /** Adds its track, and returns what fills it once the output has started. */
      track(output: Mediabunny.Output) {
        if (asIs) {
          const audio = new mb.EncodedAudioPacketSource('aac')
          output.addAudioTrack(audio)
          return async () => {
            const meta = { decoderConfig: (await track.getDecoderConfig())! }
            for await (const packet of new mb.EncodedPacketSink(track).packets())
              await audio.add(packet, meta)
          }
        }
        const audio = new mb.AudioBufferSource({ codec: 'aac', bitrate: 128_000 })
        output.addAudioTrack(audio)
        return async () => {
          if (whole) await audio.add(sound)
          else
            for await (const { buffer } of new mb.AudioBufferSink(track).buffers())
              await audio.add(buffer)
        }
      },
    }
  } catch (e) {
    input.dispose()
    throw e
  }
}

/** An MP4 (H.264) of what is drawn at each moment, with the sound under it. */
async function filmOf(
  mb: Lib,
  canvas: OffscreenCanvas,
  seconds: number,
  draw: (at: number) => unknown,
  signal: AbortSignal,
  done: (part: number) => void,
  { bitrate = GOOD, sound }: { bitrate?: number; sound?: Awaited<ReturnType<typeof soundOf>> } = {},
) {
  const { output, film, made } = await newFilm(mb, canvas, bitrate, FPS)
  const fill = sound?.track(output)
  await output.start()
  await fill?.()
  const frames = Math.max(1, Math.floor(seconds * FPS))
  for (let i = 0; i < frames; i++) {
    signal.throwIfAborted()
    await draw(i / FPS)
    await film.add(i / FPS, 1 / FPS)
    done(i / frames)
  }
  await output.finalize()
  return made()
}

/**
 * A voice memo or a song as MP4, as most platforms take no sound alone: with the picture it carries, as
 * podcasts do, or else its sound wave. What has played turns orange.
 */
export async function soundAsVideo(
  f: File,
  signal: AbortSignal,
  done: (part: number) => void,
): Promise<Blob> {
  const mb = await mediabunny()
  const its = await soundOf(mb, f)
  const { input, sound } = its
  try {
    const cover = (await input.getMetadataTags()).images?.[0]
    const picture =
      cover && (await createImageBitmap(new Blob([cover.data as BlobPart])).catch(() => null))
    const canvas = new OffscreenCanvas(SIDE, SIDE)
    const on = canvas.getContext('2d')!
    const wave = sound.getChannelData(0)
    const each = Math.ceil(wave.length / BARS)
    const bars = Array.from({ length: BARS }, (_, i) =>
      wave.subarray(i * each, (i + 1) * each).reduce((most, x) => Math.max(most, Math.abs(x)), 0),
    )
    const loudest = Math.max(...bars) || 1
    const draw = (at: number) => {
      const played = at / sound.duration
      on.fillStyle = '#1c1a17'
      on.fillRect(0, 0, SIDE, SIDE)
      if (picture) {
        const by = SIDE / Math.min(picture.width, picture.height)
        const [w, h] = [picture.width * by, picture.height * by]
        on.drawImage(picture, (SIDE - w) / 2, (SIDE - h) / 2, w, h)
        on.fillStyle = '#c2410c'
        on.fillRect(0, SIDE - 12, SIDE * played, 12)
        return
      }
      const step = (SIDE * 0.8) / BARS
      for (const [i, loud] of bars.entries()) {
        const h = Math.max(6, (loud / loudest) * SIDE * 0.4)
        on.fillStyle = i < played * BARS ? '#c2410c' : '#faf7f2'
        on.fillRect(SIDE * 0.1 + i * step, (SIDE - h) / 2, step * 0.6, h)
      }
    }
    const how = { bitrate: 1_000_000, sound: its }
    return await filmOf(mb, canvas, sound.duration, draw, signal, done, how)
  } finally {
    input.dispose()
  }
}

/** Draws a whole photo, on a blurred one of it where it leaves room. */
export function drawWhole(
  on: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D,
  photo: HTMLImageElement,
) {
  const { width: w, height: h } = on.canvas
  const { naturalWidth: pw, naturalHeight: ph } = photo
  const put = (to: typeof on, by: number) => {
    const { width, height } = to.canvas
    to.drawImage(photo, (width - pw * by) / 2, (height - ph * by) / 2, pw * by, ph * by)
  }
  const fit = Math.min(w / pw, h / ph)
  // Drawn very small, then large again: Safari has no blur of its own here.
  const small = new OffscreenCanvas(Math.ceil(w / 60), Math.ceil(h / 60))
  put(small.getContext('2d')!, Math.max(small.width / pw, small.height / ph))
  on.imageSmoothingQuality = 'high'
  on.fillStyle = '#fff'
  on.fillRect(0, 0, w, h)
  on.drawImage(small, 0, 0, w, h)
  on.fillStyle = 'rgb(0 0 0 / 25%)'
  on.fillRect(0, 0, w, h)
  // A photo with see-through parts stands on white.
  on.fillStyle = '#fff'
  on.fillRect((w - pw * fit) / 2, (h - ph * fit) / 2, pw * fit, ph * fit)
  put(on, fit)
}

/** How long one photo turns into the next, in seconds. */
const FADE = 0.4

/** From this second on, this photo shows. */
export type Turn = { photo: number; at: number }

/**
 * Photos one after another as MP4: each for some `seconds`, or as long as the `sound` under them
 * lasts. With `turns`, they change as those say.
 */
export async function photosAsVideo(
  photos: { load: () => Promise<HTMLImageElement> }[],
  {
    width,
    height,
    seconds,
    sound,
    turns,
  }: { width: number; height: number; seconds: number; sound?: File; turns?: Turn[] },
  signal: AbortSignal,
  done: (part: number) => void,
): Promise<Blob> {
  const mb = await mediabunny()
  const its = sound && (await soundOf(mb, sound))
  try {
    const total = its ? its.sound.duration : seconds * photos.length
    const shows =
      turns ?? photos.map((_, photo) => ({ photo, at: (photo * total) / photos.length }))
    const canvas = new OffscreenCanvas(width, height)
    const on = canvas.getContext('2d')!
    const slides = [0, 1].map(() => ({ of: -1, canvas: new OffscreenCanvas(width, height) }))
    // Only two are in memory: the one that shows, and the next.
    const slide = async (i: number) => {
      const s = slides[i % 2]
      if (s.of !== i) {
        drawWhole(s.canvas.getContext('2d')!, await photos[shows[i].photo].load())
        s.of = i
      }
      return s.canvas
    }
    const draw = async (at: number) => {
      const i = shows.findLastIndex((x) => x.at <= at)
      on.drawImage(await slide(i), 0, 0)
      const over = i + 1 < shows.length ? (at - shows[i + 1].at + FADE) / FADE : 0
      if (over <= 0) return
      on.globalAlpha = over
      on.drawImage(await slide(i + 1), 0, 0)
      on.globalAlpha = 1
    }
    return await filmOf(mb, canvas, total, draw, signal, done, { sound: its })
  } finally {
    its?.input.dispose()
  }
}
