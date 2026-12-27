import { keepPreviousData, useQuery } from '@tanstack/react-query'
import * as React from 'react'
import { flushSync } from 'react-dom'

import { LINK_RE } from '../../app/platforms/count'
import { useApp, useRoute } from '../ctx'
import {
  accountName,
  ago,
  api,
  BASE,
  countFor,
  initial,
  isPhone,
  MAX_ALT,
  orpc,
  PHOTO_TYPES,
  refresh,
  showDetail,
  url,
  when,
  withMention,
} from '../lib'
import { act, ConfirmButton, Find, Icon, Tile, useFocusNew, useOneAtATime, useSettled } from '../ui'
import { Thumb, type Uploaded, useUploads } from './Media'
import { SavedTexts } from './SavedTexts'

const FILTERS = [
  ['all', 'Open'],
  ['unread', 'Unread'],
  ['done', 'Done'],
] as const
/** Conversations listed at first, and added by each Show older. */
const PAGE = 100

const kept: Record<string, Record<string, any>> = {}
const showing = new Set<() => void>()
const show = (again: () => void) => {
  showing.add(again)
  return () => void showing.delete(again)
}
/**
 * Something for each conversation, kept in this tab while another page is open, or the page is
 * reloaded. A change that comes once the Inbox is closed (a photo that was going up) is kept too.
 */
function useKept<T>(name: string) {
  const at = BASE + name
  const read = (): Record<string, T> => {
    try {
      return (kept[at] ??= JSON.parse(sessionStorage.getItem(at) ?? '{}') ?? {})
    } catch {
      return (kept[at] = {})
    }
  }
  const change = (to: (all: Record<string, T>) => Record<string, T>) => {
    kept[at] = to(read())
    try {
      sessionStorage.setItem(at, JSON.stringify(kept[at]))
    } catch {} // private browsing with storage off: kept until a reload
    for (const again of showing) again()
  }
  return [React.useSyncExternalStore(show, read), change] as const
}

type Message = Awaited<ReturnType<typeof api.inbox.thread>>['messages'][number]

/** A photo or video in a reply. Without its picture (the platform's address for it ended), its name. */
function ReplyFile({ src, f }: { src: string; f: Message['files'][number] }) {
  const [none, setNone] = React.useState(!f.shown)
  const name = { photo: 'Photo', video: 'Video', gif: 'GIF' }[f.kind]
  return (
    <>
      {!none && <img src={src} alt={f.alt || name} loading="lazy" onError={() => setNone(true)} />}
      {(none || f.kind !== 'photo') && (
        <span className="msg-kind">
          <Icon n={f.kind === 'photo' ? 'image' : 'video'} size={14} /> {name}
          {none && f.alt && `: ${f.alt}`}
        </span>
      )}
    </>
  )
}

/** What someone wrote, with its links to press. */
function Said({ text }: { text: string }) {
  const out: React.ReactNode[] = []
  let last = 0
  for (const m of text.matchAll(LINK_RE)) {
    out.push(
      text.slice(last, m.index),
      <a key={m.index} href={m[0]} target="_blank" rel="noreferrer">
        {m[0]}
      </a>,
    )
    last = m.index + m[0].length
  }
  return (
    <div className="bubble">
      {out}
      {text.slice(last)}
    </div>
  )
}

const Files = ({ m }: { m: Message }) => (
  <div className="msg-files">
    {m.files.map((f, i) => {
      const file = <ReplyFile src={url(`reply/${m.id}/${i}`)} f={f} />
      // Its full size, or the video itself, is on the platform.
      return m.url ? (
        <a key={i} href={m.url} target="_blank" rel="noreferrer">
          {file}
        </a>
      ) : (
        <span key={i}>{file}</span>
      )
    })}
  </div>
)

