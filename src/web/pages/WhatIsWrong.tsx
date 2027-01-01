import * as React from 'react'

import { firstLink } from '../../app/platforms/count'
import { leaveOut, SEE_THROUGH } from '../../app/platforms/types'
import { filesPerPart, names, type State } from '../lib'
import { act, useOneAtATime } from '../ui'
import type { M } from '../unsent'
import { addLink } from '../uploads'
import { canMakeVideos } from '../video'
import { onWhite } from './Crop'
import { PhotoVideo } from './PhotoVideo'
import { SmallerCopy } from './SmallerCopy'
import { TextPicture } from './TextPicture'

/** What stops a post, and a press for each thing that has a quick way out. */
export function WhatIsWrong({
  err,
  problems,
  due,
  cannot,
  copies,
  story,
  carousel,
  textOn,
  thread,
  media,
  setMedia,
  sel,
  postTo,
}: {
  /** Why the last press on a button did not work. */
  err: string
  /** What the server finds wrong with the post as it is now. */
  problems: string[]
  /** The channels it still has to go to, and which of them cannot take it. */
  due: State['channels']
  cannot: string[]
  /** The videos and GIFs some of them would take as a video that is smaller or cut to `seconds`. */
  copies: {
    id: string
    channels: string[]
    still: string[]
    most: number
    seconds: number | null
    length: number
    parts: number
  }[]
  story: boolean
  carousel: boolean
  textOn: (id: string) => string
  thread: string[]
  media: M[]
  setMedia: React.Dispatch<React.SetStateAction<M[]>>
  sel: string[]
  postTo: (ids: string[]) => void
}) {
  const box = React.useRef<HTMLDivElement>(null)
  React.useEffect(() => {
    // In the middle: on a phone the buttons stick to the bottom and would cover it.
    if (err) box.current?.scrollIntoView({ block: 'center', behavior: 'smooth' })
  }, [err])
  const [drawing, setDrawing] = React.useState<'picture' | 'video'>()
  /** The pictures of the text are there, to make the video of. */
  const [filming, setFilming] = React.useState(false)
  const [whitening, whiten] = useOneAtATime()
  const [getting, get] = useOneAtATime()

  const stopped = due.filter((c) => cannot.includes(c.id))
  const seeThrough = media.filter((m) =>
    problems.some((p) => p.startsWith(`${m.name} ${SEE_THROUGH}`)),
  )
  // Channels that take no post without a photo, and get none.
  const bare = due.filter(
    (c) =>
      (story || c.media.needed) &&
      c.media.maxImages > 0 &&
      !media.some((m) => !m.part && !m.skip?.includes(c.id)),
  )
  // Channels that take only a video, and get none.
  const unfilmed = due.filter(
    (c) =>
      !story &&
      c.media.needed &&
      !c.media.maxImages &&
      !media.some((m) => m.kind === 'video' && !m.skip?.includes(c.id)),
  )
  const wordsFor = textOn((drawing === 'video' ? unfilmed : bare)[0]?.id)
  const page = bare[0] && URL.parse(firstLink(textOn(bare[0].id), true) ?? '')
  const to = story ? '' : ` for ${names(bare)}`
  // The rest have the words themselves, or the link.
  const addFor = (made: M[], on = bare) => {
    const skip = story ? [] : without(on)
    setMedia((all) => [...all, ...made.map((m) => ({ ...m, skip }))])
  }
  // More photos than a channel takes, or a photo beside a video where it takes no mix: one press
  // keeps the rest off it.
  const roomy =
    story || carousel
      ? media
      : leaveOut(
          media,
          due.map((c) => ({ id: c.id, media: c.media, perPart: filesPerPart(c.threads) })),
        )
  const crowded = due.filter((c) =>
    roomy.some((m, i) => m.skip?.includes(c.id) && !media[i].skip?.includes(c.id)),
  )
  const without = (cs: { id: string }[]) => sel.filter((id) => !cs.some((c) => c.id === id))
  const fix = (label: React.ReactNode, onClick: () => void, busy?: boolean) => (
    <button type="button" className="btn sm" aria-disabled={busy} onClick={onClick}>
      {label}
    </button>
  )
  return (
    <>
      {(err || problems.length > 0) && (
        <div className="err" role="alert" ref={box}>
          {err && err !== problems.join(' ') ? err : problems.map((p) => <div key={p}>{p}</div>)}
        </div>
      )}
      <div className="fail-acts">
        {stopped.length > 0 && fix(`Leave out ${names(stopped)}`, () => postTo(without(stopped)))}
        {seeThrough.map((m) => (
          <React.Fragment key={m.id}>
            {fix(
              `Give ${m.name} a white background`,
              () =>
                void whiten(() =>
                  act(onWhite(m), (made) => {
                    setMedia((all) =>
                      all.map((x) => (x.id === m.id ? { ...x, ...made, alt: x.alt } : x)),
                    )
                  }),
                ),
              whitening,
            )}
          </React.Fragment>
        ))}
        {copies.map((c) => {
          const m = media.find((m) => m.id === c.id)
          if (!m) return
          if (canMakeVideos())
            return (
              <SmallerCopy
                key={`${c.id} ${!!c.seconds}`}
                m={m}
                {...c}
                story={story}
                sel={sel}
                setMedia={setMedia}
              />
            )
          if (!isSecureContext)
            return (
              <p key={c.id} className="muted small">
                With Wingpost open over https, your browser can make a{' '}
                {m.kind === 'image' ? 'video' : 'copy'} of {m.name} for{' '}
                {names(due.filter((d) => c.channels.includes(d.id)))}.
              </p>
            )
        })}
        {page &&
          fix(
            getting
              ? 'Getting the picture…'
              : `Use the picture of ${page.hostname.replace('www.', '')}${to}`,
            () => void get(() => act(addLink(page.href), addFor)),
            getting,
          )}
        {bare.length > 0 && fix(`Make a picture of the text${to}`, () => setDrawing('picture'))}
        {drawing && (
          <TextPicture
            texts={story ? [wordsFor] : [wordsFor, ...thread]}
            most={drawing === 'video' ? 20 : Math.min(...bare.map((c) => c.media.maxImages))}
            story={story}
            film={drawing === 'video'}
            onDone={(made) => {
              // Closed first, so that Back closes only what opens next.
              setDrawing(undefined)
              setFilming(drawing === 'video')
              addFor(made, drawing === 'video' ? unfilmed : bare)
            }}
            onClose={() => setDrawing(undefined)}
          />
        )}
        {unfilmed.length > 0 &&
          canMakeVideos() &&
          !media.some((m) => !m.part) &&
          !!textOn(unfilmed[0].id).trim() &&
          fix(`Make a video of the text for ${names(unfilmed)}`, () => setDrawing('video'))}
        {unfilmed.length > 0 && (
          <PhotoVideo
            key={filming ? 'text' : 'photos'}
            start={filming}
            files={media.filter((m) => !m.part)}
            label={`Make a video of the photos for ${names(unfilmed)}`}
            className="btn sm"
            onDone={(made) => {
              const ids = unfilmed.map((c) => c.id)
              const skip = without(unfilmed)
              setMedia((all) => [
                ...all.flatMap((m) => {
                  if (m.kind !== 'image') return [m]
                  const off = [...new Set([...(m.skip ?? []), ...ids])]
                  // One that no other channel gets is only in the video.
                  return sel.every((id) => off.includes(id)) ? [] : [{ ...m, skip: off }]
                }),
                { ...made, skip },
              ])
              setFilming(false)
            }}
          />
        )}
        {crowded.length > 0 &&
          fix(
            `Leave out the files ${names(crowded)} ${crowded.length === 1 ? 'has' : 'have'} no room for`,
            () => setMedia((all) => all.map((m, i) => ({ ...m, skip: roomy[i].skip }))),
          )}
      </div>
    </>
  )
}
