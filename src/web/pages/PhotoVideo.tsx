import { DialogTitle } from '@ui-sdk/react/dialog'
import * as React from 'react'

import { cut } from '../../app/platforms/count'
import { MAX_ALT, plural } from '../lib'
import { act, Icon, Modal, Pages, Seg, toastError, useOneAtATime } from '../ui'
import type { M } from '../unsent'
import { firstCover, sendWhole, type Uploaded } from '../uploads'
import { canMakeVideos, drawWhole, isSound, photosAsVideo, type Turn } from '../video'
import { canRecord, recordVoice } from '../voice'
import { canCrop, pictureOf } from './Crop'

const SHAPES = [
  ['1080x1920', 'Tall 9:16'],
  ['1080x1080', 'Square'],
  ['1920x1080', 'Wide 16:9'],
] as const
type Shape = (typeof SHAPES)[number][0]

/** A button that makes one video of the photos of a post, where a browser can. */
export function PhotoVideo({
  files,
  label,
  className,
  start = false,
  onDone,
}: {
  files: M[]
  label: string
  className: string
  /** Open from the start. */
  start?: boolean
  onDone: (made: Uploaded, of: M[]) => void
}) {
  const [open, setOpen] = React.useState(start)
  // A GIF would stand still.
  const photos = files.filter(canCrop)
  if (!photos.length || !canMakeVideos()) return null
  return (
    <>
      <button type="button" className={className} onClick={() => setOpen(true)}>
        <Icon n="video" /> {label}
      </button>
      {open && (
        <Make
          photos={photos}
          onDone={(made) => onDone(made, photos)}
          onClose={() => setOpen(false)}
        />
      )}
    </>
  )
}

function Make({
  photos,
  onDone,
  onClose,
}: {
  photos: M[]
  onDone: (made: Uploaded) => void
  onClose: () => void
}) {
  const [shape, setShape] = React.useState<Shape>('1080x1920')
  const [seconds, setSeconds] = React.useState(3)
  const [sound, setSound] = React.useState<File>()
  /** When each photo came, as they were turned while the voice was recorded. */
  const [turns, setTurns] = React.useState<Turn[]>()
  const [page, turnTo] = React.useState(0)
  const [percent, setPercent] = React.useState<number>()
  const seen = React.useRef<HTMLCanvasElement>(null)
  const pick = React.useRef<HTMLInputElement>(null)
  const voice = useVoice((file, turned) => {
    setSound(file)
    // Without a turn, all the photos share the time.
    setTurns(turned.length > 1 ? turned : undefined)
  })
  const unshown = turns ? photos.length - new Set(turns.map((t) => t.photo)).size : 0
  const [width, height] = shape.split('x').map(Number)
  // Closed while it is made: it stops, and changes nothing.
  const stop = React.useRef(new AbortController())
  React.useEffect(() => () => stop.current.abort(), [])
  const { path } = photos[page]
  React.useEffect(() => {
    let old = false
    const show = async () => {
      const photo = await pictureOf({ path })
      if (old || !seen.current) return
      Object.assign(seen.current, { width, height })
      drawWhole(seen.current.getContext('2d')!, photo)
    }
    void show().catch(toastError)
    return () => {
      old = true
    }
  }, [path, width, height])

  async function save() {
    const { signal } = (stop.current = new AbortController())
    const make = async () => {
      setPercent(0)
      const film = await photosAsVideo(
        photos.map((m) => ({ load: () => pictureOf(m) })),
        { width, height, seconds, sound, turns },
        signal,
        (part) => setPercent(Math.floor(part * 90)),
      )
      const file = new File([film], `${photos[0].name.replace(/\.\w{1,5}$/, '')} video.mp4`)
      const alt = cut(
        photos
          .map((m) => m.alt?.trim())
          .filter(Boolean)
          .join('\n'),
        MAX_ALT,
      )
      const made = await sendWhole(file, signal, (x) => setPercent(Math.floor(90 + x * 10)), {
        alt,
      })
      made.cover ??= await firstCover(URL.createObjectURL(film), made.id)
      return made
    }
    const ok = await act(
      make().catch((e) => {
        if (!signal.aborted) throw e
      }),
      (made) => {
        if (made && !signal.aborted) onDone(made)
      },
    )
    setPercent(undefined)
    if (ok && !signal.aborted) onClose()
  }
  const busy = percent !== undefined

  return (
    <Modal onClose={onClose} className="cm-dialog gd">
      <div className="gd-head">
        <div className="grow">
          <DialogTitle>
            {photos.length > 1 ? 'Video of the photos' : 'Video of the photo'}
          </DialogTitle>
        </div>
        <button type="button" className="ghost icon" aria-label="Close" onClick={onClose}>
          <Icon n="x" />
        </button>
      </div>
      <div className="gd-body">
        <Seg
          value={shape}
          options={SHAPES.map(([x, name]) => [x, name])}
          onChange={setShape}
          label="Shape"
        />
        <div className="crop">
          <canvas
            ref={seen}
            role="img"
            aria-label={photos[page].name}
            style={{ '--shape': width / height } as React.CSSProperties}
          />
        </div>
        <Pages
          page={page}
          of={photos.length}
          onTurn={(to) => {
            voice.turned(to)
            turnTo(to)
          }}
        />
        {voice.seconds !== undefined ? (
          <div className="voice">
            <button type="button" className="btn sm" onClick={voice.stop}>
              <Icon n="check" /> Stop recording
            </button>
            <span className="small">
              {Math.floor(voice.seconds / 60)}:
              {String(Math.floor(voice.seconds % 60)).padStart(2, '0')}
              {photos.length > 1 && '. Go to the next photo when you want it to show.'}
            </span>
          </div>
        ) : sound ? (
          <div>
            <Listen file={sound} />
            <p className="small">
              {turns
                ? `The photos change when you changed them.${unshown ? ` ${plural(unshown, 'photo')} you did not show ${unshown > 1 ? 'are' : 'is'} left out.` : ''} `
                : `${photos.length > 1 ? 'The photos share the length of' : 'It is as long as'} ${sound.name}. `}
              <button
                type="button"
                className="link"
                onClick={() => {
                  setSound(undefined)
                  setTurns(undefined)
                }}
              >
                Without sound
              </button>
            </p>
          </div>
        ) : (
          <>
            <div className="field">
              <span className="flabel">
                {photos.length > 1 ? 'Each photo shows for' : 'The photo shows for'}
              </span>
              <Seg
                value={seconds}
                options={[2, 3, 5, 8].map((n) => [n, `${n} s`])}
                onChange={setSeconds}
                label="How long each photo shows"
              />
            </div>
            <div className="voice">
              {voice.can && (
                <button
                  type="button"
                  className="btn sm"
                  onClick={() => {
                    turnTo(0)
                    voice.start()
                  }}
                >
                  <Icon n="mic" /> Record your voice
                </button>
              )}
              <button type="button" className="btn sm" onClick={() => pick.current?.click()}>
                <Icon n="plus" /> Add music or a voice memo
              </button>
            </div>
          </>
        )}
        <input
          ref={pick}
          type="file"
          accept="audio/*,.m4a,.mp3,.wav,.aac,.flac,.ogg,.opus"
          hidden
          onChange={(e) => {
            const [f] = e.target.files ?? []
            if (f && isSound(f)) setSound(f)
            e.target.value = ''
          }}
        />
        <p className="fhelp">The photos stay in your library.</p>
        <div className="fail-acts">
          <button
            type="button"
            className="btn primary"
            disabled={busy || voice.seconds !== undefined}
            onClick={() => void save()}
          >
            {busy
              ? `Making the video: ${percent}%`
              : sound || voice.seconds !== undefined
                ? 'Make the video'
                : `Make a video of ${plural(photos.length * seconds, 'second')}`}
          </button>
          <button type="button" className="btn" onClick={onClose}>
            Cancel
          </button>
        </div>
      </div>
    </Modal>
  )
}

