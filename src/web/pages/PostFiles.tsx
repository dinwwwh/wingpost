import { useQuery } from '@tanstack/react-query'
import * as React from 'react'

import { isLink } from '../../app/plan/columns'
import { MAX_ALT, names, orpc } from '../lib'
import { Icon, useUndo } from '../ui'
import type { M } from '../unsent'
import type { Uploaded } from '../uploads'
import { canCrop, Crop } from './Crop'
import { canCut, Cut } from './Cut'
import { PickLabel } from './Labels'
import { LogoOn } from './LogoOn'
import { FindFiles, Thumb, useWithWords } from './Media'
import { PhotoVideo } from './PhotoVideo'

/**
 * The photos and videos of one post in the composer: their order, crop or cut, and alt text. On the tab of
 * one channel (`only`), a file is left out, put back or cropped for that channel alone.
 */
export function PostFiles({
  files,
  setFiles,
  channels,
  only,
  places,
  story,
  readOnly,
}: {
  files: M[]
  /** The channels the post goes to. */
  channels: { id: string; name: string }[]
  only?: { id: string; name: string; others: string[] }
  /** What it returns puts a photo taken out back to its place in the words. */
  setFiles: (change: (files: M[]) => M[]) => () => void
  /** For an article: which photos stand between its words, and what puts one there or takes it out again. */
  places?: { has: Set<number>; put: (n: number) => void }
  story: boolean
  readOnly: boolean
}) {
  const undo = useUndo()
  const [cropping, setCropping] = React.useState<M | null>(null)
  const change = (m: M, to: (m: M) => M[]) =>
    setFiles((all) => all.flatMap((x) => (x.id === m.id ? to(x) : [x])))
  const isOff = (m: M) => !!only && !!m.skip?.includes(only.id)
  /** Without the file on this tab: gone, once no channel gets it. */
  const without = (m: M): M[] =>
    !only || only.others.every((id) => m.skip?.includes(id))
      ? []
      : [{ ...m, skip: [...(m.skip ?? []), only.id] }]
  const done = (made: Uploaded) =>
    change(cropping!, (x) => [
      ...(only ? without(x) : []),
      { ...made, skip: only ? only.others : x.skip },
    ])
  /** Where a file goes, when not everywhere. */
  const where = (m: M) => {
    const off = channels.filter((c) => m.skip?.includes(c.id))
    const on = channels.filter((c) => !off.includes(c))
    return !off.length
      ? ''
      : !on.length
        ? 'On no channel picked'
        : on.length < off.length || on.length === 1
          ? `Only on ${names(on)}`
          : `Not on ${names(off)}`
  }
  return (
    <>
      {files.length > 0 && (
        <div className="media">
          {files.map((m, i) => (
            <div key={m.id} className={isOff(m) ? 'mitem mitem-off' : 'mitem'}>
              <div className="mthumb">
                <Thumb m={m} size={16} />
                <span className="mname">{m.name}</span>
                {!readOnly && !isOff(m) && files.length > 1 && (
                  <button
                    type="button"
                    className="mx mx-back"
                    title="Move earlier"
                    aria-label={`Move ${m.name} earlier`}
                    // Not left out once it is first: focus would drop to the top of the page.
                    aria-disabled={i === 0}
                    onClick={() =>
                      i && setFiles((all) => all.with(i, all[i - 1]).with(i - 1, all[i]))
                    }
                  >
                    <Icon n="back" />
                  </button>
                )}
                {places && !readOnly && !isOff(m) && m.kind === 'image' && (
                  <button
                    type="button"
                    className="mx mx-put"
                    title={`Show between the words, as [photo ${i + 1}]`}
                    aria-label={`Show ${m.name} between the words`}
                    aria-pressed={places.has.has(i + 1)}
                    onClick={() => places.put(i + 1)}
                  >
                    <Icon n="list" />
                  </button>
                )}
                {!readOnly && !isOff(m) && (canCrop(m) || canCut(m)) && (
                  <button
                    type="button"
                    className="mx mx-crop"
                    title={canCut(m) ? 'Cut' : 'Crop'}
                    aria-label={`${canCut(m) ? 'Cut' : 'Crop'} ${m.name}`}
                    onClick={() => setCropping(m)}
                  >
                    <Icon n={canCut(m) ? 'cut' : 'crop'} />
                  </button>
                )}
                {!readOnly && (
                  <button
                    type="button"
                    className="mx"
                    title={only && (isOff(m) ? `Put on ${only.name}` : `Leave out on ${only.name}`)}
                    aria-label={
                      isOff(m)
                        ? `Put ${m.name} on ${only!.name}`
                        : only
                          ? `Leave ${m.name} out on ${only.name}`
                          : `Remove ${m.name}`
                    }
                    onClick={() => {
                      const back = change(m, (x) =>
                        isOff(x)
                          ? [{ ...x, skip: x.skip!.filter((id) => id !== only!.id) }]
                          : without(x),
                      )
                      if (!isOff(m) && !without(m).length)
                        undo(`${m.name} removed`, () => {
                          setFiles((all) => all.filter((x) => x.id !== m.id).toSpliced(i, 0, m))
                          back()
                        })
                    }}
                  >
                    <Icon n={isOff(m) ? 'plus' : 'x'} />
                  </button>
                )}
              </div>
              {where(m) && <span className="muted small">{where(m)}</span>}
              {/* No platform takes one with a story. Where nobody can type, an empty one says nothing. */}
              {!story && !isOff(m) && !(readOnly && !m.alt?.trim()) && (
                <label className={m.alt?.trim() ? 'malt' : 'malt malt-miss'}>
                  <span className="sr">Alt text for {m.name}</span>
                  <input
                    id={`alt-${m.id}`}
                    className="input"
                    type="text"
                    value={m.alt ?? ''}
                    maxLength={MAX_ALT}
                    readOnly={readOnly}
                    onChange={(e) => {
                      const alt = e.target.value
                      change(m, (x) => [{ ...x, alt }])
                    }}
                    placeholder="Alt text"
                  />
                </label>
              )}
            </div>
          ))}
        </div>
      )}
      {!readOnly && !only && (
        <LogoOn
          files={files}
          onDone={(made) => {
            setFiles((all) => all.map((x) => ({ ...(made.get(x.id) ?? x), skip: x.skip })))
            undo('Your logo is on', () =>
              setFiles((all) =>
                all.map((x) => files.find((was) => made.get(was.id)?.id === x.id) ?? x),
              ),
            )
          }}
        />
      )}
      {!readOnly && !only && !story && files.filter((m) => m.kind === 'image').length > 1 && (
        <PhotoVideo
          files={files}
          label="Make a video of them"
          className="ghost logo-on"
          onDone={(made, photos) => {
            const gone = (x: M) => photos.some((m) => m.id === x.id)
            setFiles((all) => [{ ...made, skip: photos[0].skip }, ...all.filter((x) => !gone(x))])
            undo('The video is in, without the photos', () =>
              setFiles((all) => [...photos, ...all.filter((x) => x.id !== made.id && !gone(x))]),
            )
          }}
        />
      )}
      {cropping &&
        (canCut(cropping) ? (
          <Cut m={cropping} onDone={done} onClose={() => setCropping(null)} />
        ) : (
          <Crop m={cropping} story={story} onDone={done} onClose={() => setCropping(null)} />
        ))}
    </>
  )
}

