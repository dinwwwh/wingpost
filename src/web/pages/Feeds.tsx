import { useQuery } from '@tanstack/react-query'
import * as React from 'react'

import { labelsIn } from '../../app/labels'
import { pageOn } from '../../app/quotes'
import { andList } from '../../core/words'
import { Chips, TickChannels, useApp } from '../ctx'
import { api, clock, orpc, plural } from '../lib'
import { act, ConfirmButton, Seg, Switch, useOneAtATime } from '../ui'
import { LabelFields } from './Labels'
import { OlderArticles } from './OlderArticles'

/** Blogs, and channels you post on yourself, whose news become drafts, posts in the queue, or posts right away. */
type Feed = Awaited<ReturnType<typeof api.feeds.list>>[number]
const GOES = { draft: 'As drafts', queue: 'To the queue', now: 'Right away' }
const BECOMES: Record<'news' | 'event', [Feed['become'], string][]> = {
  news: [
    ['draft', 'Drafts'],
    ['queue', 'Posts in the queue'],
    ['now', 'Posts right away'],
  ],
  event: [
    ['draft', 'Drafts'],
    ['now', 'Posts'],
  ],
}
const TEXT = '{title}\n\n{link}'
const EVENT = '{title}\n\n{when}\n{place}\n\n{link}'
const DAYS = [0, 1, 2, 3, 5, 7, 14, 30]
const daysBefore = (n: number) => (n ? `${plural(n, 'day')} before` : 'on the day')
const nameOf = (f: Feed) =>
  f.calendar ? `Events in ${f.title}` : f.from ? `What you post on ${f.title}` : f.title

