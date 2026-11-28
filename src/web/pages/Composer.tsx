import { useQuery } from '@tanstack/react-query'
import { Dialog, DialogBackdrop, DialogContent, DialogTitle } from '@ui-sdk/react/dialog'
import * as React from 'react'

import { useApp, useRoute } from '../ctx'
import {
  api,
  BASE,
  canChangePost,
  countFor,
  errMsg,
  fromZoned,
  orpc,
  type Post,
  PST,
  refresh,
  shownFor,
  t12,
  textFor,
  today,
  tzLabel,
  when,
  zoned,
} from '../lib'
import { act, Icon, Switch, Tile, toast } from '../ui'
import { Thumb, uploadFiles } from './Media'

type M = { id: string; name: string; kind: string; alt: string; path?: string }
const ring = (r: number | null) =>
  r === null || r > 20 ? 'ring' : r < 0 ? 'ring ring-over' : 'ring ring-warn'
const circ = 2 * Math.PI * 8
export type ComposeInit = {
  id?: string
  date?: string
  time?: string
  channels?: string[]
  media?: M[]
}

export function Composer({ init, onClose }: { init: ComposeInit; onClose: () => void }) {
  const existing = useQuery({
    ...orpc.posts.get.queryOptions({ input: { id: init.id ?? '' } }),
    enabled: !!init.id,
  })
  if (init.id && !existing.data) return null
  return (
    <Editor key={init.id ?? 'new'} init={init} post={existing.data ?? null} onClose={onClose} />
  )
}

// A new post's unsent words survive closing the composer by accident (Escape, a tap outside, a reload).
const UNSENT = `${BASE}unsent`
type Unsent = { text: string; thread: string[]; fc: string; ov: Record<string, string> }
function readUnsent(): Unsent | null {
  try {
    return JSON.parse(localStorage.getItem(UNSENT) ?? 'null')
  } catch {
    return null
  }
}
function writeUnsent(u: Unsent | null) {
  try {
    if (u && (u.text.trim() || u.thread.some((t) => t.trim()) || u.fc.trim()))
      localStorage.setItem(UNSENT, JSON.stringify(u))
    else localStorage.removeItem(UNSENT)
  } catch {}
}