/** Files shown at once: thousands would make a phone wait. */
const MOST = 60

/** Files to pick from Media, `but` the ones the post has, or to add by a link. */
export function Library({
  but,
  onPick,
  onLink,
  onDraw,
  busy,
}: {
  but: M[]
  onPick: (m: M) => void
  onLink: (link: string) => Promise<boolean>
  /** Makes a picture of the text, when there is any. */
  onDraw?: () => void
  busy: boolean
}) {
  const [words, setWords] = React.useState('')
  const { data } = useQuery(orpc.media.list.queryOptions())
  const [label, setLabel] = React.useState('')
  const all = useWithWords(data?.items ?? [], words)
  const found = all.filter(
    (l) => !but.some((m) => m.id === l.id) && (!label || l.labels.includes(label)),
  )
  return (
    <div className="lib" role="group" aria-label="Media library">
      <FindFiles value={words} onChange={setWords} busy={busy} onLink={onLink} />
      <PickLabel files={data?.items ?? []} value={label} onChange={setLabel} />
      {onDraw && !words && !label && (
        <button
          type="button"
          className="lib-item"
          title="Make a picture of the text, or one of each paragraph"
          onClick={onDraw}
        >
          <span className="lib-th">
            <Icon n="quote" size={20} />
          </span>
          <span>Picture of text</span>
        </button>
      )}
      {found.slice(0, MOST).map((l) => (
        <button
          key={l.id}
          type="button"
          className="lib-item"
          title={l.name}
          onClick={() => onPick(l)}
        >
          <span className="lib-th">
            <Thumb m={l} size={20} />
          </span>
          <span>{l.name}</span>
        </button>
      ))}
      {data && !isLink(words.trim()) && (!found.length || found.length > MOST) && (
        <span className="muted small lib-note">
          {!data.items.length
            ? 'The library is empty.'
            : found.length
              ? `The newest ${MOST} of ${found.length} files. Find older ones by name, alt text, label or post.`
              : words.trim()
                ? 'No other file has these words.'
                : 'Every file is in this post.'}
        </span>
      )}
    </div>
  )
}
