import { useQuery } from '@tanstack/react-query'
import * as React from 'react'

import { api, orpc } from '../lib'
import { act, useOneAtATime } from '../ui'

/** Words that bring posts of others to the Inbox. */
export function WatchWords() {
  const { data } = useQuery(orpc.inbox.watching.queryOptions())
  return data ? <Fields key={data.join()} saved={data} /> : null
}

function Fields({ saved }: { saved: string[] }) {
  const [text, setText] = React.useState(saved.join(', '))
  const [busy, one] = useOneAtATime()
  const words = text.split(/[,\n]/).flatMap((w) => w.trim() || [])
  return (
    <section className="card">
      <form
        onSubmit={(e) => {
          e.preventDefault()
          void one(() =>
            act(
              api.inbox.setWatching(words),
              words.length ? 'Saved. Posts of the last week come in a moment' : 'Saved',
            ),
          )
        }}
      >
        <div className="card-h">
          <h3>Find posts about you</h3>
          <p>
            People speak of you without naming your account. Posts with one of these words come to
            your Inbox too, where you can like and answer them. On Bluesky any post with the word is
            found; on Mastodon, Pixelfed, Tumblr and Nostr those with it as a hashtag.
          </p>
        </div>
        <div className="card-b">
          <label className="field">
            <span className="flabel">Words to watch for</span>
            <input
              className="input"
              maxLength={400}
              placeholder="Rye & Salt, ryeandsalt.com"
              value={text}
              onChange={(e) => setText(e.target.value)}
            />
            <span className="fhelp">
              Up to 5, with a comma between them. Pick rare ones, such as your name or your website:
              everything found lands in your Inbox.
            </span>
          </label>
          <div>
            <button
              type="submit"
              className="btn sm"
              disabled={busy || words.join() === saved.join()}
            >
              Save words
            </button>
          </div>
        </div>
      </form>
    </section>
  )
}
