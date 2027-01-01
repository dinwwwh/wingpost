import * as React from 'react'

import { asSent } from '../../app/as-sent'
import { useApp } from '../ctx'
import { api, errMsg, forYou, names, type Post, postAt, refresh, type State } from '../lib'
import { toast } from '../ui'

/** It waits there for the person to post it. */
const waits = (post: Post, id: string) => forYou(post).some((t) => t.channelId === id)

/** The channels a post is out on, or waits to be posted by hand. */
export const outOn = (post: Post, channels: State['channels']) =>
  channels
    .filter((c) =>
      post.targets.some(
        (t) =>
          t.channelId === c.id && t.status === 'published' && (t.remoteId || waits(post, c.id)),
      ),
    )
    .map((c) => asSent(c, post))

/** Its text can be changed there, now. */
const editable = (post: Post, { id, edits, editLimit }: State['channels'][number]) =>
  waits(post, id) ||
  (edits && (!editLimit || Date.now() - +postAt(post) < editLimit.minutes * 60_000))

/** Its text can be changed on some channel it is out on. */
export const canReword = (post: Post, channels: State['channels']) =>
  post.status === 'published' &&
  !post.story &&
  !post.poll &&
  outOn(post, channels).some((c) => editable(post, c))

/** Changes the text of a post that is out: a typo need not cost its likes and replies. */
export function Reword({
  post,
  words,
  setWords,
  busy,
  setBusy,
  onDone,
  onCancel,
}: {
  post: Post
  /** The new text by channel id, for the preview too. */
  words: Record<string, string>
  setWords: (words: Record<string, string>) => void
  /** While it saves the composer stays open, so the answer lands here. */
  busy: boolean
  setBusy: (busy: boolean) => void
  onDone: () => void
  onCancel: () => void
}) {
  const { state } = useApp()
  const out = outOn(post, state.channels)
  // As it was when this opened: a box for each version of the words.
  const [can] = React.useState(() => out.filter((c) => editable(post, c)))
  const [versions] = React.useState(() => [
    ...Map.groupBy(can, (c) => post.overrides[c.id] ?? post.text),
  ])
  const cannot = out.filter((c) => !c.edits && !waits(post, c.id))
  const limits = new Set(out.flatMap((c) => c.editLimit?.rules ?? []))
  const wordsOf = ([text, cs]: (typeof versions)[number]) => words[cs[0].id] ?? text
  const [errors, setErrors] = React.useState<string[]>([])
  const box = React.useRef<HTMLTextAreaElement>(null)
  React.useEffect(() => box.current?.focus(), [])

  async function save() {
    setBusy(true)
    const failed: string[] = []
    for (const v of versions) {
      const [was, cs] = v
      const text = wordsOf(v)
      if (text === was) continue
      try {
        const r = await api.posts.reword({
          id: post.id,
          channels: cs.map((c) => c.id),
          text,
        })
        failed.push(...r.failed.map((f) => `${f.name}: ${f.error}`))
      } catch (e) {
        failed.push(errMsg(e))
      }
    }
    setErrors(failed)
    setBusy(false)
    if (!failed.length) {
      toast('Text changed')
      onDone()
    }
    void refresh()
  }

  return (
    <div className="cm-sec reword" role="group" aria-label="Edit text">
      {versions.map((v, i) => (
        <label key={v[1][0].id} className="reword-box">
          <span className="cm-label">New text on {names(v[1])}</span>
          <textarea
            ref={i ? undefined : box}
            className="input"
            rows={5}
            value={wordsOf(v)}
            disabled={busy}
            onChange={(e) =>
              setWords({ ...words, ...Object.fromEntries(v[1].map((c) => [c.id, e.target.value])) })
            }
          />
        </label>
      ))}
      {[...limits].map((rules) => (
        <p key={rules} className="muted small">
          {rules}
        </p>
      ))}
      {!!cannot.length && (
        <p className="muted small">
          {names(cannot)} {cannot.length === 1 ? 'does' : 'do'} not let an app change a post: the
          text stays as it is there.
        </p>
      )}
      {!!errors.length && (
        <div className="err" role="alert">
          {errors.map((e) => (
            <p key={e}>{e}</p>
          ))}
        </div>
      )}
      <div className="fail-acts">
        <button
          type="button"
          className="btn primary sm"
          disabled={busy || versions.every((v) => wordsOf(v) === v[0])}
          onClick={() => void save()}
        >
          {busy ? 'Changing…' : 'Change'}
        </button>
        <button type="button" className="btn sm" disabled={busy} onClick={onCancel}>
          Cancel
        </button>
      </div>
    </div>
  )
}
