import * as React from 'react'

import { withoutPlaces } from '../../app/photo-places'
import { onChannel, textFor } from '../../app/platforms/count'
import { api, type Post, url } from '../lib'
import { act, ConfirmButton, copy, CopyButton, Icon, toast, toastError, useOneAtATime } from '../ui'

const fileOf = async (m: Post['media'][number]) => {
  const r = await fetch(url(m.path))
  if (!r.ok) throw new Error(`Could not read ${m.name}.`)
  const b = await r.blob()
  return new File([b], m.name, { type: b.type })
}

/** A post due where only the person can post it: its text and files to take there. */
export function ByHand({
  post,
  target,
  name,
  canWrite,
  notified,
  inApp,
}: {
  post: Post
  target: Post['targets'][number]
  name: string
  canWrite: boolean
  /** Some device can be told again. */
  notified: boolean
  /** It is in the platform's app already, to be finished there. */
  inApp: boolean
}) {
  const [busy, one] = useOneAtATime()
  // Read on the first press only: a video may be large.
  const files = React.useRef<File[]>(null)
  const { thread, files: media } = onChannel(target.channelId, post, post.media)
  const text = withoutPlaces(textFor(false, target.textOverride ?? post.text, thread)[0] ?? '')
  const comment = !post.story && post.firstComment

  async function share() {
    try {
      if (text) await copy(text)
      files.current ??= await Promise.all(media.map(fileOf))
      // Most apps take the files or the text, not both: the text is pasted there.
      const what = files.current.length ? { files: files.current } : { text }
      if (!navigator.canShare(what))
        return toast('This browser cannot share these files. Save them.')
      await navigator.share(what)
    } catch (e) {
      const why = e instanceof DOMException ? e.name : ''
      if (why === 'AbortError') return // closed by the person
      // The browser wants a press right before it: reading the files took too long.
      if (why === 'NotAllowedError') toast('The files are ready. Press Share again.')
      else toastError(e)
    }
  }
  return (
    <section className="nochs by-hand" aria-label={`Post this on ${name}`}>
      <h3>Post this on {name}</h3>
      <p>
        {inApp
          ? 'It waits in the inbox of the TikTok app, under System notifications. Tap it there, add a sound, paste the text and post it.'
          : 'share' in navigator && media.length > 0
            ? 'Share copies the text and sends the files to the app you pick. Paste the text there.'
            : 'Copy the text and take it there.'}
      </p>
      {post.note && (
        <p className="your-note">
          <b>Your note:</b> {post.note}
        </p>
      )}
      {comment && (
        <p className="your-note">
          <b>First comment:</b> {comment}
        </p>
      )}
      <div className="fail-acts">
        {'share' in navigator && !inApp && (
          <button
            type="button"
            className="btn primary sm"
            aria-disabled={busy}
            onClick={() => void one(share)}
          >
            {busy ? 'Getting it ready…' : 'Share'}
          </button>
        )}
        {text && <CopyButton text={text} className="btn sm" />}
        {comment && <CopyButton text={comment} label="Copy the comment" className="btn sm" />}
        {(inApp ? [] : media).map((m, i) => (
          <a key={m.id} className="btn sm" href={url(m.path)} download={m.name}>
            <Icon n="download" /> Save {m.kind === 'video' ? 'video' : 'photo'}
            {media.length > 1 && ` ${i + 1}`}
          </a>
        ))}
        {canWrite && (
          <button
            type="button"
            className="btn sm"
            onClick={() =>
              void one(() =>
                act(
                  api.posts.posted({ id: post.id, channel: target.channelId }),
                  `Marked as posted on ${name}`,
                ),
              )
            }
          >
            I posted it
          </button>
        )}
        {canWrite && notified && (
          <button
            type="button"
            className="btn sm"
            onClick={() =>
              void one(() =>
                act(
                  api.posts.tomorrow({ id: post.id, channel: target.channelId }),
                  'You will be reminded at this time tomorrow',
                ),
              )
            }
          >
            Remind me tomorrow
          </button>
        )}
        {canWrite && (
          <ConfirmButton
            className="ghost"
            again={
              post.targets.length > 1
                ? `Click again to leave ${name} out`
                : 'Click again. It goes back to Drafts.'
            }
            onConfirm={() =>
              void one(() =>
                act(api.posts.skip({ id: post.id, channel: target.channelId }), ({ draft }) =>
                  draft ? 'The post is a draft again' : `Left out on ${name}`,
                ),
              )
            }
          >
            Skip
          </ConfirmButton>
        )}
      </div>
    </section>
  )
}

/** A button that opens a field for a link. */
export function AddLink({
  was,
  name,
  label,
  empty,
  save,
}: {
  was: string | null
  /** What the button says: "Add its link on Bluesky". */
  name: string
  label: string
  /** It may be left empty. */
  empty?: boolean
  save: (url: string) => Promise<unknown>
}) {
  const [link, setLink] = React.useState<string | null>(null)
  const [busy, one] = useOneAtATime()
  if (link === null)
    return (
      <button type="button" className="link out-link" onClick={() => setLink(was ?? '')}>
        {name}
      </button>
    )
  return (
    <form
      className="add-link"
      onSubmit={(e) => {
        e.preventDefault()
        void one(async () => {
          if (await act(save(link.trim()), 'Link saved')) setLink(null)
        })
      }}
    >
      <input
        className="input"
        type="url"
        required={!empty}
        autoFocus
        aria-label={label}
        placeholder="https://"
        value={link}
        onChange={(e) => setLink(e.target.value)}
      />
      <button type="submit" className="btn sm" disabled={busy}>
        Save
      </button>
    </form>
  )
}
