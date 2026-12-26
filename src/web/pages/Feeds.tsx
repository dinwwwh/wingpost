import { useQuery } from '@tanstack/react-query'
import * as React from 'react'

import { Chips, TickChannels, useApp } from '../ctx'
import { api, orpc } from '../lib'
import { act, ConfirmButton, Seg, useOneAtATime } from '../ui'

/** Blogs whose new articles become drafts, posts in the queue, or posts right away. */
type Feed = Awaited<ReturnType<typeof api.feeds.list>>[number]
const GOES = { draft: 'As drafts', queue: 'To the queue', now: 'Right away' }

export function Feeds() {
  const q = useQuery(orpc.feeds.list.queryOptions())
  /** The id of the blog being changed, or 'new'. */
  const [open, setOpen] = React.useState<string | null>(null)
  const close = () => setOpen(null)
  return (
    <section className="card">
      <div className="card-h">
        <div className="row">
          <h3 className="grow">New articles and videos</h3>
          {open !== 'new' && (
            <button type="button" className="btn sm" onClick={() => setOpen('new')}>
              Add a blog
            </button>
          )}
        </div>
        <p>
          Each new article on your blog, video on your YouTube channel or release of your GitHub
          project becomes a post. Works with any site that has an RSS or Atom feed. Looks every 30
          minutes.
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
                    {GOES[f.become]}
                    {f.newest && `. Newest now: ${f.newest}`}
                  </div>
                  {f.error && <div className="err small">{f.error}</div>}
                </div>
                <span className="grp-tiles">
                  <Chips ids={f.channels} />
                </span>
                <button
                  type="button"
                  className="ghost"
                  aria-label={`Edit ${f.title}`}
                  aria-expanded={open === f.id}
                  onClick={() => setOpen(open === f.id ? null : f.id)}
                >
                  Edit
                </button>
                {open === f.id && <EditFeed feed={f} onClose={close} />}
              </div>
            ))}
            {open === 'new' && (
              <div className="drow">
                <EditFeed onClose={close} />
              </div>
            )}
          </div>
        </div>
      )}
    </section>
  )
}

function EditFeed({ feed, onClose }: { feed?: Feed; onClose: () => void }) {
  const [url, setUrl] = React.useState('')
  const [sel, setSel] = React.useState(feed?.channels ?? [])
  const [become, setBecome] = React.useState<Feed['become']>(feed?.become ?? 'draft')
  const [text, setText] = React.useState(feed?.text ?? '{title}\n\n{link}')
  const [saving, one] = useOneAtATime()
  const photo = useApp().state.channels.find((c) => sel.includes(c.id) && c.media.needed)
  return (
    <form
      className="grp-edit"
      onSubmit={(e) => {
        e.preventDefault()
        void one(async () => {
          const input = { channels: sel, become, text }
          const saved = feed
            ? act(api.feeds.change({ ...input, id: feed.id }), 'Saved for the articles to come')
            : act(api.feeds.add({ ...input, url }), 'Added. The next new article becomes a post.')
          if (await saved) onClose()
        })
      }}
    >
      {!feed && (
        <label className="field">
          <span className="flabel">Address of the blog, channel, project or feed</span>
          <input
            className="input"
            inputMode="url"
            autoCapitalize="off"
            autoCorrect="off"
            spellCheck={false}
            placeholder="yourblog.com, youtube.com/@you or github.com/you/project"
            value={url}
            maxLength={2000}
            onChange={(e) => setUrl(e.target.value)}
            autoFocus
          />
        </label>
      )}
      <div className="field">
        <span className="flabel">Channels</span>
        <TickChannels sel={sel} onPick={setSel} />
        {photo && (
          <span className="fhelp">
            {photo.name} needs a photo, so each post gets the picture of its article.
          </span>
        )}
      </div>
      <label className="field">
        <span className="flabel">Text of each post</span>
        <textarea
          className="input"
          rows={3}
          value={text}
          maxLength={2000}
          onChange={(e) => setText(e.target.value)}
        />
        <span className="fhelp">
          {'{title} and {link} become those of the article. Add your own words or hashtags.'}
        </span>
      </label>
      <div className="field">
        <span className="flabel">New articles become</span>
        <div>
          <Seg
            label="New articles become"
            value={become}
            onChange={setBecome}
            options={[
              ['draft', 'Drafts'],
              ['queue', 'Posts in the queue'],
              ['now', 'Posts right away'],
            ]}
          />
        </div>
      </div>
      <div className="row">
        {feed ? (
          <ConfirmButton
            className="lnk danger"
            onConfirm={() =>
              void act(api.feeds.remove({ id: feed.id }), 'Removed. Its posts are kept.')
            }
          >
            Remove
          </ConfirmButton>
        ) : (
          <button type="button" className="lnk danger" onClick={onClose}>
            Cancel
          </button>
        )}
        <span className="grow"></span>
        <button type="submit" className="btn primary sm" disabled={saving}>
          {feed ? 'Save' : 'Add'}
        </button>
      </div>
    </form>
  )
}