function Editor({
  init,
  post,
  onClose,
}: {
  init: ComposeInit
  post: Post | null
  onClose: () => void
}) {
  const { state, tz, scope, canDraft, canWrite, showChannels } = useApp()
  const { go } = useRoute()
  const chans = state.channels.filter((c) => c.enabled)
  const usable = chans.filter(
    (c) => c.status === 'ok' || c.status === 'ready' || c.status === 'expired',
  )
  const z0 = post?.scheduledAt ? zoned(post.scheduledAt, tz) : null
  const [sel, setSel] = React.useState<string[]>(
    () =>
      post?.channels ??
      init.channels ??
      // Calendar and Queue show a group or a channel: a new post goes there.
      usable.filter((c) => !showChannels || showChannels.includes(c.id)).map((c) => c.id),
  )
  const [restored] = React.useState(() => (post ? null : readUnsent()))
  const [text, setText] = React.useState<string>(post?.text ?? restored?.text ?? '')
  const [ov, setOv] = React.useState<Record<string, string>>(() =>
    post ? post.overrides : (restored?.ov ?? {}),
  )
  const [thread, setThread] = React.useState<string[]>(post?.thread ?? restored?.thread ?? [])
  const [fcOn, setFcOn] = React.useState<boolean>(!!(post?.firstComment ?? restored?.fc))
  const [fc, setFc] = React.useState<string>(post?.firstComment ?? restored?.fc ?? '')
  React.useEffect(() => {
    if (restored) toast('Restored your unsent post')
  }, [])
  React.useEffect(() => {
    if (!post) writeUnsent({ text, thread, fc, ov })
  }, [post, text, thread, fc, ov])
  const [media, setMedia] = React.useState<M[]>(post?.media ?? init.media ?? [])
  const [date, setDate] = React.useState<string>(z0?.date ?? init.date ?? today(tz))
  const [time, setTime] = React.useState<string>(z0?.time ?? init.time ?? state.general.defaultTime)
  const [tab, setTab] = React.useState<string>('all')
  const [pv, setPv] = React.useState<string | null>(null)
  const [libOpen, setLibOpen] = React.useState(false)
  const [err, setErr] = React.useState('')
  const [busy, setBusy] = React.useState(false)
  const fileImg = React.useRef<HTMLInputElement>(null)
  const fileVid = React.useRef<HTMLInputElement>(null)
  const out = post?.status === 'published' || post?.status === 'publishing'
  const readOnly = post ? !canChangePost(scope, post.status) : !canDraft

  const selC = chans.filter((c) => sel.includes(c.id))
  const pvId = pv && sel.includes(pv) ? pv : (selC[0]?.id ?? null)
  const pvC = chans.find((c) => c.id === pvId)
  const threadC = selC.filter((c) => c.threads)
  const plainC = selC.filter((c) => !c.threads)
  const canThread = threadC.length > 0
  // Without a thread channel the thread is not sent; empty thread posts never are.
  const sentThread = canThread ? thread.filter((t) => t.trim()) : []
  const threadLim = Math.min(...threadC.map((c) => c.commentLimit))
  // Where the thread goes, and how: "X as replies, Facebook as comments; Telegram gets one post".
  const names = (cs: typeof selC) => cs.map((c) => c.name).join(' and ')
  const HOW = { replies: 'as replies', comments: 'as comments', messages: 'as separate messages' }
  const threadNote = canThread
    ? `The thread goes to ${Object.entries(HOW)
        .map(([k, how]) => [threadC.filter((c) => c.threads === k), how] as const)
        .filter(([cs]) => cs.length)
        .map(([cs, how]) => `${names(cs)} ${how}`)
        .join(', ')}${
        plainC.length
          ? `; ${names(plainC)} get${plainC.length === 1 ? 's' : ''} one post with all parts`
          : ''
      }.`
    : ''
  const canFc = selC.some((c) => c.firstComment)
  const curText = tab === 'all' ? text : (ov[tab] ?? text)
  const tabC = chans.find((c) => c.id === tab)
  const limitC = tab === 'all' ? selC.toSorted((a, b) => a.limit - b.limit)[0] : tabC
  // A channel without threads gets the thread joined to the post, so count it all.
  const used = limitC
    ? countFor(limitC.platform, textFor(limitC.threads, curText, sentThread)[0])
    : 0
  const rem = limitC ? limitC.limit - used : null
  const frac = limitC ? Math.min(1, used / limitC.limit) : 0

  const input = (action: 'draft' | 'schedule' | 'now' | 'queue') => ({
    id: post?.id,
    channels: sel,
    text,
    action,
    overrides: Object.fromEntries(sel.map((id) => [id, ov[id] ?? null])),
    thread: sentThread,
    firstComment: canFc && fcOn && fc.trim() ? fc : null,
    media: media.map((m) => ({ id: m.id, alt: m.alt })),
    scheduledAt: fromZoned(date, time, tz),
  })

  const slot = useQuery({
    ...orpc.posts.nextSlot.queryOptions({ input: { channels: sel, exceptPost: post?.id } }),
    enabled: sel.length > 0 && !readOnly && canWrite,
  })
  // Ask the server what is wrong once typing pauses, not on every key.
  const now = input('schedule')
  const [checked, setChecked] = React.useState(now)
  const nowKey = JSON.stringify(now)
  React.useEffect(() => {
    const t = setTimeout(() => setChecked(now), 400)
    return () => clearTimeout(t)
  }, [nowKey])
  const check = useQuery({
    ...orpc.posts.check.queryOptions({ input: checked }),
    enabled: sel.length > 0 && !readOnly,
    placeholderData: (p) => p,
  })
  const problems = check.data?.problems ?? []
  const lib = useQuery({ ...orpc.media.list.queryOptions(), enabled: libOpen })

  async function save(action: 'draft' | 'schedule' | 'now' | 'queue') {
    setBusy(true)
    setErr('')
    try {
      const p = await api.posts.save(input(action))
      if (!post) writeUnsent(null)
      toast(
        action === 'draft'
          ? 'Draft saved'
          : action === 'now'
            ? 'Publishing now'
            : `Scheduled for ${when(p.scheduledAt!, tz)}`,
      )
      onClose()
      void refresh()
    } catch (e) {
      setErr(errMsg(e))
      setBusy(false)
    }
  }
  async function del() {
    if (await act(api.posts.remove({ id: post!.id }), 'Post deleted')) onClose()
  }
  async function retry() {
    if (await act(api.posts.retry({ id: post!.id }), 'Trying again')) onClose()
  }
  async function onFiles(e: React.ChangeEvent<HTMLInputElement>) {
    const list = e.target.files
    if (list?.length) await act(uploadFiles(list), (r) => setMedia((m) => [...m, ...r]))
    e.target.value = ''
  }
  const setCur = (v: string) => (tab === 'all' ? setText(v) : setOv({ ...ov, [tab]: v }))

  const title = !post
    ? 'New post'
    : out
      ? 'Published post'
      : post.status === 'draft'
        ? 'Edit draft'
        : post.status === 'failed'
          ? 'Failed post'
          : 'Edit post'
  // What the previewed channel is sent: the post, then its thread posts (or all in one).
  const [pvText = '', ...pvThread]: string[] = pvC
    ? textFor(pvC.threads, ov[pvC.id] ?? text, sentThread)
    : []
  const failCh = post?.targets?.find((t) => t.status === 'failed')
  const chan = (id?: string) => state.channels.find((c) => c.id === id)
  const failC = chan(failCh?.channelId)

  return (
    <Dialog
      open
      onOpenChange={(o: boolean) => {
        if (!o) onClose()
      }}
    >
      <DialogBackdrop className="cm-backdrop" />
      <DialogContent className="cm cm-dialog" aria-describedby={undefined}>
        <div className="cm-head">
          <DialogTitle id="cm-title">{title}</DialogTitle>
          <button type="button" className="ghost icon" aria-label="Close" onClick={onClose}>
            <Icon n="x" />
          </button>
        </div>
        <div className="cm-body">
          <div className="cm-edit">
            {post?.status === 'failed' && (
              <div className="fail-box" role="alert">
                <h3>
                  <Icon n="warn" />
                  This post failed to publish
                </h3>
                <p>{post.failReason ?? failCh?.error}</p>
                <div className="fail-meta">
                  <span>
                    {post.attempts} {post.attempts === 1 ? 'try' : 'tries'}
                  </span>
                  {post.lastTryAt && <span>Last try: {when(post.lastTryAt, tz)}</span>}
                </div>
                <div className="fail-acts">
                  {failC?.status === 'expired' && (
                    <button
                      type="button"
                      className="btn sm"
                      onClick={() => {
                        onClose()
                        go(`settings/channels?ch=${failC.id}`)
                      }}
                    >
                      Reconnect {failC.name}
                    </button>
                  )}
                  {canWrite && (
                    <button type="button" className="btn primary sm" onClick={retry}>
                      Retry now
                    </button>
                  )}
                </div>
              </div>
            )}
            {out && (
              <div className="nochs">
                This post went out {post.publishedAt ? when(post.publishedAt, tz) : 'already'}.{' '}
                {post.targets
                  .filter((t) => t.remoteUrl)
                  .map((t) => (
                    <a
                      key={t.channelId}
                      className="link"
                      href={t.remoteUrl!}
                      target="_blank"
                      rel="noreferrer"
                      style={{ marginRight: 8 }}
                    >
                      Open on {chan(t.channelId)?.name}
                    </a>
                  ))}
              </div>
            )}
            <div className="cm-sec">
              <div className="cm-label">
                <span>Post to</span>
                <span className="muted small">
                  {sel.length} of {chans.length} selected
                </span>
              </div>
              {!readOnly && state.groups.length > 0 && (
                <div className="grp-row" role="group" aria-label="Groups">
                  {state.groups.map((g) => {
                    const ids = chans.filter((c) => g.channels.includes(c.id)).map((c) => c.id)
                    const on = ids.length === sel.length && ids.every((id) => sel.includes(id))
                    return (
                      <button
                        key={g.id}
                        type="button"
                        className={on ? 'grp-btn grp-on' : 'grp-btn'}
                        aria-pressed={on}
                        title={ids.length ? `Post to ${g.name}` : `No channel in ${g.name} is on`}
                        disabled={!ids.length}
                        onClick={() => setSel(ids)}
                      >
                        <Icon n="grid" size={14} />
                        {g.name}
                      </button>
                    )
                  })}
                </div>
              )}
              {chans.length ? (
                <div className="chps">
                  {chans.map((c) => {
                    const on = sel.includes(c.id)
                    return (
                      <button
                        key={c.id}
                        type="button"
                        className={on ? 'chp chp-on' : 'chp'}
                        aria-pressed={on}
                        aria-label={c.name}
                        title={
                          c.status === 'ok'
                            ? c.name
                            : `${c.name} (${c.status === 'expired' ? 'needs reconnect' : 'not tested'})`
                        }
                        disabled={readOnly}
                        onClick={() => setSel(on ? sel.filter((x) => x !== c.id) : [...sel, c.id])}
                      >
                        <Tile id={c.platform} short={c.short} />
                        <span className="chp-check">
                          <Icon n="check" />
                        </span>
                      </button>
                    )
                  })}
                </div>
              ) : (
                <div className="nochs">
                  No channels are on yet.{' '}
                  <button
                    type="button"
                    className="link"
                    onClick={() => {
                      onClose()
                      go('settings/channels')
                    }}
                  >
                    Set up channels
                  </button>
                </div>
              )}
            </div>
            <div className="cm-sec">
              <div className="editor">
                {selC.length > 1 && (
                  <div className="ctabs">
                    <button
                      type="button"
                      className={tab === 'all' ? 'ctab ctab-on' : 'ctab'}
                      onClick={() => setTab('all')}
                    >
                      All channels
                    </button>
                    {selC.map((c) => (
                      <button
                        key={c.id}
                        type="button"
                        className={tab === c.id ? 'ctab ctab-on' : 'ctab'}
                        onClick={() => {
                          setTab(c.id)
                          setPv(c.id)
                        }}
                      >
                        <Tile id={c.platform} short={c.short} size="xs" />
                        {c.name}
                        {ov[c.id] !== undefined && (
                          <>
                            <span className="cdot"></span>
                            <span className="sr">(customized)</span>
                          </>
                        )}
                      </button>
                    ))}
                  </div>
                )}
                <label className="sr" htmlFor="cm-text">
                  Post text
                </label>
                <textarea
                  id="cm-text"
                  className="ed-text"
                  value={curText}
                  readOnly={readOnly}
                  onChange={(e) => setCur(e.target.value)}
                  placeholder="What would you like to share?"
                  autoFocus={!post}
                />
                {media.length > 0 && (
                  <div className="media">
                    {media.map((m, i) => (
                      <div key={m.id} className="mitem">
                        <div
                          className="mthumb"
                          style={{ position: 'relative', overflow: 'hidden' }}
                        >
                          <Thumb m={m} size={16} />
                          <span className="mname">{m.name}</span>
                          {!readOnly && (
                            <button
                              type="button"
                              className="mx"
                              aria-label={`Remove ${m.name}`}
                              onClick={() => setMedia(media.filter((_, j) => j !== i))}
                            >
                              <Icon n="x" />
                            </button>
                          )}
                        </div>
                        <label className={m.alt?.trim() ? 'malt' : 'malt malt-miss'}>
                          <span className="sr">Alt text for {m.name}</span>
                          <input
                            className="input"
                            type="text"
                            value={m.alt ?? ''}
                            readOnly={readOnly}
                            onChange={(e) =>
                              setMedia(
                                media.map((x, j) => (j === i ? { ...x, alt: e.target.value } : x)),
                              )
                            }
                            placeholder="Alt text"
                          />
                        </label>
                      </div>
                    ))}
                  </div>
                )}
                {libOpen && (
                  <div className="lib" aria-label="Media library">
                    {(lib.data?.items ?? [])
                      .filter((l) => !media.some((m) => m.id === l.id))
                      .map((l) => (
                        <button
                          key={l.id}
                          type="button"
                          className="lib-item"
                          title={l.name}
                          onClick={() =>
                            setMedia([
                              ...media,
                              { id: l.id, name: l.name, kind: l.kind, alt: l.alt, path: l.path },
                            ])
                          }
                        >
                          <Icon n={l.kind === 'video' ? 'video' : 'image'} />
                          <span>{l.name}</span>
                        </button>
                      ))}
                    {lib.data && !lib.data.items.length && (
                      <span className="muted small">The library is empty.</span>
                    )}
                  </div>
                )}
                {!readOnly && (
                  <div className="ed-bar">
                    <input
                      ref={fileImg}
                      type="file"
                      accept="image/*"
                      multiple
                      hidden
                      onChange={(e) => void onFiles(e)}
                    />
                    <input
                      ref={fileVid}
                      type="file"
                      accept="video/*"
                      hidden
                      onChange={(e) => void onFiles(e)}
                    />
                    <button
                      type="button"
                      className="ghost"
                      onClick={() => fileImg.current?.click()}
                    >
                      <Icon n="image" /> Image
                    </button>
                    <button
                      type="button"
                      className="ghost"
                      aria-expanded={libOpen}
                      onClick={() => setLibOpen(!libOpen)}
                    >
                      <Icon n="grid" /> Library
                    </button>
                    <button
                      type="button"
                      className="ghost"
                      onClick={() => fileVid.current?.click()}
                    >
                      <Icon n="video" /> Video
                    </button>
                    {tab !== 'all' && ov[tab] !== undefined && (
                      <button
                        type="button"
                        className="ghost"
                        onClick={() => {
                          const { [tab]: _, ...rest } = ov
                          setOv(rest)
                        }}
                      >
                        <Icon n="undo" /> Use main text
                      </button>
                    )}
                    <span className="grow"></span>
                    {limitC && <span className="muted small">{limitC.name} limit</span>}
                    <span className={ring(rem)}>
                      <svg width="22" height="22" viewBox="0 0 22 22" aria-hidden="true">
                        <circle cx="11" cy="11" r="8" className="ring-bg"></circle>
                        <circle
                          cx="11"
                          cy="11"
                          r="8"
                          className="ring-fg"
                          strokeDasharray={`${frac * circ} ${circ}`}
                          transform="rotate(-90 11 11)"
                        ></circle>
                      </svg>
                      <span>{rem ?? ''}</span>
                    </span>
                  </div>
                )}
              </div>
              <p className="muted small">
                {tab === 'all'
                  ? selC.length > 1
                    ? 'Goes to every channel.'
                    : ''
                  : `This version only goes to ${tabC?.name}.`}
              </p>
              {canThread && thread.length > 0 && (
                <div className="thread">
                  {thread.map((t, i) => {
                    const r = threadLim - Math.max(...threadC.map((c) => countFor(c.platform, t)))
                    return (
                      <div key={i} className="tpart">
                        <div className="tpart-h">
                          <span className="tnum">
                            {i + 2}/{thread.length + 1}
                          </span>
                          <span className="grow"></span>
                          <span className={ring(r)}>
                            <span>{r}</span>
                          </span>
                          {!readOnly && (
                            <button
                              type="button"
                              className="ghost icon"
                              aria-label={`Remove post ${i + 2}`}
                              onClick={() => setThread(thread.filter((_, j) => j !== i))}
                            >
                              <Icon n="x" />
                            </button>
                          )}
                        </div>
                        <textarea
                          className="ed-text tp-text"
                          aria-label={`Thread post ${i + 2}`}
                          value={t}
                          readOnly={readOnly}
                          onChange={(e) =>
                            setThread(thread.map((x, j) => (j === i ? e.target.value : x)))
                          }
                          placeholder="Keep going…"
                        />
                      </div>
                    )
                  })}
                </div>
              )}
              <div className="cm-row">
                {canThread && !readOnly && (
                  <button
                    type="button"
                    className="btn sm"
                    onClick={() => setThread([...thread, ''])}
                  >
                    <Icon n="plus" /> Add to thread
                  </button>
                )}
                <span className="muted small">{threadNote}</span>
              </div>
            </div>
            {canFc && (
              <div className="cm-sec">
                <div className="cm-label">
                  <span>First comment</span>
                  <Switch
                    on={fcOn}
                    onChange={setFcOn}
                    label="Add a first comment"
                    disabled={readOnly}
                  />
                </div>
                {fcOn && (
                  <div className="fc-box">
                    <label className="sr" htmlFor="cm-fc">
                      First comment text
                    </label>
                    <textarea
                      id="cm-fc"
                      className="ed-text"
                      value={fc}
                      readOnly={readOnly}
                      onChange={(e) => setFc(e.target.value)}
                      placeholder="A link, a source or a call to action"
                    />
                  </div>
                )}
                <p className="muted small">
                  Posted as a reply right after the post goes live. Good for links.
                </p>
              </div>
            )}
            {!readOnly && (
              <div className="cm-sec">
                <div className="cm-label">
                  <span>When</span>
                  <span className="muted small">
                    <Icon n="clock" /> {tzLabel(tz)}
                  </span>
                </div>
                <div className="when">
                  <div className="fields">
                    <label className="field">
                      <span className="flabel">Date</span>
                      <input
                        className="input"
                        type="date"
                        value={date}
                        onChange={(e) => setDate(e.target.value)}
                      />
                    </label>
                    <label className="field">
                      <span className="flabel">Time</span>
                      <input
                        className="input"
                        type="time"
                        value={time}
                        onChange={(e) => setTime(e.target.value)}
                      />
                    </label>
                  </div>
                </div>
              </div>
            )}
            {(err || (problems.length > 0 && !readOnly)) && (
              <div className="err" role="alert">
                {err || problems.map((p) => <div key={p}>{p}</div>)}
              </div>
            )}
          </div>
          <div className="cm-prev">
            <div className="cm-label">
              <span>Preview</span>
              <div className="pvtabs">
                {selC.map((c) => (
                  <button
                    key={c.id}
                    type="button"
                    className={pvId === c.id ? 'pvt pvt-on' : 'pvt'}
                    aria-label={`Preview on ${c.name}`}
                    onClick={() => setPv(c.id)}
                  >
                    <Tile id={c.platform} short={c.short} size="xs" />
                  </button>
                ))}
              </div>
            </div>
            {pvC ? (
              <div className="pv">
                <div className="pv-h">
                  <span className="pv-av">{state.general.workspaceName[0]}</span>
                  <div className="grow">
                    <div className="pv-name">
                      {pvC.account?.name ?? state.general.workspaceName}{' '}
                      <span className="muted">{pvC.account?.handle ?? ''}</span>
                    </div>
                    <div className="muted small">
                      {post?.publishedAt
                        ? when(post.publishedAt, tz)
                        : `${date === today(tz) ? 'Today' : date}, ${t12(time)}`}
                    </div>
                  </div>
                  <Tile id={pvC.platform} short={pvC.short} size="xs" />
                </div>
                <div className="pv-text">
                  {shownFor(pvC.platform, pvText) || (
                    <span className="muted">Your post appears here.</span>
                  )}
                </div>
                {media.length > 0 && (
                  <div className="pv-media" style={{ position: 'relative', overflow: 'hidden' }}>
                    <Thumb m={media[0]} size={16} />
                    {media.length > 1 && <span className="pv-more">+{media.length - 1}</span>}
                  </div>
                )}
                <div className="pv-actions">
                  <Icon n="comment" />
                  <Icon n="repost" />
                  <Icon n="heart" />
                  <Icon n="share" />
                </div>
                {pvThread.length > 0 && (
                  <div className="pv-thread">
                    {pvThread.map((t, i) => (
                      <div key={i} className="pv-sub">
                        <span className="muted">
                          {pvC.threads === 'comments' ? (
                            <>
                              <Icon n="comment" size={12} /> Comment by{' '}
                              {pvC.account?.name ?? state.general.workspaceName}
                            </>
                          ) : (
                            `${i + 2}/${pvThread.length + 1}`
                          )}
                        </span>
                        {shownFor(pvC.platform, t)}
                      </div>
                    ))}
                  </div>
                )}
                {pvC.firstComment && fcOn && fc.trim() && (
                  <div className="pv-thread">
                    <div className="pv-sub">
                      <span className="muted">
                        <Icon n="comment" size={12} /> First comment by{' '}
                        {pvC.account?.name ?? state.general.workspaceName}
                      </span>
                      {fc}
                    </div>
                  </div>
                )}
              </div>
            ) : (
              <div className="pv-empty">Pick a channel to see a preview.</div>
            )}
          </div>
        </div>
        <div className="cm-foot">
          {post && !readOnly && (
            <button type="button" className="ghost danger" onClick={del}>
              <Icon n="trash" /> Delete
            </button>
          )}
          {post && <span className={`ps ps-${post.status}`}>{PST[post.status]}</span>}
          <span className="grow"></span>
          {readOnly ? (
            <>
              {!out && <span className="muted small">This session cannot change this post.</span>}
              <button type="button" className="btn" onClick={onClose}>
                Close
              </button>
            </>
          ) : (
            <>
              <button type="button" className="btn" disabled={busy} onClick={() => save('draft')}>
                Save draft
              </button>
              {canWrite ? (
                <>
                  <button type="button" className="btn" disabled={busy} onClick={() => save('now')}>
                    Publish now
                  </button>
                  <button
                    type="button"
                    className="btn"
                    disabled={busy || !slot.data?.at}
                    title={
                      slot.data?.at
                        ? `Next free slot: ${when(slot.data.at, tz)}`
                        : (slot.data?.reason ?? undefined)
                    }
                    onClick={() => save('queue')}
                  >
                    <Icon n="clock" /> Add to queue
                  </button>
                  <button
                    type="button"
                    className="btn primary"
                    disabled={busy}
                    onClick={() => save('schedule')}
                  >
                    <Icon n="clock" /> Schedule
                  </button>
                </>
              ) : (
                <span className="muted small">This session can save drafts only.</span>
              )}
            </>
          )}
        </div>
      </DialogContent>
    </Dialog>
  )
}
