import * as React from 'react'

import { joinedIn, optionsIn, postIn, slidesIn, threadIn } from '../../app/pasted'
import { namedIn } from '../../app/plan/channels'
import { cellsIn, noteFor, readSheet } from '../../app/plan/read'
import { cut, MAX_THREAD } from '../../app/platforms/count'
import { andList } from '../../core/words'
import { useApp } from '../ctx'

/** What becomes of the text: only what is given changes. */
export type Put = {
  text: string
  thread?: string[]
  /** The text of a channel, by its id. */
  ov?: Record<string, string>
  sel?: string[]
  fc?: string
  /** What its picture is to show. */
  note?: string
  at?: Date
}

/**
 * What a text pasted in a new post looks like, such as a whole answer of ChatGPT, and what one press
 * makes of it.
 */
export function Pasted({
  text,
  channels,
  canThread,
  canSwipe,
  onPut,
  onSlides,
  onPlan,
}: {
  text: string
  channels: Parameters<typeof namedIn>[1]
  canThread: boolean
  /** A channel takes several photos in a post. */
  canSwipe: boolean
  /** Said with an Undo. */
  onPut: (put: Put, said: string) => void
  onSlides: (slides: NonNullable<ReturnType<typeof slidesIn>>) => void
  /** Each of its posts becomes a draft. */
  onPlan: (cells: string) => void
}) {
  const { state, tz } = useApp()
  const later = React.useDeferredValue(text)
  const found = React.useMemo(() => {
    const slides = canSwipe ? slidesIn(later) : null
    const thread = canThread ? threadIn(later) : null
    const cells = slides ? null : cellsIn(later, tz)
    return {
      slides,
      thread: thread && thread.length <= MAX_THREAD + 1 ? thread : null,
      versions: optionsIn(later),
      cells,
      posts: cells ? readSheet(cells, tz, undefined, '', true).posts : [],
    }
  }, [later, tz, canSwipe, canThread])
  const { slides, thread, versions, cells, posts } = found
  const [alone] = posts.length === 1 && !posts[0].files.length && !thread ? posts : []

  const places = posts.map((p) => namedIn(p.where ?? '', channels, state.groups))
  const ids = places.flatMap((x) => x.channels)
  // A text for each network, of one post.
  const isOne =
    ids.length > 0 &&
    new Set(ids).size === ids.length &&
    posts.every(
      (p, i) =>
        !p.scheduledAt &&
        places[i].channels.length + places[i].missing.length > 0 &&
        !places[i].lost &&
        // These would be left out.
        !p.files.length &&
        !p.thread.length &&
        !p.labels.length &&
        !p.firstComment,
    )
  const missing = places.flatMap((x) => x.missing)
  const giveEach = () => {
    const [main, ...others] = posts.flatMap(({ text }, i) =>
      places[i].channels.length ? [{ text, on: places[i].channels }] : [],
    )
    onPut(
      {
        text: main.text,
        ov: Object.fromEntries(others.flatMap((x) => x.on.map((id) => [id, x.text]))),
        sel: ids,
      },
      missing.length
        ? `Left out the text for ${andList(missing)}, which is not here`
        : 'Each channel has its own text',
    )
  }
  const kept = 'Kept only the post'
  const only = slides || thread || versions || posts.length ? null : postIn(later)
  const joined = only ? null : joinedIn(later)

  return (
    // Always there, so that a screen reader says what comes in.
    <div role="status" className="pasted">
      {alone && (
        <p className="muted small">
          The names of its parts, like “Caption:”, would go out too.{' '}
          <button
            type="button"
            className="link"
            onClick={() =>
              onPut(
                {
                  text: alone.text,
                  thread: alone.thread,
                  fc: alone.firstComment || undefined,
                  note: noteFor(alone) || undefined,
                  // Words for a channel that is not here are not for another.
                  sel: ids.length || missing.length ? ids : undefined,
                  at: alone.scheduledAt ?? undefined,
                },
                missing.length ? `${kept}. ${andList(missing)} is not here` : kept,
              )
            }
          >
            Keep only the post
          </button>
        </p>
      )}
      {only && (
        <p className="muted small">
          The words around the post would go out too.{' '}
          <button type="button" className="link" onClick={() => onPut({ text: only }, kept)}>
            Keep only the post
          </button>
        </p>
      )}
      {joined && (
        <p className="muted small">
          Its lines end in the middle of sentences, as in a PDF.{' '}
          <button
            type="button"
            className="link"
            onClick={() => onPut({ text: joined }, 'Joined the lines')}
          >
            Join them
          </button>
        </p>
      )}
      {versions && (
        <p className="muted small">
          These look like {versions.length} versions to pick from. Keep only{' '}
          {versions.map((text, i) => (
            <button
              key={i}
              type="button"
              className="link pasted-n"
              title={cut(text, 200)}
              aria-label={`Keep only ${i + 1}: ${cut(text, 60)}`}
              onClick={() => onPut({ text }, kept)}
            >
              {i + 1}
            </button>
          ))}
        </p>
      )}
      {slides && (
        <p className="muted small">
          This looks like the {slides.slides.length} slides of a carousel.{' '}
          <button type="button" className="link" onClick={() => onSlides(slides)}>
            Make a picture of each
          </button>
        </p>
      )}
      {thread && (
        <p className="muted small">
          This looks like a thread of {thread.length} posts.{' '}
          <button
            type="button"
            className="link"
            onClick={() => onPut({ text: thread[0], thread: thread.slice(1) }, 'Made it a thread')}
          >
            Make it a thread
          </button>
        </p>
      )}
      {posts.length > 1 && (
        <p className="muted small">
          {isOne ? (
            <>
              This looks like a text for each network.{' '}
              <button type="button" className="link" onClick={giveEach}>
                Put each on its channel
              </button>{' '}
            </>
          ) : (
            `This looks like ${posts.length} posts. `
          )}
          <button type="button" className="link" onClick={() => onPlan(cells!)}>
            Make a draft of each
          </button>
        </p>
      )}
    </div>
  )
}