function Listen({ file }: { file: File }) {
  const [src, setSrc] = React.useState<string>()
  React.useEffect(() => {
    const url = URL.createObjectURL(file)
    const show = async () => setSrc(url)
    void show()
    return () => URL.revokeObjectURL(url)
  }, [file])
  return <audio controls src={src} aria-label={file.name} />
}

/** Records a voice, and when each photo was turned to meanwhile. */
function useVoice(onDone: (file: File, turns: Turn[]) => void) {
  const [can, setCan] = React.useState(false)
  const [seconds, setSeconds] = React.useState<number>()
  const [, oneAtATime] = useOneAtATime()
  const now = React.useRef<{ voice: Awaited<ReturnType<typeof recordVoice>>; turns: Turn[] }>(
    undefined,
  )
  const closed = React.useRef(false)
  React.useEffect(() => {
    closed.current = false
    void canRecord().then(setCan)
    const t = setInterval(() => now.current && setSeconds(now.current.voice.seconds()), 250)
    return () => {
      closed.current = true
      clearInterval(t)
      now.current?.voice.stop()
    }
  }, [])
  return {
    can,
    /** How long it records by now, while it does. */
    seconds,
    start: () =>
      void oneAtATime(() =>
        act(recordVoice(), (voice) => {
          // Closed while the browser asked for the microphone.
          if (closed.current) return voice.stop()
          now.current = { voice, turns: [{ photo: 0, at: 0 }] }
          setSeconds(0)
          const end = async () => {
            const file = await voice.said
            if (closed.current) return
            const { turns } = now.current!
            now.current = undefined
            setSeconds(undefined)
            onDone(file, turns)
          }
          void end()
        }),
      ),
    turned(photo: number) {
      if (!now.current) return
      const { voice, turns } = now.current
      const at = voice.seconds()
      // One only passed by on the way to another does not show.
      if (at - turns.at(-1)!.at < 0.4) turns.at(-1)!.photo = photo
      else turns.push({ photo, at })
    },
    stop: () => now.current?.voice.stop(),
  }
}
