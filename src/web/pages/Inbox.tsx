import { useQuery } from '@tanstack/react-query'
import * as React from 'react'

import { useApp } from '../ctx'
import { ago, api, orpc, queryClient, when } from '../lib'
import { act, Icon, Tile } from '../ui'

export function Inbox() {
  const { state, tz, canDraft, canWrite } = useApp()
  const [filter, setFilter] = React.useState<'all' | 'unread' | 'done'>('all')
  const [channel, setChannel] = React.useState<string | undefined>()
  const [sel, setSel] = React.useState<string | null>(null)
  const [reply, setReply] = React.useState('')
  const [busy, setBusy] = React.useState(false)
  const q = useQuery({
    ...orpc.inbox.threads.queryOptions({ input: { filter, channel } }),
    refetchInterval: 60_000,
  })
  const threads = q.data?.threads ?? []
  const counts = q.data?.counts
  const cur = sel ?? threads[0]?.key ?? null
  const t = useQuery({
    ...orpc.inbox.thread.queryOptions({ input: { key: cur ?? '' } }),
    enabled: !!cur,
  })
  const th = t.data
  const chName = (id: string) => state.channels.find((c) => c.id === id)?.name ?? id
  const chShort = (id: string) => state.channels.find((c) => c.id === id)?.short ?? id
  // Reading marks it read: update the badge and the list, not the thread just loaded.
  React.useEffect(() => {
    if (!t.data) return
    void queryClient.invalidateQueries({ queryKey: orpc.state.key() })
    void queryClient.invalidateQueries({ queryKey: orpc.inbox.threads.key() })
  }, [t.data?.key])

  async function send(e: React.FormEvent) {
    e.preventDefault()
    if (!cur || !reply.trim()) return
    setBusy(true)
    if (await act(api.inbox.reply({ key: cur, text: reply }), 'Reply sent')) setReply('')
    setBusy(false)
  }
  async function done() {
    if (!th) return
    const msg = th.done ? 'Moved back to the inbox' : 'Marked as done'
    if (await act(api.inbox.setDone({ key: th.key, done: !th.done }), msg)) setSel(null)
  }
  const sync = () => act(api.inbox.sync(), (r) => (r.added ? `${r.added} new` : 'No new replies'))

  const filters: [typeof filter, string, number][] = [
    ['all', 'Open', counts?.all ?? 0],
    ['unread', 'Unread', counts?.unread ?? 0],
    ['done', 'Done', counts?.done ?? 0],
  ]
  return (
    <div className="ib">
      <div className="ib-filters">
        {filters.map(([f, l, n]) => (
          <button
            key={f}
            type="button"
            className={filter === f && !channel ? 'fi fi-on' : 'fi'}
            onClick={() => {
              setFilter(f)
              setChannel(undefined)
              setSel(null)
            }}
          >
            <span>{l}</span>
            <span className="fcount">{n}</span>
          </button>
        ))}
        <div className="fsec">Channels</div>
        {state.channels
          .filter((c) => c.enabled)
          .map((c) => (
            <button
              key={c.id}
              type="button"
              className={channel === c.id ? 'fi fi-on' : 'fi'}
              onClick={() => {
                setChannel(c.id)
                setFilter('all')
                setSel(null)
              }}
            >
              <Tile id={c.id} short={c.short} size="sm" />
              <span>{c.name}</span>
              <span className="fcount">{counts?.byChannel[c.id] ?? 0}</span>
            </button>
          ))}
        {canDraft && (
          <button type="button" className="fi" onClick={sync}>
            <Icon n="undo" />
            <span>Check for replies</span>
          </button>
        )}
      </div>
      <div className="ib-list">
        {threads.map((x) => (
          <button
            key={x.key}
            type="button"
            className={x.key === cur ? 'th th-on' : 'th'}
            onClick={() => {
              setSel(x.key)
              setReply('')
            }}
          >
            <Tile id={x.channelId} short={chShort(x.channelId)} size="sm" />
            <span className="th-meta">
              <span className="th-top">
                <span className="th-author">{x.author}</span>
                <span className="th-time">{ago(x.at)}</span>
              </span>
              <span className="th-snip">{x.snippet}</span>
            </span>
            {x.unread && (
              <>
                <span className="udot"></span>
                <span className="sr">Unread</span>
              </>
            )}
          </button>
        ))}
        {!threads.length && (
          <div className="empty">
            {filter === 'done' ? 'Nothing marked done.' : 'All caught up.'}
          </div>
        )}
      </div>
      <div className="ib-pane">
        {th ? (
          <>
            <div className="ib-head">
              <span className="av">
                {th.author[0]}
                <Tile id={th.channelId} short={chShort(th.channelId)} size="sm" />
              </span>
              <div className="grow">
                <div className="th-author">{th.author}</div>
                <div className="muted small">
                  {th.handle ? `${th.handle} · ` : ''}
                  {chName(th.channelId)}
                </div>
              </div>
              {canDraft && (
                <button type="button" className="btn sm" onClick={done}>
                  <Icon n="check" /> {th.done ? 'Reopen' : 'Done'}
                </button>
              )}
            </div>
            <div className="ib-thread">
              {th.postText && (
                <div className="ctx">
                  <div className="ctx-l">Your post on {chName(th.channelId)}</div>
                  <div>{th.postText}</div>
                </div>
              )}
              {th.messages.map((m) => (
                <div key={m.id} className={m.mine ? 'msg msg-me' : 'msg'}>
                  <span className="av">{m.author[0]}</span>
                  <div>
                    <div className="bubble">{m.text}</div>
                    <div className="mtime">
                      {m.mine ? 'You' : m.author} · {when(m.at, tz)}
                    </div>
                  </div>
                </div>
              ))}
            </div>
            {canWrite && (
              <form className="replybox" onSubmit={send}>
                <label className="sr" htmlFor="reply-in">
                  Reply
                </label>
                <input
                  id="reply-in"
                  value={reply}
                  onChange={(e) => setReply(e.target.value)}
                  placeholder="Write a reply…"
                />
                <div className="replybar">
                  <span className="muted small">
                    Replies as {state.general.workspaceName} on {chName(th.channelId)}
                  </span>
                  <button className="btn primary sm" type="submit" disabled={busy || !reply.trim()}>
                    <Icon n="plane" /> Send
                  </button>
                </div>
              </form>
            )}
          </>
        ) : (
          <div className="empty">Pick a conversation.</div>
        )}
      </div>
    </div>
  )
}
