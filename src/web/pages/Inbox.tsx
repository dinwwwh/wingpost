import { keepPreviousData, useQuery } from '@tanstack/react-query'
import * as React from 'react'

import { withoutMarkdown } from '../../app/markdown'
import { andList } from '../../core/words'
import { PageLink, PickOne, tooMany, useApp, useRoute } from '../ctx'
import {
  accountName,
  ago,
  api,
  byReason,
  hasInboxRules,
  initial,
  isPhone,
  orpc,
  refresh,
  showDetail,
} from '../lib'
import {
  act,
  BackToList,
  Find,
  Icon,
  Tile,
  toastError,
  useFocusNew,
  useInPlaceOfList,
  useKept,
  useOneAtATime,
  useSettled,
} from '../ui'
import { InviteBox, Msg, ReplyBox } from './Conversation'
import { Thumb } from './Media'

const FILTERS = [
  ['all', 'Open'],
  ['unread', 'Unread'],
  ['done', 'Done'],
] as const
/** Conversations listed at first, and added by each Show older. */
const PAGE = 100

export function Inbox() {
  const { state, canDraft, canWrite, canFull } = useApp()
  const { go } = useRoute()
  // Only accounts that are connected can get replies.
  const listening = state.channels.filter((c) => c.enabled && c.replies && c.account)
  const [filter, setFilter] = useKept<(typeof FILTERS)[number][0]>('filter', 'all')
  /** One channel, or a group of them. */
  const [channel, setChannel] = useKept<string | undefined>('channel', undefined)
  const groups = state.groups.filter((g) => listening.some((c) => g.channels.includes(c.id)))
  // One removed meanwhile leaves all of them.
  const channels = [...groups, ...listening.map((c) => ({ id: c.id, channels: [c.id] }))].find(
    (x) => x.id === channel,
  )?.channels
  // A notification opens its conversation: ?c=<key>, and a post those about it: ?about=<id>.
  const [query] = React.useState(() => new URLSearchParams(location.search))
  const asked = query.get('c')
  /** Only conversations about this post. */
  const [about, setAbout] = useKept('about', query.get('about') ?? undefined)
  // Opened once: a reload keeps the page. Before a phone's step for it: Back leads to the list.
  React.useLayoutEffect(() => {
    if (location.search) history.replaceState(history.state, '', location.pathname)
  }, [])
  const [sel, setSel] = React.useState<string | null>(asked)
  const [limit, setLimit] = useKept('limit', PAGE)
  const [words, setWords] = useKept('words', '')
  const find = useSettled(words).trim() || undefined
  // The list stays while more of it loads.
  const q = useQuery({
    ...orpc.inbox.threads.queryOptions({
      input: { filter, channels, post: about, limit, q: find },
    }),
    refetchInterval: 60_000,
    placeholderData: keepPreviousData,
  })
  // Those of one post show at once, from the list there was.
  const threads = (q.data?.threads ?? []).filter((x) => !about || x.postId === about)
  const focusNew = useFocusNew('.th', q.isPlaceholderData)
  // Under Unread, and for the replies to one post or on some channels: they may be hundreds.
  const canRead =
    canDraft &&
    !find &&
    (filter === 'unread' || !!about || !!channels) &&
    threads.filter((x) => x.unread).length > 1
  // None until they load: 0 would say there are no replies.
  const counts = q.data?.counts
  // Side by side, the newest conversation opens at once. On a phone the conversation takes the
  // place of the list, so it opens only when tapped (opening one marks it read).
  const phone = isPhone()
  // While another filter's list loads, the old list's first one is not opened (that marks it read).
  const cur = sel ?? (phone || q.isPlaceholderData ? null : (threads[0]?.key ?? null))
  const page = React.useRef<HTMLDivElement>(null)
  const close = () => setSel(null)
  useInPlaceOfList(page, !!cur, close)
  // The one opened by itself stays open when a newer conversation comes in.
  if (!sel && cur && !q.isPlaceholderData) setSel(cur)
  const at = threads.findIndex((x) => x.key === cur)
  const listed = threads[at]
  // The ones below and above it, as last seen: read under Unread, it leaves the list.
  const beside = React.useRef<(string | undefined)[]>([])
  React.useEffect(() => {
    if (at >= 0) beside.current = [threads[at + 1]?.key, threads[at - 1]?.key]
  })
  const t = useQuery({
    ...orpc.inbox.thread.queryOptions({ input: { key: cur ?? '' } }),
    enabled: !!cur,
    // Off the list (read under Unread, or left out by a search), nothing there says a message came.
    refetchInterval: listed ? false : 60_000,
  })
  // Gone meanwhile (its channel removed on another device): it closes.
  const gone = (t.error as { code?: string } | null)?.code === 'NOT_FOUND'
  const th = gone ? undefined : t.data
  // Again once the conversation has loaded: before, the page may be too short to scroll that far.
  const pane = React.useRef<HTMLDivElement>(null)
  const list = React.useRef<HTMLDivElement>(null)
  const box = React.useRef<HTMLFormElement>(null)
  // Only one the person picked brings the page to it: on a tablet the conversation sits under the
  // list, and the newest one opening by itself would scroll the list away.
  const tapped = React.useRef(!!asked)
  const reveal = () => {
    if (sel && tapped.current) showDetail(pane.current)
    // A long conversation opens at its newest message, with the reply box in view.
    const el = list.current
    if (el && phone && sel)
      (box.current ?? el.lastElementChild)?.scrollIntoView({ block: 'nearest' })
  }
  // And once the list has: opened from a notification, the conversation can be there before it.
  React.useEffect(reveal, [sel, th?.key, !!q.data])
  // Side by side, the conversation scrolls in its own pane: to the newest message, also when one is
  // sent or comes in.
  React.useEffect(() => {
    const el = list.current
    if (el && !phone) el.scrollTop = el.scrollHeight
  }, [th?.key, th?.messages.length])
  const chan = (id: string) => state.channels.find((c) => c.id === id)
  const chName = (id: string) => chan(id)?.name ?? id
  const chTile = (id: string) => {
    const c = chan(id)
    return <Tile id={c?.platform ?? id} short={c?.short ?? id} size="sm" title={c?.name} />
  }
  // A new message in the open conversation, or a reply an agent wrote, seen in the list: load it
  // here too (a late one can be dated before the last, so its count says it came).
  React.useEffect(() => {
    if (th?.key === cur) void t.refetch()
  }, [listed?.at.getTime(), listed?.count, listed?.suggestion?.text, listed?.invite])
  // Reading one marks it read (Draft and up): update the badge and the list, not the thread just loaded.
  React.useEffect(() => {
    if (!t.data || !canDraft) return
    void refresh(orpc.state.key())
    if (listed?.unread) void refresh(orpc.inbox.threads.key())
  }, [t.dataUpdatedAt])

  async function done() {
    if (!th) return
    const want = !th.done
    let moved = false
    const ok = await act(api.inbox.setDone({ key: th.key, done: want, seen: th.latest }), (r) => {
      moved = r.done === want
      if (!moved) return 'A new message came in, so it stays open'
      return want ? 'Marked as done' : 'Moved back to the inbox'
    })
    if (!ok) return
    // The list without it first: else the one just moved would open again.
    const left = (await q.refetch()).data?.threads ?? []
    if (!moved) return
    // Side by side, the next one down opens, or at the end the one above.
    const next = beside.current.find((k) => left.some((x) => x.key === k))
    // Another one opened meanwhile stays open.
    setSel((s) => (s === th.key ? (!phone && next) || null : s))
    // The next conversation opens in its place, and Done goes while it loads: the keyboard stays
    // in the pane, not at the top of the page.
    if (
      !document.activeElement ||
      document.activeElement === document.body ||
      pane.current?.contains(document.activeElement)
    )
      pane.current?.focus()
  }
  /** Every unread conversation here, also those not listed yet; one that came in since stays unread. */
  async function readAll() {
    const those = { newest: q.data!.newest!, post: about, channels }
    if (await act(api.inbox.markAllRead(those), 'Marked as read'))
      // The button went with the list.
      pane.current?.focus()
  }
  // It asks every platform, so it can take a while: it says so, and a second click waits for it.
  const [checking, one] = useOneAtATime()
  const sync = () =>
    act(api.inbox.sync(), (r) => {
      const one = r.off.length === 1
      const said = [
        r.added
          ? `${r.added} new ${r.added === 1 ? 'reply' : 'replies'}`
          : !r.failed.length && 'No new replies',
        r.failed.length && `${andList(r.failed)} could not be checked`,
        r.off.length &&
          `${andList(r.off)} ${one ? 'was' : 'were'} not checked: ${one ? 'its' : 'their'} reply checks are off`,
      ].filter(Boolean)
      const all = said.join('. ') + (r.failed.length || r.off.length ? '.' : '')
      if (r.added || !r.failed.length) return all
      toastError(new Error(all))
    })

  /** Open conversations on these channels. */
  const inAll = (ids: string[]) => ids.reduce((n, id) => n + (counts?.byChannel[id] ?? 0), 0)
  const show = (f: typeof filter, c?: string) => {
    setFilter(f)
    setChannel(c)
    setSel(null)
    setLimit(PAGE)
  }
  return (
    <div className="ib" ref={page}>
      <div className="ib-filters">
        {FILTERS.map(([f, l]) => (
          <button
            key={f}
            type="button"
            className={filter === f && !channels ? 'fi fi-on' : 'fi'}
            aria-pressed={filter === f && !channels}
            onClick={() => show(f)}
          >
            <span>{l}</span>
            <span className="fcount">{counts?.[f]}</span>
          </button>
        ))}
        <div className="fsec">Channels</div>
        {tooMany(groups, listening) ? (
          <PickOne
            groups={groups}
            channels={listening}
            value={channels && channel}
            onChange={(id) => show('all', id)}
            count={inAll}
          />
        ) : (
          <>
            {groups.map((g) => (
              <button
                key={g.id}
                type="button"
                className={channel === g.id ? 'fi fi-on' : 'fi'}
                aria-pressed={channel === g.id}
                onClick={() => show('all', g.id)}
              >
                <span className="one-line">{g.name}</span>
                <span className="fcount">{counts && inAll(g.channels)}</span>
              </button>
            ))}
            {listening.map((c) => (
              <button
                key={c.id}
                type="button"
                className={channel === c.id ? 'fi fi-on' : 'fi'}
                aria-pressed={channel === c.id}
                title={accountName(c)}
                onClick={() => show('all', c.id)}
              >
                <Tile id={c.platform} short={c.short} size="sm" title={c.name} />
                <span className="one-line">{accountName(c)}</span>
                <span className="fcount">{counts && (counts.byChannel[c.id] ?? 0)}</span>
              </button>
            ))}
          </>
        )}
        {canWrite && listening.length > 0 && (
          <button
            type="button"
            className="fi fi-check"
            aria-disabled={checking}
            onClick={() => void one(sync)}
          >
            <Icon n="undo" />
            <span>{checking ? 'Checking…' : 'Check for replies'}</span>
          </button>
        )}
        {canFull && hasInboxRules(state.channels) && (
          <PageLink to="settings/inbox" on={false} className="fi">
            <Icon n="gear" />
            <span>Hide or find by words</span>
          </PageLink>
        )}
      </div>
      <div className="ib-list">
        <Find value={words} onChange={setWords} what="conversations" />
        {about && (
          <div className="ib-about" role="status">
            <span className="grow one-line">
              Replies to{' '}
              {threads[0]?.postText ? `“${withoutMarkdown(threads[0].postText)}”` : 'one post'}
            </span>
            <button type="button" className="btn sm" onClick={() => setAbout(undefined)}>
              Show all
            </button>
          </div>
        )}
        {byReason(
          listening.flatMap((c) => (c.inboxError ? { name: c.name, error: c.inboxError } : [])),
        ).map((f) => (
          <div key={f.error} className="qpaused" role="status">
            <Icon n="warn" />
            <span className="grow">
              Replies on {f.names} could not be checked: {f.error}
            </span>
          </div>
        ))}
        {canRead && (
          <div className="ib-more">
            <button type="button" className="btn sm" onClick={() => void readAll()}>
              Mark {about || channels ? 'these' : 'all'} as read
            </button>
          </div>
        )}
        {threads.map((x) => (
          <button
            key={x.key}
            type="button"
            className={x.key === cur ? 'th th-on' : 'th'}
            aria-pressed={x.key === cur}
            onClick={() => {
              tapped.current = true
              // Open already, but maybe out of view under the list.
              if (x.key === sel) reveal()
              setSel(x.key)
            }}
          >
            {chTile(x.channelId)}
            <span className="th-meta">
              <span className="th-top">
                <span className="th-author">{x.author}</span>
                <span className="th-time">{ago(x.at)}</span>
              </span>
              <span className="th-snip">
                {x.mine && 'You: '}
                <bdi>{x.snippet}</bdi>
              </span>
              {x.foundBy && <span className="muted small one-line">Has “{x.foundBy}”</span>}
              {x.suggestion && (
                <span className="muted small one-line">{x.suggestion.by} wrote a reply</span>
              )}
            </span>
            {x.unread && (
              <>
                <span className="udot"></span>
                <span className="sr">Unread</span>
              </>
            )}
          </button>
        ))}
        {q.data && !q.isPlaceholderData && !threads.length && (
          <div className="empty">
            {find ? (
              'No conversation here has these words.'
            ) : filter === 'done' ? (
              'Nothing marked done.'
            ) : about ? (
              'No open conversation about this post.'
            ) : listening.length ? (
              'All caught up.'
            ) : (
              <>
                No channel gets replies yet.{' '}
                {canFull && (
                  <button type="button" className="link" onClick={() => go('settings/channels')}>
                    Set up channels
                  </button>
                )}
              </>
            )}
          </div>
        )}
        {q.data?.more && (
          <div className="ib-more">
            <button
              type="button"
              className="btn sm"
              // Not disabled while loading: that would drop the focus.
              aria-disabled={q.isPlaceholderData}
              onClick={() => {
                if (q.isPlaceholderData) return
                focusNew()
                setLimit(limit + PAGE)
              }}
            >
              Show older
            </button>
          </div>
        )}
      </div>
      {/* On a phone there is no pane until a conversation is tapped. */}
      {(cur || !phone) && (
        <div className="ib-pane" ref={pane} tabIndex={-1}>
          <BackToList what="All conversations" onClick={close} />
          {th ? (
            <>
              <div className="ib-head">
                <span className="av">
                  <span aria-hidden="true">{initial(th.author)}</span>
                  {chTile(th.channelId)}
                </span>
                <div className="grow">
                  <div className="th-author">{th.author}</div>
                  <div className="muted small">
                    {th.handle ? `${th.handle} · ` : ''}
                    {chName(th.channelId)}
                  </div>
                </div>
                {canDraft && (
                  <button
                    type="button"
                    className="btn sm"
                    // The second click of a double-click would finish the next conversation too.
                    onClick={(e) => e.detail < 2 && void done()}
                  >
                    <Icon n="check" /> {th.done ? 'Reopen' : 'Done'}
                  </button>
                )}
              </div>
              {/* A new message is read out; another conversation is a new log, not read out whole. */}
              <div className="ib-thread" ref={list} role="log" key={th.key}>
                {th.foundBy && (
                  <p className="muted small">
                    Found by your word “{th.foundBy}”. They did not write to you.
                  </p>
                )}
                {(th.postText || th.post) && (
                  <div className="ctx ctx-post">
                    {th.post?.file && (
                      <span className="ctx-pic">
                        <Thumb m={th.post.file} size={20} />
                      </span>
                    )}
                    <div className="grow">
                      <div className="ctx-l">
                        Your post on {chName(th.channelId)}
                        {th.post?.url && (
                          <>
                            {' · '}
                            <a className="link" href={th.post.url} target="_blank" rel="noreferrer">
                              Open it there
                            </a>
                          </>
                        )}
                        {th.postId && th.postId !== about && (
                          <>
                            {' · '}
                            <button
                              type="button"
                              className="link"
                              onClick={() => {
                                show('all')
                                setAbout(th.postId!)
                                setSel(phone ? null : th.key)
                                if (!phone) return
                                // Another list, from its top. Its step stays: going back off it,
                                // the browser would scroll to where the last list was.
                                history.replaceState(null, '')
                                setTimeout(() => scrollTo(0, 0))
                              }}
                            >
                              All its replies
                            </button>
                          </>
                        )}
                      </div>
                      <div className="ctx-t">{withoutMarkdown(th.postText ?? '')}</div>
                    </div>
                  </div>
                )}
                {th.messages.map((m) => (
                  <Msg key={m.id} m={m} th={th} channel={chName(th.channelId)} />
                ))}
              </div>
              {th.invite && <InviteBox th={th} />}
              {th.onlyThere && !th.invite && (
                <p className="muted small ib-note">
                  {chan(th.channelId)?.name} lets no app answer this.{' '}
                  {th.messages[0].url && (
                    <a className="link" href={th.messages[0].url} target="_blank" rel="noreferrer">
                      Answer it there
                    </a>
                  )}
                </p>
              )}
              {chan(th.channelId) && !th.onlyThere && (
                <ReplyBox
                  key={`reply to ${th.key}`}
                  th={th}
                  channel={chan(th.channelId)!}
                  form={box}
                  toPane={() => pane.current?.focus()}
                  done={done}
                />
              )}
            </>
          ) : (
            // The open one is gone. Not while one loads: the newest opens by itself.
            t.isError && !phone && <div className="empty">Pick a conversation.</div>
          )}
        </div>
      )}
    </div>
  )
}
