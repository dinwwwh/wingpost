import { useQuery } from '@tanstack/react-query'
import * as React from 'react'

import { labelsIn } from '../../app/labels'
import { pageOn } from '../../app/quotes'
import { andList } from '../../core/words'
import { Chips, TickChannels, useApp } from '../ctx'
import { api, orpc } from '../lib'
import { act, ConfirmButton, Seg, Switch, useOneAtATime } from '../ui'
import { LabelFields } from './Labels'
import { OlderArticles } from './OlderArticles'

/** Blogs, and channels you post on yourself, whose news become drafts, posts in the queue, or posts right away. */
type Feed = Awaited<ReturnType<typeof api.feeds.list>>[number]
const GOES = { draft: 'As drafts', queue: 'To the queue', now: 'Right away' }

export function Feeds() {
  const q = useQuery(orpc.feeds.list.queryOptions())
  /** The id of the blog being changed, or 'new'. */
  const [open, setOpen] = React.useState<string | null>(() =>
    new URLSearchParams(location.search).has('source') ? 'new' : null,
  )
  /** The blog whose older articles are looked through. */
  const [older, setOlder] = React.useState<Feed>()
  // Asked for in the link, once: a reload must not open it again.
  React.useEffect(() => {
    if (open) history.replaceState(history.state, '', location.pathname)
  }, [])
  const close = () => setOpen(null)
  return (
    <section className="card">
      <div className="card-h">
        <div className="row">
          <h3 className="grow">Posts from elsewhere</h3>
          {open !== 'new' && (
            <button type="button" className="btn sm" onClick={() => setOpen('new')}>
              Add a source
            </button>
          )}
        </div>
        <p>
          Each new article on your blog, episode of your podcast, video on your YouTube channel,
          product in your shop or release of your GitHub project becomes a post (any site that has
          an RSS or Atom feed). What you post yourself on one channel can go to the others too.
          Looks at blogs every 30 minutes and at channels every 10.
        </p>
      </div>
      {(open || !!q.data?.length) && (
        <div className="card-b">
          <div className="dtable">
            {q.data?.map((f) => (
              <div key={f.id} className="drow">
                <div className="grow feed">
                  <strong>{f.from ? `What you post on ${f.title}` : f.title}</strong>
                  <div className="muted small">
                    {GOES[f.become]}
                    {f.newest && `. Newest now: ${f.newest}`}
                  </div>
                  {!f.from && (
                    <button type="button" className="lnk small" onClick={() => setOlder(f)}>
                      Share older ones
                    </button>
                  )}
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
      {older && <OlderArticles feed={older} onClose={() => setOlder(undefined)} />}
    </section>
  )
}

function EditFeed({ feed, onClose }: { feed?: Feed; onClose: () => void }) {
  const [url, setUrl] = React.useState('')
  const { channels } = useApp().state
  const own = channels.filter((c) => (c.filesOn || c.newPosts) && c.enabled)
  /** The channel whose posts go to others, or '' for a blog. */
  const [from, setFrom] = React.useState(feed?.from ?? '')
  const [sel, setSel] = React.useState(feed?.channels ?? [])
  const [become, setBecome] = React.useState<Feed['become']>(feed?.become ?? 'draft')
  const [text, setText] = React.useState(feed?.text ?? '{title}\n\n{link}')
  const [labels, setLabels] = React.useState(feed?.labels.join(', ') ?? '')
  const [whole, setWhole] = React.useState(feed?.whole ?? false)
  const [onX, setOnX] = React.useState(feed?.onX ?? false)
  const [past, setPast] = React.useState(false)
  const [saving, one] = useOneAtATime()
  const to = sel.filter((id) => id !== from)
  const what = from ? 'posts' : 'articles'
  const articles = from
    ? []
    : channels.filter((c) => to.includes(c.id) && pageOn(c.look) === 'article')
  const onXToo = from ? [] : channels.filter((c) => to.includes(c.id) && c.asArticle)
  const needy = !from && channels.find((c) => sel.includes(c.id) && c.media.needed)
  return (
    <form
      className="grp-edit"
      onSubmit={(e) => {
        e.preventDefault()
        void one(async () => {
          const input = { channels: to, become, text, labels: labelsIn(labels), whole, onX }
          const saved = feed
            ? act(api.feeds.change({ ...input, id: feed.id }), `Saved for the ${what} to come`)
            : act(
                api.feeds.add({ ...input, past, ...(from ? { from } : { url }) }),
                past
                  ? `Added. Its last ${what} will be under Drafts in a moment.`
                  : `Added. The next new ${from ? 'post there goes to the others too' : 'article becomes a post'}.`,
              )
          if (await saved) onClose()
        })
      }}
    >
      {!feed && own.length > 0 && (
        <label className="field">
          <span className="flabel">From</span>
          <select className="input" value={from} onChange={(e) => setFrom(e.target.value)}>
            <option value="">A blog, a shop, YouTube or GitHub</option>
            {own.map((c) => (
              <option key={c.id} value={c.id}>
                What I post on {c.name} myself
              </option>
            ))}
          </select>
        </label>
      )}
      {!feed && !from && (
        <label className="field">
          <span className="flabel">Address of the blog, shop, channel, project or feed</span>
          <input
            className="input"
            inputMode="url"
            autoCapitalize="off"
            autoCorrect="off"
            spellCheck={false}
            placeholder="yourblog.com or youtube.com/@you"
            value={url}
            maxLength={2000}
            onChange={(e) => setUrl(e.target.value)}
            autoFocus
          />
        </label>
      )}
      <div className="field">
        <span className="flabel">Channels</span>
        <TickChannels sel={to} onPick={setSel} without={from} />
        {from && become !== 'draft' && (
          <span className="fhelp">
            A text too long for a channel is a thread there. Of too many photos, the first go out. A
            post without a photo skips channels that need one.
          </span>
        )}
        {needy && (
          <span className="fhelp">
            {needy.media.maxImages
              ? `${needy.name} needs a photo, so each post gets the picture of its article.`
              : `${needy.name} needs a video, and articles have none.`}
          </span>
        )}
      </div>
      {!from && (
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
            {
              '{title} and {link} become those of the article, {summary} how it starts, and {tags} its categories as hashtags. Add your own words.'
            }
          </span>
        </label>
      )}
      {articles.length > 0 && (
        <div className="field">
          <div className="row">
            <span className="grow">
              Copy the whole article to {andList(articles.map((c) => c.name))}
            </span>
            <Switch on={whole} label="Copy the whole article" onChange={setWhole} />
          </div>
          <span className="fhelp">
            Only for what you wrote yourself. It works when the feed has the whole text. dev.to and
            Ghost name your page as the original, so search engines send people there.
          </span>
        </div>
      )}
      {onXToo.length > 0 && (
        <div className="field">
          <div className="row">
            <span className="grow">Make it an article on {andList(onXToo.map((c) => c.name))}</span>
            <Switch on={onX} label="Make it an article" onChange={setOnX} />
          </div>
          <span className="fhelp">
            The whole article with its pictures, in place of the words above. Only for what you
            wrote yourself, when the feed has the whole text.
          </span>
        </div>
      )}
      <div className="field">
        <span className="flabel">Labels</span>
        <LabelFields value={labels} onChange={setLabels} />
      </div>
      <div className="field">
        <span className="flabel">New {what} become</span>
        <div>
          <Seg
            label={`New ${what} become`}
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
      {!feed && (
        <div className="row">
          <span className="grow">Also make drafts of the last 10 {what}</span>
          <Switch on={past} label={`Also make drafts of the last 10 ${what}`} onChange={setPast} />
        </div>
      )}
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
          <button type="button" className="btn sm" onClick={onClose}>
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
