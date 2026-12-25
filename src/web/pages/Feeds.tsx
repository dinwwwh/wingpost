import { useQuery } from '@tanstack/react-query'
import * as React from 'react'

import { Chips, TickChannels } from '../ctx'
import { api, orpc } from '../lib'
import { act, ConfirmButton, Seg, useOneAtATime } from '../ui'

/** Blogs whose new articles become drafts, or posts in the queue. */
export function Feeds() {
  const q = useQuery(orpc.feeds.list.queryOptions())
  const [open, setOpen] = React.useState(false)
  return (
    <section className="card">
      <div className="card-h">
        <div className="row">
          <h3 className="grow">New articles from your blog</h3>
          {!open && (
            <button type="button" className="btn sm" onClick={() => setOpen(true)}>
              Add a blog
            </button>
          )}
        </div>
        <p>
          Each new article becomes a post with its title and link. Works with any site that has an
          RSS or Atom feed. Looks every 30 minutes.
        </p>
      </div>
      {(open || !!q.data?.length) && (
        <div className="card-b">
          <div className="dtable">
            {q.data?.map((f) => (
              <div key={f.id} className="drow">
                <div className="grow feed">
                  <strong>{f.title}</strong>
                  <div className="muted small">
                    {f.queue ? 'To the queue' : 'As drafts'}
                    {f.newest && `. Newest now: ${f.newest}`}
                  </div>
                  {f.error && <div className="err small">{f.error}</div>}
                </div>
                <span className="grp-tiles">
                  <Chips ids={f.channels} />
                </span>
                <ConfirmButton
                  className="ghost"
                  again="Click again to remove"
                  label={`Remove ${f.title}`}
                  onConfirm={() =>
                    void act(api.feeds.remove({ id: f.id }), 'Removed. Its posts are kept.')
                  }
                >
                  Remove
                </ConfirmButton>
              </div>
            ))}
            {open && <NewFeed onClose={() => setOpen(false)} />}
          </div>
        </div>
      )}
    </section>
  )
}

function NewFeed({ onClose }: { onClose: () => void }) {
  const [url, setUrl] = React.useState('')
  const [sel, setSel] = React.useState<string[]>([])
  const [then, setThen] = React.useState<'draft' | 'queue'>('draft')
  const [saving, one] = useOneAtATime()
  return (
    <form
      className="drow"
      onSubmit={(e) => {
        e.preventDefault()
        void one(async () => {
          const input = { url, channels: sel, queue: then === 'queue' }
          if (await act(api.feeds.add(input), 'Added. The next new article becomes a post.'))
            onClose()
        })
      }}
    >
      <div className="grp-edit">
        <label className="field">
          <span className="flabel">Address of the blog or its feed</span>
          <input
            className="input"
            inputMode="url"
            autoCapitalize="off"
            autoCorrect="off"
            spellCheck={false}
            placeholder="yourblog.com"
            value={url}
            maxLength={2000}
            onChange={(e) => setUrl(e.target.value)}
            autoFocus
          />
        </label>
        <div className="field">
          <span className="flabel">Channels</span>
          <TickChannels sel={sel} onPick={setSel} />
        </div>
        <div className="field">
          <span className="flabel">New articles become</span>
          <div>
            <Seg
              label="New articles become"
              value={then}
              onChange={setThen}
              options={[
                ['draft', 'Drafts'],
                ['queue', 'Posts in the queue'],
              ]}
            />
          </div>
        </div>
        <div className="row">
          <button type="button" className="lnk danger" onClick={onClose}>
            Cancel
          </button>
          <span className="grow"></span>
          <button type="submit" className="btn primary sm" disabled={saving}>
            Add
          </button>
        </div>
      </div>
    </form>
  )
}
