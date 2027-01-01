import { useQuery } from '@tanstack/react-query'
import { DialogTitle } from '@ui-sdk/react/dialog'
import * as React from 'react'

import { useApp } from '../ctx'
import { api, errMsg, orpc, plural, shortDate } from '../lib'
import { act, Find, Icon, Modal, useOneAtATime } from '../ui'

/** So many are in view, and so many can be picked at a time. */
const SHOWN = 50
const SOME = 10

/** What a blog wrote before, to pick from and share again. */
export function OlderArticles({
  feed,
  onClose,
}: {
  feed: { id: string; title: string }
  onClose: () => void
}) {
  const q = useQuery(
    orpc.feeds.older.queryOptions({ input: { id: feed.id }, staleTime: 60_000, retry: false }),
  )
  const [find, setFind] = React.useState('')
  const [sel, setSel] = React.useState<string[]>([])
  const [saving, one] = useOneAtATime()
  const all = q.data ?? []
  const words = find.toLowerCase().trim()
  const found = all.filter((a) => `${a.title}\n${a.link}`.toLowerCase().includes(words))
  const fresh = all.filter((a) => !a.shared)
  const some = () =>
    setSel(
      fresh
        .map((a) => ({ link: a.link, n: Math.random() }))
        .toSorted((a, b) => a.n - b.n)
        .slice(0, SOME)
        .map((a) => a.link),
    )
  const make = (become: 'draft' | 'queue') =>
    void one(async () => {
      const where = become === 'draft' ? 'under Drafts' : 'in the queue'
      const made = act(
        api.feeds.shareOlder({ id: feed.id, links: sel, become }),
        `${plural(sel.length, 'post')} will be ${where} in a moment.`,
      )
      if (await made) onClose()
    })
  return (
    <Modal onClose={onClose} className="cm-dialog gd">
      <div className="gd-head">
        <div className="grow">
          <DialogTitle>Older articles from {feed.title}</DialogTitle>
        </div>
        <button type="button" className="ghost icon" aria-label="Close" onClick={onClose}>
          <Icon n="x" />
        </button>
      </div>
      <div className="gd-body">
        <p className="gd-b">
          Pick those worth another look. Each becomes a post with the text, labels and channels you
          set for this blog.
        </p>
        {q.isLoading && <p className="muted">Looking through the blog…</p>}
        {q.error && <p className="err">{errMsg(q.error)}</p>}
        {q.data && !all.length && <p className="muted">No articles found there.</p>}
        {all.length > 0 && (
          <>
            <Find value={find} onChange={setFind} what="articles" />
            {fresh.length > SOME && (
              <div>
                <button type="button" className="btn sm" onClick={some}>
                  Pick {SOME} at random
                </button>
              </div>
            )}
            <div className="olds">
              {found.slice(0, SHOWN).map((a) => (
                <Old key={a.link} article={a} sel={sel} onPick={setSel} />
              ))}
            </div>
            {found.length > SHOWN && (
              <p className="muted small">
                {found.length - SHOWN} more. Type a word of the one you look for.
              </p>
            )}
            {!found.length && <p className="muted">None with these words.</p>}
          </>
        )}
      </div>
      <div className="gd-foot">
        <span className="grow muted small" role="status">
          {sel.length > 0 && `${sel.length} picked`}
        </span>
        <button
          type="button"
          className="btn"
          disabled={!sel.length || saving}
          onClick={() => make('draft')}
        >
          Make drafts
        </button>
        <button
          type="button"
          className="btn primary"
          disabled={!sel.length || saving}
          onClick={() => make('queue')}
        >
          Add to the queue
        </button>
      </div>
    </Modal>
  )
}

type Article = Awaited<ReturnType<typeof api.feeds.older>>[number]

function Old({
  article: { title, link, at, shared },
  sel,
  onPick,
}: {
  article: Article
  sel: string[]
  onPick: (links: string[]) => void
}) {
  const on = sel.includes(link)
  const { tz } = useApp()
  const about = [at > 0 && shortDate(new Date(at), tz), shared && 'In a post already']
  return (
    <div className="old">
      <label>
        <input
          type="checkbox"
          checked={on}
          disabled={!on && sel.length >= SHOWN}
          onChange={() => onPick(on ? sel.filter((l) => l !== link) : [...sel, link])}
        />
        <span>
          {title}
          <span className="muted small">{about.filter(Boolean).join(' · ')}</span>
        </span>
      </label>
      <a
        className="ghost icon"
        href={link}
        target="_blank"
        rel="noreferrer"
        aria-label={`Open ${title}`}
      >
        <Icon n="ext" />
      </a>
    </div>
  )
}
