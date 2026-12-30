import { useQuery } from '@tanstack/react-query'
import * as React from 'react'

import { hasWords } from '../../core/words'
import { api, orpc } from '../lib'
import { act, ConfirmButton, Find, Icon } from '../ui'

/** Words used again and again (hashtags, a link, a usual answer): one click puts them `into` a box. */
export function SavedTexts({
  into,
  onDone,
}: {
  into: () => HTMLTextAreaElement | null
  onDone: () => void
}) {
  const q = useQuery(orpc.texts.list.queryOptions())
  const [text, setText] = React.useState('')
  const [find, setFind] = React.useState('')
  const words = find.trim()
  const found = q.data?.filter((t) => !words || hasWords(t, words))
  const [busy, setBusy] = React.useState(false)
  // It opens above its button: on a phone, maybe out of view.
  const panel = React.useRef<HTMLDivElement>(null)
  const ready = !!q.data
  React.useEffect(() => {
    if (ready) panel.current?.scrollIntoView({ block: 'nearest' })
  }, [ready])
  // Escape closes these, not the whole composer around them.
  const escape = React.useEffectEvent((e: KeyboardEvent) => {
    const dialog = (e.target as Element).closest?.('[role=dialog]')
    // One that ends the choice of a Chinese or Japanese word is not for these.
    if (e.key !== 'Escape' || e.isComposing || (dialog && !dialog.contains(panel.current))) return
    e.preventDefault()
    e.stopPropagation()
    into()?.focus()
    onDone()
  })
  React.useEffect(() => {
    addEventListener('keydown', escape, true)
    return () => removeEventListener('keydown', escape, true)
  }, [])
  const insert = (t: string) => {
    const box = into()
    if (!box) return
    // Where the cursor was. A box never clicked has it at the start: the words go at the end.
    const at = box.selectionEnd ? box.selectionStart : box.value.length
    const before = box.value.slice(0, at)
    box.focus()
    if (!box.selectionEnd) box.setSelectionRange(at, at)
    // As if typed, so the browser's own undo takes it back.
    document.execCommand('insertText', false, before && !/\s$/.test(before) ? ` ${t}` : t)
    onDone()
  }
  return (
    <div ref={panel} className="saved" role="group" aria-label="Saved texts">
      {/* Once there are more than the list shows without scrolling. */}
      {((q.data?.length ?? 0) > 6 || !!find) && (
        <Find value={find} onChange={setFind} what="saved texts" hint="Find a saved text" />
      )}
      <div className="saved-list">
        {found?.length === 0 && !!words && (
          <div className="muted small">No text has these words.</div>
        )}
        {found?.map((t) => (
          <div key={t} className="saved-row">
            <button type="button" className="ghost saved-text" title={t} onClick={() => insert(t)}>
              <span className="one-line">{t}</span>
            </button>
            <ConfirmButton
              className="ghost icon"
              again="Delete?"
              label={`Delete the saved text ${t}`}
              onConfirm={() => void act(api.texts.remove({ text: t }), 'Saved text deleted')}
            >
              <Icon n="trash" />
            </ConfirmButton>
          </div>
        ))}
      </div>
      <div className="saved-new">
        <textarea
          className="input"
          aria-label="New saved text"
          rows={2}
          maxLength={5000}
          value={text}
          onChange={(e) => setText(e.target.value)}
          placeholder="Words you often use: hashtags, a link, a usual answer"
        />
        <button
          type="button"
          className="btn sm"
          aria-disabled={busy || !text.trim()}
          onClick={async () => {
            if (busy || !text.trim()) return
            setBusy(true)
            // The next one may be typed already.
            if (await act(api.texts.save({ text }), 'Text saved'))
              setText((now) => (now === text ? '' : now))
            setBusy(false)
          }}
        >
          Save
        </button>
      </div>
    </div>
  )
}