export function Inbox() {
  const { state, tz, canDraft, canWrite, canFull } = useApp()
  const { go } = useRoute()
  // Only accounts that are connected can get replies.
  const listening = state.channels.filter((c) => c.enabled && c.replies && c.account)
  const [filter, setFilter] = React.useState<(typeof FILTERS)[number][0]>('all')
  const [channel, setChannel] = React.useState<string | undefined>()
  // A notification opens its conversation: ?c=<key>, and a post those about it: ?about=<id>.
  const [query] = React.useState(() => new URLSearchParams(location.search))
  const asked = query.get('c')
  /** Only conversations about this post. */
  const [about, setAbout] = React.useState(query.get('about') ?? undefined)
  // Opened once: a reload keeps the page.
  React.useEffect(() => {
    if (location.search) history.replaceState(history.state, '', location.pathname)
  }, [])
  const [sel, setSel] = React.useState<string | null>(asked)
  // Each conversation keeps its own unsent reply, so words meant for one never go to another.
  const [drafts, setDrafts] = useKept<string>('replies')
  const [photos, setPhotos] = useKept<Uploaded>('reply-photos')
  const { percent, upload } = useUploads()
  const pick = React.useRef<HTMLInputElement>(null)
  const [busy, setBusy] = React.useState(false)
  const [savedOpen, setSavedOpen] = React.useState(false)
  const [limit, setLimit] = React.useState(PAGE)
  const [words, setWords] = React.useState('')
  const find = useSettled(words).trim() || undefined
  // The list stays while more of it loads.
  const q = useQuery({
    ...orpc.inbox.threads.queryOptions({ input: { filter, channel, post: about, limit, q: find } }),
    refetchInterval: 60_000,
    placeholderData: keepPreviousData,
  })
  // Those of one post show at once, from the list there was.
  const threads = (q.data?.threads ?? []).filter((x) => !about || x.postId === about)
  const focusNew = useFocusNew('.th', q.isPlaceholderData)
  // None until they load: 0 would say there are no replies.
  const counts = q.data?.counts
  // Side by side, the newest conversation opens at once. On a phone the conversation sits under
  // the list, so it opens only when tapped (opening one marks it read).
  const phone = isPhone()
  // While another filter's list loads, the old list's first one is not opened (that marks it read).
  const cur = sel ?? (phone || q.isPlaceholderData ? null : (threads[0]?.key ?? null))
  // The one opened by itself stays open when a newer conversation comes in.
  if (!sel && cur && !q.isPlaceholderData) setSel(cur)
  const reply = (cur && drafts[cur]) || ''
  const setReply = (text: string) => cur && setDrafts((d) => ({ ...d, [cur]: text }))
  const photo = cur ? photos[cur] : undefined
  const setPhoto = (key: string, m?: Uploaded) =>
    setPhotos(({ [key]: _, ...rest }) => (m ? { ...rest, [key]: m } : rest))
  /** Puts the first of these files with the reply. */
  const addPhoto = (files: FileList | null) => {
    if (cur && files?.length && percent === null)
      void upload([...files].slice(0, 1), ([m]) => {
        if (m) setPhoto(cur, m)
      })
  }
  const listed = threads.find((x) => x.key === cur)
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
  }, [listed?.at.getTime(), listed?.count, listed?.suggestion?.text])
  // Reading one marks it read (Draft and up): update the badge and the list, not the thread just loaded.
  React.useEffect(() => {
    if (!t.data || !canDraft) return
    void refresh(orpc.state.key())
    if (listed?.unread) void refresh(orpc.inbox.threads.key())
  }, [t.dataUpdatedAt])

  async function send(text: string, photo?: Uploaded) {
    if (!cur || !(text.trim() || photo) || busy || percent !== null) return false
    setBusy(true)
    const key = cur
    const ok = await act(
      api.inbox.reply({
        key,
        text,
        seen: th?.latest,
        photo: photo && { id: photo.id, alt: photo.alt },
      }),
      'Reply sent',
    )
    if (ok) {
      // Another one picked while it was on its way stays.
      setPhotos(({ [key]: now, ...rest }) =>
        now && now !== photo ? { ...rest, [key]: now } : rest,
      )
      // Words typed while it was on its way stay. At once: a key pressed before the box shows it
      // would put the sent words back.
      flushSync(() =>
        setDrafts(({ [key]: now = '', ...rest }) => {
          const more = now.startsWith(text) ? now.slice(text.length).trimStart() : now
          return more ? { ...rest, [key]: more } : rest
        }),
      )
    }
    setBusy(false)
    return ok
  }
  /** It leaves the inbox too, but stays open here, to show it again. */
  const hide = (m: { id: string; hidden: boolean }) =>
    act(
      api.inbox.hide({ id: m.id, on: !m.hidden }),
      `${m.hidden ? 'Shown to everyone again' : 'Hidden from other people'} on ${chName(th!.channelId)}`,
    )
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
    await q.refetch()
    if (!moved) return
    // Another one opened meanwhile stays open.
    setSel((s) => (s === th.key ? null : s))
    // The next conversation opens in its place, and Done goes while it loads: the keyboard stays
    // in the pane, not at the top of the page.
    if (
      !document.activeElement ||
      document.activeElement === document.body ||
      pane.current?.contains(document.activeElement)
    )
      pane.current?.focus()
  }
  /** Every unread conversation, also those not listed yet; one that came in since stays unread. */
  async function readAll() {
    if (await act(api.inbox.markAllRead({ newest: q.data!.newest! }), 'All marked as read'))
      // The button went with the list.
      pane.current?.focus()
  }
  // Characters left in the reply, shown once it gets close to the channel's limit.
  const replyC = th ? chan(th.channelId) : undefined
  // Counted as sent: some platforms name the person first.
  const left = replyC
    ? replyC.commentLimit -
      countFor(
        replyC.look,
        withMention(th?.mention, reply, replyC.account?.handle?.split('@')[2]),
      ) -
      countFor(replyC.look, th?.warning ?? '')
    : Infinity
  const canSend = !busy && percent === null && !!(reply.trim() || photo) && left >= 0
  // It asks every platform, so it can take a while: it says so, and a second click waits for it.
  const [checking, one] = useOneAtATime()
  const [liking, oneLike] = useOneAtATime()
  const sync = () =>
    act(api.inbox.sync(), (r) => {
      const one = r.off.length === 1
      const said = [
        r.added
          ? `${r.added} new ${r.added === 1 ? 'reply' : 'replies'}`
          : !r.failed.length && 'No new replies',
        r.failed.length && `${r.failed.join(' and ')} could not be checked`,
        r.off.length &&
          `${r.off.join(' and ')} ${one ? 'was' : 'were'} not checked: ${one ? 'its' : 'their'} reply checks are off`,
      ].filter(Boolean)
      return said.join('. ') + (r.failed.length || r.off.length ? '.' : '')
    })

  const show = (f: typeof filter, c?: string) => {
    setFilter(f)
    setChannel(c)
    setSel(null)
    setLimit(PAGE)
  }
  return (
    <div className="ib">
      <div className="ib-filters">
        {FILTERS.map(([f, l]) => (
          <button
            key={f}
            type="button"
            className={filter === f && !channel ? 'fi fi-on' : 'fi'}
            aria-pressed={filter === f && !channel}
            onClick={() => show(f)}
          >
            <span>{l}</span>
            <span className="fcount">{counts?.[f]}</span>
          </button>
        ))}
        <div className="fsec">Channels</div>
        {listening.map((c) => (
          <button
            key={c.id}
            type="button"
            className={channel === c.id ? 'fi fi-on' : 'fi'}
            aria-pressed={channel === c.id}
            title={accountName(c)}
            onClick={() => show('all', c.id)}
          >
            <Tile id={c.platform} short={c.short} size="sm" />
            <span className="one-line">{accountName(c)}</span>
            <span className="fcount">{counts && (counts.byChannel[c.id] ?? 0)}</span>
          </button>
        ))}
        {canWrite && listening.length > 0 && (
          <button
            type="button"
            className="fi"
            aria-disabled={checking}
            onClick={() => void one(sync)}
          >
            <Icon n="undo" />
            <span>{checking ? 'Checking…' : 'Check for replies'}</span>
          </button>
        )}
      </div>
      <div className="ib-list">
        <Find value={words} onChange={setWords} what="conversations" />
        {about && (
          <div className="ib-about" role="status">
            <span className="grow one-line">
              Replies to {threads[0]?.postText ? `“${threads[0].postText}”` : 'one post'}
            </span>
            <button type="button" className="btn sm" onClick={() => setAbout(undefined)}>
              Show all
            </button>
          </div>
        )}
        {listening
          .filter((c) => c.inboxError)
          .map((c) => (
            <div key={c.id} className="qpaused" role="status">
              <Icon n="warn" />
              <span className="grow">
                Replies on {c.name} could not be checked: {c.inboxError}
              </span>
            </div>
          ))}
        {filter === 'unread' && !find && !about && canDraft && threads.length > 1 && (
          <div className="ib-more">
            <button type="button" className="btn sm" onClick={() => void readAll()}>
              Mark all as read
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
              <span className="th-snip">{x.snippet}</span>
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
      {/* On a phone the conversation opens under the list, so there is no pane until one is tapped. */}
      {(cur || !phone) && (
        <div className="ib-pane" ref={pane} tabIndex={-1}>
          {th ? (
            <>
              <div className="ib-head">
                <span className="av">
                  {initial(th.author)}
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
                                setSel(th.key)
                              }}
                            >
                              All its replies
                            </button>
                          </>
                        )}
                      </div>
                      <div className="ctx-t">{th.postText}</div>
                    </div>
                  </div>
                )}
                {th.messages.map((m) => (
                  <div
                    key={m.id}
                    className={m.mine ? 'msg msg-me' : m.hidden ? 'msg msg-hid' : 'msg'}
                  >
                    <span className="av">{initial(m.author)}</span>
                    <div>
                      {m.text && <Said text={m.text} />}
                      {m.files.length > 0 && <Files m={m} />}
                      <div className="mtime">
                        {m.mine ? 'You' : m.author} · {when(m.at, tz)}
                        {m.url && (
                          <a className="like" href={m.url} target="_blank" rel="noreferrer">
                            Open
                            <span className="sr"> this reply on {chName(th.channelId)}</span>
                          </a>
                        )}
                        {canWrite && th.canLike && !m.mine && (
                          <button
                            type="button"
                            className={m.liked ? 'like like-on' : 'like'}
                            aria-disabled={liking}
                            title={m.liked ? 'Take the like back' : undefined}
                            onClick={() =>
                              void oneLike(() => act(api.inbox.like({ id: m.id, on: !m.liked })))
                            }
                          >
                            <Icon n="heart" size={13} /> {m.liked ? 'Liked' : 'Like'}
                          </button>
                        )}
                        {canWrite && th.canDelete && m.mine && (
                          <ConfirmButton
                            className="like"
                            label="Delete this reply"
                            onConfirm={() =>
                              void oneLike(() =>
                                act(
                                  api.inbox.removeReply({ id: m.id }),
                                  `Reply deleted on ${chName(th.channelId)}`,
                                ),
                              )
                            }
                          >
                            Delete
                          </ConfirmButton>
                        )}
                        {canWrite && th.canHide && !m.mine && (
                          <button
                            type="button"
                            className="like"
                            aria-disabled={liking}
                            onClick={() => void oneLike(() => hide(m))}
                          >
                            {m.hidden ? 'Hidden. Show again' : 'Hide'}
                          </button>
                        )}
                      </div>
                    </div>
                  </div>
                ))}
              </div>
              {/* Written by an AI agent: looked over here, then sent as it is or changed first. */}
              {th.suggestion && !reply && !photo && (
                <div className="ctx sug">
                  <div className="ctx-l">{th.suggestion.by} wrote a reply</div>
                  <p>{th.suggestion.text}</p>
                  {canWrite && (
                    <div className="row">
                      <button
                        type="button"
                        className="btn primary sm"
                        disabled={busy}
                        onClick={() => {
                          // Not the reply box: a phone would open its keyboard.
                          pane.current?.focus()
                          void send(th.suggestion!.text)
                        }}
                      >
                        <Icon n="plane" /> Send this reply
                      </button>
                      {!th.done && (
                        <button
                          type="button"
                          className="btn sm"
                          disabled={busy}
                          onClick={async (e) => {
                            if (e.detail > 1) return // as for Done: the next one may be here
                            pane.current?.focus()
                            if (await send(th.suggestion!.text)) await done()
                          }}
                        >
                          Send and done
                        </button>
                      )}
                      <button
                        type="button"
                        className="btn sm"
                        onClick={() => {
                          setReply(th.suggestion!.text)
                          document.getElementById('reply-in')?.focus()
                        }}
                      >
                        Change it
                      </button>
                    </div>
                  )}
                </div>
              )}
              {canWrite && (
                <form
                  className="replybox"
                  ref={box}
                  onSubmit={(e) => {
                    e.preventDefault()
                    if (left < 0) return
                    // Send is off while it sends: the keyboard goes back to the reply box, not the
                    // top of the page.
                    document.getElementById('reply-in')?.focus()
                    void send(reply, photo)
                  }}
                >
                  <label className="sr" htmlFor="reply-in">
                    Reply
                  </label>
                  <textarea
                    id="reply-in"
                    rows={1}
                    value={reply}
                    onChange={(e) => setReply(e.target.value)}
                    aria-describedby={left <= 20 ? 'reply-left' : undefined}
                    // Enter sends, Shift+Enter starts a new line. A touch keyboard has no Shift+Enter:
                    // there Return starts a new line and the Send button sends. The Enter that ends a
                    // word being composed (Vietnamese, Japanese) only ends it; Safari marks it 229.
                    onKeyDown={(e) => {
                      if (
                        e.key === 'Enter' &&
                        !e.shiftKey &&
                        !e.nativeEvent.isComposing &&
                        e.keyCode !== 229 &&
                        !matchMedia('(pointer: coarse)').matches
                      ) {
                        e.preventDefault()
                        e.currentTarget.form?.requestSubmit()
                      }
                    }}
                    onPaste={(e) => {
                      // As in a post: words win over a picture of them.
                      if (!th.canPhoto || e.clipboardData.getData('text/plain')) return
                      if (e.clipboardData.files.length) e.preventDefault()
                      addPhoto(e.clipboardData.files)
                    }}
                    placeholder="Write a reply…"
                  />
                  {savedOpen && (
                    <SavedTexts
                      into={() => document.querySelector<HTMLTextAreaElement>('#reply-in')}
                      onDone={() => setSavedOpen(false)}
                    />
                  )}
                  {photo && (
                    <div className="reply-photo">
                      <span className="ctx-pic">
                        <Thumb m={photo} />
                      </span>
                      <input
                        className="input"
                        type="text"
                        aria-label={`Alt text for ${photo.name}`}
                        placeholder="Alt text"
                        maxLength={MAX_ALT}
                        value={photo.alt}
                        onChange={(e) => setPhoto(th.key, { ...photo, alt: e.target.value })}
                      />
                      <button
                        type="button"
                        className="ghost icon"
                        title="Remove"
                        aria-label={`Remove ${photo.name}`}
                        onClick={() => {
                          setPhoto(th.key)
                          document.getElementById('reply-in')?.focus()
                        }}
                      >
                        <Icon n="x" />
                      </button>
                    </div>
                  )}
                  <div className="replybar">
                    <span className="muted small">
                      {percent !== null
                        ? `Uploading… ${percent}%`
                        : `Replies as ${replyC?.account?.name ?? state.general.workspaceName} on ${chName(th.channelId)}`}
                    </span>
                    {left <= 20 && (
                      <span
                        id="reply-left"
                        className={left < 0 ? 'reply-left ring-over' : 'reply-left'}
                      >
                        {left < 0 ? `${-left} over` : `${left} left`}
                      </span>
                    )}
                    <button className="btn primary sm" type="submit" disabled={!canSend}>
                      <Icon n="plane" /> Send
                    </button>
                    {!th.done && (
                      <button
                        type="button"
                        className="btn sm"
                        disabled={!canSend}
                        onClick={async (e) => {
                          if (e.detail > 1) return // as for Done
                          pane.current?.focus()
                          if (await send(reply, photo)) await done()
                        }}
                      >
                        Send and done
                      </button>
                    )}
                    {/* After Send, so that one Tab still goes from the reply to Send. Shown before it. */}
                    <button
                      type="button"
                      className="ghost icon"
                      title="Saved texts"
                      aria-label="Saved texts"
                      aria-expanded={savedOpen}
                      onClick={() => setSavedOpen(!savedOpen)}
                    >
                      <Icon n="bookmark" />
                    </button>
                    {th.canPhoto && (
                      <>
                        <input
                          ref={pick}
                          type="file"
                          accept={PHOTO_TYPES}
                          hidden
                          aria-label="Photo"
                          onChange={(e) => {
                            addPhoto(e.target.files)
                            e.target.value = ''
                          }}
                        />
                        <button
                          type="button"
                          className="ghost icon"
                          title="Add a photo"
                          aria-label="Add a photo"
                          aria-disabled={percent !== null}
                          onClick={() => percent === null && pick.current?.click()}
                        >
                          <Icon n="image" />
                        </button>
                      </>
                    )}
                  </div>
                </form>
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