export function Feeds() {
  const q = useQuery(orpc.feeds.list.queryOptions())
  const [looking, one] = useOneAtATime()
  const sheets = useQuery(orpc.followedSheets.list.queryOptions()).data ?? []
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
          What is new becomes a post: an article on your blog, an episode of your podcast, a video
          on your YouTube channel, a product in your shop, a release of your GitHub project (any
          site with an RSS or Atom feed). So does an event in one of the calendars below, some days
          before it, and what you post yourself on a channel. Looks at channels every 10 minutes, at
          the rest every 30. To follow a plan in Google Sheets, Notion, Airtable or a file, paste
          its link in Queue › Drafts › Add from a spreadsheet.
        </p>
      </div>
      {(open || !!q.data?.length || sheets.length > 0) && (
        <div className="card-b">
          <div className="dtable">
            {q.data?.map((f) => (
              <div key={f.id} className="drow">
                <div className="grow feed">
                  <strong>{nameOf(f)}</strong>
                  <div className="muted small">
                    {f.calendar
                      ? `${f.become === 'draft' ? 'As drafts' : 'Out'} ${daysBefore(f.before ?? 0)} at ${clock(f.time ?? '10:00')}`
                      : GOES[f.become]}
                    {f.newest && `. ${f.calendar ? 'Next' : 'Newest now'}: ${f.newest}`}
                  </div>
                  {!f.from && !f.calendar && (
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
            {sheets.map((f) => (
              <div key={f.id} className="drow">
                <div className="grow feed">
                  <strong>
                    <a href={f.link} target="_blank" rel="noreferrer">
                      {f.title}
                    </a>
                  </strong>
                  <div className="muted small">
                    Spreadsheet. Its rows{' '}
                    {f.become === 'draft' ? 'become drafts' : 'go out at their times'}.
                  </div>
                  {f.error && <div className="err small">{f.error}</div>}
                </div>
                <span className="grp-tiles">
                  <Chips ids={f.channels} />
                </span>
                <button
                  type="button"
                  className="ghost"
                  disabled={looking}
                  onClick={() =>
                    void one(() => act(api.followedSheets.look({ id: f.id }), 'Up to date.'))
                  }
                >
                  Look now
                </button>
                <ConfirmButton
                  className="ghost"
                  again="Click again to stop"
                  onConfirm={() =>
                    void act(
                      api.followedSheets.remove({ id: f.id }),
                      'Followed no more. Its posts are kept.',
                    )
                  }
                >
                  Stop
                </ConfirmButton>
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
  const calendars = useQuery(orpc.otherCalendars.list.queryOptions()).data ?? []
  /** The channel whose posts go to others, the calendar whose events do, or '' for a blog. */
  const [picked, setPicked] = React.useState(feed?.from ?? feed?.calendar ?? '')
  const calendar = feed ? !!feed.calendar : calendars.some((c) => c.id === picked)
  const from = calendar ? '' : picked
  const [before, setBefore] = React.useState(feed?.before ?? 3)
  const [time, setTime] = React.useState(feed?.time ?? '10:00')
  const [sel, setSel] = React.useState(feed?.channels ?? [])
  const [become, setBecome] = React.useState<Feed['become']>(feed?.become ?? 'draft')
  const [text, setText] = React.useState(feed?.text ?? TEXT)
  const [labels, setLabels] = React.useState(feed?.labels.join(', ') ?? '')
  const [whole, setWhole] = React.useState(feed?.whole ?? false)
  const [onX, setOnX] = React.useState(feed?.onX ?? false)
  const [past, setPast] = React.useState(false)
  const [saving, one] = useOneAtATime()
  const to = sel.filter((id) => id !== from)
  const what = calendar ? 'events' : from ? 'posts' : 'articles'
  const articles =
    from || calendar
      ? []
      : channels.filter((c) => to.includes(c.id) && pageOn(c.look) === 'article')
  const onXToo = from || calendar ? [] : channels.filter((c) => to.includes(c.id) && c.asArticle)
  const needy = !from && channels.find((c) => sel.includes(c.id) && c.media.needed)
  const pick = (id: string) => {
    setPicked(id)
    // The usual words for what it is, unless they wrote their own.
    const usual = calendars.some((c) => c.id === id) ? EVENT : TEXT
    setText((t) => (t === EVENT || t === TEXT ? usual : t))
  }
  return (
    <form
      className="grp-edit"
      onSubmit={(e) => {
        e.preventDefault()
        void one(async () => {
          const input = {
            channels: to,
            become: calendar && become === 'queue' ? 'now' : become,
            text,
            labels: labelsIn(labels),
            whole,
            onX,
            ...(calendar && { before, time, lang: navigator.language }),
          }
          const saved = feed
            ? act(api.feeds.change({ ...input, id: feed.id }), `Saved for the ${what} to come`)
            : act(
                api.feeds.add({
                  ...input,
                  ...(calendar ? { calendar: picked } : from ? { from, past } : { url, past }),
                }),
                calendar
                  ? `Added. Each event becomes a post ${daysBefore(before)}.`
                  : past
                    ? `Added. Its last ${what} will be under Drafts in a moment.`
                    : `Added. The next new ${from ? 'post there goes to the others too' : 'article becomes a post'}.`,
              )
          if (await saved) onClose()
        })
      }}
    >
      {!feed && own.length + calendars.length > 0 && (
        <label className="field">
          <span className="flabel">From</span>
          <select className="input" value={picked} onChange={(e) => pick(e.target.value)}>
            <option value="">A blog, a shop, YouTube or GitHub</option>
            {own.map((c) => (
              <option key={c.id} value={c.id}>
                What I post on {c.name} myself
              </option>
            ))}
            {calendars.map((c) => (
              <option key={c.id} value={c.id}>
                The events in {c.name}
              </option>
            ))}
          </select>
        </label>
      )}
      {!feed && !picked && (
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
              ? `${needy.name} needs a photo, so each post gets the picture of its ${calendar ? 'event’s page' : 'article'}.`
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
            {calendar
              ? '{title}, {when} and {place} become those of the event, {link} its page, and {summary} what it says about it. Add your own words.'
              : '{title} and {link} become those of the article, {summary} how it starts, {tags} its categories as hashtags, and {price} what a product costs. Add your own words.'}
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
      {calendar && (
        <div className="field">
          <span className="flabel">When each goes out</span>
          <div className="row">
            <select
              className="input"
              aria-label="Days before the event"
              value={before}
              onChange={(e) => setBefore(Number(e.target.value))}
            >
              {DAYS.map((n) => (
                <option key={n} value={n}>
                  {n ? `${plural(n, 'day')} before` : 'On the day'}
                </option>
              ))}
            </select>
            <input
              className="input"
              type="time"
              aria-label="Time"
              required
              value={time}
              onChange={(e) => setTime(e.target.value)}
            />
          </div>
        </div>
      )}
      <div className="field">
        <span className="flabel">Labels</span>
        <LabelFields value={labels} onChange={setLabels} />
      </div>
      <div className="field">
        <span className="flabel">{calendar ? 'Events become' : `New ${what} become`}</span>
        <div>
          <Seg
            label={calendar ? 'Events become' : `New ${what} become`}
            value={become}
            onChange={setBecome}
            options={calendar ? BECOMES.event : BECOMES.news}
          />
        </div>
      </div>
      {!feed && !calendar && (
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
