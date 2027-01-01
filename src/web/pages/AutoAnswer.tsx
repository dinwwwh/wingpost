import * as React from 'react'

import { useApp } from '../ctx'
import { api, errMsg, names, plural, type Post, refresh, type State } from '../lib'
import { Icon, toast } from '../ui'

type Plan = NonNullable<Post['wordAnswer']>

/** The channels a post is out on where comments can be answered by themselves. */
export const answering = (post: Post, channels: State['channels']) =>
  post.status === 'published' && !post.story
    ? channels.filter(
        (c) =>
          c.wordAnswer &&
          post.targets.some((t) => t.channelId === c.id && t.status === 'published'),
      )
    : []

/** Where an answer takes hours or never comes, as comments are seldom looked for there (Buffer). */
export function howSoon(on: State['channels']) {
  const slow = on.filter((c) => c.looksEvery >= 60)
  const never = on.filter((c) => !c.looksEvery)
  const hours = Math.max(...slow.map((c) => c.looksEvery)) / 60
  return [
    slow.length &&
      ` On ${names(slow)} that can take up to ${plural(hours, 'hour')}: Wingpost looks for comments there that often.`,
    never.length && ` On ${names(never)} it does not, as Wingpost never looks for comments there.`,
    (slow.length || never.length) && ' You can change that in Settings › Channels.',
  ]
    .filter(Boolean)
    .join('')
}

/** The word people comment, and what they get. */
export function WordFields({
  plan,
  set,
  readOnly,
  autoFocus,
}: {
  plan: Plan
  set: (plan: Plan) => void
  readOnly?: boolean
  autoFocus?: boolean
}) {
  const others = plan.others ?? []
  return (
    <>
      <input
        className="input"
        type="text"
        aria-label="Word to answer"
        placeholder="A word people comment, such as GUIDE"
        maxLength={100}
        autoFocus={autoFocus}
        value={plan.word}
        readOnly={readOnly}
        onChange={(e) => set({ ...plan, word: e.target.value })}
      />
      <div className="fc-box">
        <textarea
          className="ed-text"
          aria-label="Answer to the word"
          value={plan.answer}
          readOnly={readOnly}
          onChange={(e) => set({ ...plan, answer: e.target.value })}
          placeholder="Here is the guide: https://…"
        />
      </div>
      {others.map((t, i) => (
        <div key={i} className="fc-box">
          <textarea
            className="ed-text"
            aria-label={`Other wording ${i + 1}`}
            value={t}
            readOnly={readOnly}
            onChange={(e) => set({ ...plan, others: others.with(i, e.target.value) })}
            placeholder="Yours to keep: https://…"
          />
        </div>
      ))}
      {!readOnly && others.length < 20 && (
        <div className="cm-row">
          <button
            type="button"
            className="btn sm"
            onClick={() => set({ ...plan, others: [...others, plan.answer] })}
          >
            <Icon n="plus" /> Another wording
          </button>
          <span className="muted small">
            {others.length
              ? 'They take turns. An empty one is left out.'
              : 'Good where many will ask: a platform may hold you back if all get the same words.'}
          </span>
        </div>
      )}
    </>
  )
}

/** Turns it on for a post that is out, or changes its words. */
export function AutoAnswer({
  post,
  busy,
  setBusy,
  onClose,
}: {
  post: Post
  busy: boolean
  setBusy: (busy: boolean) => void
  onClose: () => void
}) {
  const { state } = useApp()
  const [plan, setPlan] = React.useState<Plan>(post.wordAnswer ?? { word: '', answer: '' })
  const [error, setError] = React.useState('')

  async function save() {
    setBusy(true)
    setError('')
    try {
      const { now } = await api.posts.answerWord({ id: post.id, wordAnswer: plan })
      toast(now ? `On: ${plural(now, 'comment')} answered now` : 'Auto-answer is on')
      onClose()
    } catch (e) {
      setError(errMsg(e))
    }
    setBusy(false)
    void refresh()
  }

  return (
    <div className="cm-sec reword" role="group" aria-label="Auto-answer">
      <span className="cm-label">Auto-answer</span>
      <WordFields plan={plan} set={setPlan} readOnly={busy} autoFocus />
      <p className="muted small">
        Everyone who says the word in a comment on {names(answering(post, state.channels))} gets
        this answer, once and by itself. So do those whose comments still wait for an answer in your
        Inbox.{howSoon(answering(post, state.channels))}
      </p>
      {error && (
        <div className="err" role="alert">
          {error}
        </div>
      )}
      <div className="fail-acts">
        <button
          type="button"
          className="btn primary sm"
          disabled={busy || !plan.word.trim() || !plan.answer.trim()}
          onClick={() => void save()}
        >
          {post.wordAnswer ? 'Save' : 'Turn on'}
        </button>
        <button type="button" className="btn sm" disabled={busy} onClick={onClose}>
          Cancel
        </button>
      </div>
    </div>
  )
}
