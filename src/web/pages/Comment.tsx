import * as React from 'react'

import { PickChannels, useApp } from '../ctx'
import {
  api,
  errMsg,
  linksOnX,
  names,
  onChannel,
  type Post,
  refresh,
  type State,
  textFor,
} from '../lib'
import { toast } from '../ui'
import { outOn } from './Reword'

/** The post is out there without its first comment: only other channels got that later. */
export const lacksComment = (post: Post, c: State['channels'][number]) => {
  const out = post.targets.find((t) => t.channelId === c.id && t.status === 'published')
  const { thread } = onChannel(c.id, post, post.media)
  const texts = textFor(c.threads, post.overrides[c.id] ?? post.text, thread)
  return c.lateComment && !!out?.parts && out.parts <= texts.length
}

/** The channels where a comment can still go under a post that is out without one. */
export const commentable = (post: Post, channels: State['channels']) =>
  post.status === 'published' && !post.story
    ? outOn(post, channels).filter((c) =>
        post.firstComment ? lacksComment(post, c) : c.lateComment,
      )
    : []

/** A comment of your own under a post that is out, such as a link once it does well. */
export function Comment({
  post,
  busy,
  setBusy,
  onDone,
  onCancel,
}: {
  post: Post
  /** While it sends the composer stays open, so the answer lands here. */
  busy: boolean
  setBusy: (busy: boolean) => void
  onDone: () => void
  onCancel: () => void
}) {
  const { state } = useApp()
  // As it was when this opened; then those where it failed.
  const [can, setCan] = React.useState(() => commentable(post, state.channels))
  const [sel, setSel] = React.useState(() => can.map((c) => c.id))
  const [text, setText] = React.useState(post.firstComment ?? post.likedComment?.text ?? '')
  const [errors, setErrors] = React.useState<string[]>([])
  /** It is out on some: the others get the same words. */
  const [sent, setSent] = React.useState(!!post.firstComment)
  const to = can.filter((c) => sel.includes(c.id))
  const cost = to.find((c) => c.linkCost && linksOnX(text))?.linkCost
  const box = React.useRef<HTMLTextAreaElement>(null)
  React.useEffect(() => box.current?.focus(), [])

  async function send() {
    setBusy(true)
    setErrors([])
    try {
      const { failed } = await api.posts.comment({
        id: post.id,
        channels: to.map((c) => c.id),
        text,
      })
      const left = failed.map((f) => f.channel)
      if (!left.length) {
        toast('Comment added')
        onDone()
      }
      setErrors(failed.map((f) => `${f.name}: ${f.error}`))
      setSent(sent || left.length < to.length)
      setCan(can.filter((c) => left.includes(c.id) || !to.includes(c)))
      setSel(left)
    } catch (e) {
      setErrors([errMsg(e)])
    }
    setBusy(false)
    void refresh()
  }

  return (
    <div className="cm-sec reword" role="group" aria-label="Add a comment">
      <label className="reword-box">
        <span className="cm-label">Comment on {names(to)}</span>
        <textarea
          ref={box}
          className="input"
          rows={3}
          value={text}
          disabled={busy || sent}
          onChange={(e) => setText(e.target.value)}
        />
      </label>
      {can.length > 1 && <PickChannels from={can} sel={sel} disabled={busy} onChange={setSel} />}
      {cost && <p className="muted small">{cost}</p>}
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
          disabled={busy || !text.trim() || !to.length}
          onClick={() => void send()}
        >
          {busy ? 'Sending…' : 'Send'}
        </button>
        <button type="button" className="btn sm" disabled={busy} onClick={onCancel}>
          Cancel
        </button>
      </div>
    </div>
  )
}
