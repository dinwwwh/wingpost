import { useQuery } from '@tanstack/react-query'
import * as React from 'react'

import { api, names, orpc, type State } from '../lib'
import { act, Switch, useOneAtATime } from '../ui'

type Rules = Awaited<ReturnType<typeof api.inbox.hiding>>

/** Which comments are hidden from other people as they come in. */
export function HideComments({ on }: { on: State['channels'] }) {
  const { data } = useQuery(orpc.inbox.hiding.queryOptions())
  return data ? <Fields key={JSON.stringify(data)} saved={data} on={on} /> : null
}

function Fields({ saved, on }: { saved: Rules; on: State['channels'] }) {
  const [now, setNow] = React.useState({ ...saved, words: saved.words.join(', ') })
  const [busy, one] = useOneAtATime()
  const words = now.words.split(/[,\n]/).flatMap((w) => w.trim() || [])
  const fb = on.some((c) => c.platform === 'facebook')
  const changed =
    now.numbers !== saved.numbers ||
    now.links !== saved.links ||
    words.join() !== saved.words.join()
  return (
    <section className="card">
      <form
        onSubmit={(e) => {
          e.preventDefault()
          void one(() => act(api.inbox.setHiding({ ...now, words }), 'Saved for comments to come'))
        }}
      >
        <div className="card-h">
          <h3>Hide comments for me</h3>
          <p>
            Other people no longer see a comment that has one of these, a few minutes after it is
            written{fb && ' (on Facebook, friends of whoever wrote it still do)'}. It still comes to
            your Inbox, where you can answer it or show it again. Works on {names(on)}.
          </p>
        </div>
        <div className="card-b">
          <div className="row">
            <span className="grow">
              Phone numbers{' '}
              <span className="muted small">so rivals do not call your customers</span>
            </span>
            <Switch
              on={now.numbers}
              label="Hide comments with a phone number"
              onChange={(numbers) => setNow({ ...now, numbers })}
            />
          </div>
          <div className="row">
            <span className="grow">Links</span>
            <Switch
              on={now.links}
              label="Hide comments with a link"
              onChange={(links) => setNow({ ...now, links })}
            />
          </div>
          <label className="field">
            <span className="flabel">Words to hide</span>
            <textarea
              className="input"
              rows={2}
              maxLength={5000}
              placeholder="crypto, win a prize"
              value={now.words}
              onChange={(e) => setNow({ ...now, words: e.target.value })}
            />
            <span className="fhelp">With a comma between them.</span>
          </label>
          <div>
            <button type="submit" className="btn sm" disabled={busy || !changed}>
              Save what to hide
            </button>
          </div>
        </div>
      </form>
    </section>
  )
}
