import { useQuery } from '@tanstack/react-query'
import { Dialog, DialogBackdrop, DialogContent, DialogTitle } from '@ui-sdk/react/dialog'
import * as React from 'react'

import { useApp, useRoute } from '../ctx'
import {
  addDays,
  api,
  BASE,
  countFor,
  errMsg,
  fromZoned,
  orpc,
  PST,
  refresh,
  shownFor,
  t12,
  today,
  when,
  zoned,
} from '../lib'
import { Icon, Switch, Tile, toast, toastError } from '../ui'
import { type MediaItem, Thumb, uploadFiles } from './Media'

type M = { id: string; name: string; kind: string; alt: string; path?: string }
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

function Editor({ init, post, onClose }: { init: ComposeInit; post: any; onClose: () => void }) {
  const { state, tz, canFull } = useApp()
  const { go } = useRoute()
  const chans = state.channels.filter((c) => c.enabled)
  const usable = chans.filter(
    (c) => c.status === 'ok' || c.status === 'ready' || c.status === 'expired',
  )
  const z0 = post?.scheduledAt ? zoned(post.scheduledAt, tz) : null
  const [sel, setSel] = React.useState<string[]>(
    post?.channels ?? init.channels ?? usable.map((c) => c.id),
  )
  const [restored] = React.useState(() => (post ? null : readUnsent()))
  const [text, setText] = React.useState<string>(post?.text ?? restored?.text ?? '')
  const [ov, setOv] = React.useState<Record<string, string>>(() =>
    post
      ? Object.fromEntries(
          (post.targets ?? [])
            .filter((t: any) => t.textOverride != null)
            .map((t: any) => [t.channelId, t.textOverride]),
        )
      : (restored?.ov ?? {}),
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
  const readOnly = post && (post.status === 'published' || post.status === 'publishing')
  const draftOnly = !canFull

  const selC = chans.filter((c) => sel.includes(c.id))
  const pvId = pv && sel.includes(pv) ? pv : (selC[0]?.id ?? null)
  const pvC = chans.find((c) => c.id === pvId)
  const canThread = selC.some((c) => c.threads)
  const canFc = selC.some((c) => c.firstComment)
  const curText = tab === 'all' ? text : (ov[tab] ?? text)
  const limitC =
    tab === 'all'
      ? [...selC].toSorted((a, b) => a.limit - b.limit)[0]
      : chans.find((c) => c.id === tab)
  const rem = limitC ? limitC.limit - countFor(limitC.id, curText) : null
  const ring = (r: number | null) =>
    r === null ? 'ring' : r < 0 ? 'ring ring-over' : r <= 20 ? 'ring ring-warn' : 'ring'
  const circ = 2 * Math.PI * 8
  const frac = limitC ? Math.min(1, countFor(limitC.id, curText) / limitC.limit) : 0

  const input = (action: 'draft' | 'schedule' | 'now' | 'queue') => ({
    id: post?.id,
    channels: sel,
    text,
    action,
    overrides: Object.fromEntries(sel.map((id) => [id, ov[id] ?? null])),
    thread: canThread ? thread.filter((t) => t.trim()) : [],
    firstComment: canFc && fcOn && fc.trim() ? fc : null,
    media: media.map((m) => ({ id: m.id, alt: m.alt })),
    scheduledAt: fromZoned(date, time, tz),
  })

  const slot = useQuery({
    ...orpc.posts.nextSlot.queryOptions({ input: { channels: sel, exceptPost: post?.id } }),
    enabled: sel.length > 0,
  })
  const check = useQuery({
    ...orpc.posts.check.queryOptions({ input: input('schedule') }),
    enabled: sel.length > 0,
    placeholderData: (p: any) => p,
  })
  const problems: string[] = (check.data?.problems ?? []).map((p: any) =>
    typeof p === 'string' ? p : p.message,
  )
  const lib = useQuery({ ...orpc.media.list.queryOptions(), enabled: libOpen })

  async function save(action: 'draft' | 'schedule' | 'now' | 'queue') {
    setBusy(true)
    setErr('')
    try {
      const p = await api.posts.save(input(action))
      const msg =
        action === 'draft'
          ? 'Draft saved'
          : action === 'now'
            ? 'Publishing now'
            : `Scheduled for ${when(p.scheduledAt!, tz)}`
      if (!post) writeUnsent(null)
      toast(msg)
      void refresh()
      onClose()
    } catch (e) {
      setErr(errMsg(e))
      setBusy(false)
    }
  }
  async function del() {
    try {
      await api.posts.remove({ id: post.id })
      toast('Post deleted')
      void refresh()
      onClose()
    } catch (e) {
      toastError(e)
    }
  }
  async function retry() {
    try {
      await api.posts.retry({ id: post.id })
      toast('Trying again')
      void refresh()
      onClose()
    } catch (e) {
      toastError(e)
    }
  }
  async function onFiles(list: FileList | null) {
    if (!list?.length) return
    try {
      const r = await uploadFiles(list)
      setMedia((m) => [
        ...m,
        ...r.map((x) => ({ id: x.id, name: x.name, kind: x.kind, alt: x.alt, path: x.path })),
      ])
      void refresh()
    } catch (e) {
      toastError(e)
    }
  }
  const setCur = (v: string) => (tab === 'all' ? setText(v) : setOv({ ...ov, [tab]: v }))

  const mediaWarn = (() => {
    const imgs = media.filter((m) => m.kind === 'image').length,
      vids = media.length - imgs
    for (const c of selC) {
      if (vids && !c.media.video) return `${c.name} does not take video from Wingpost yet.`
      if (imgs > c.media.maxImages) return `${c.name} takes up to ${c.media.maxImages} images.`
      if (vids && imgs) return `Pick images or a video, not both.`
    }
    return ''
  })()
  const quick: [string, string, string][] = [
    ...(slot.data?.at
      ? [
          [
            `Next free slot · ${t12(zoned(slot.data.at, tz).time)}`,
            zoned(slot.data.at, tz).date,
            zoned(slot.data.at, tz).time,
          ] as [string, string, string],
        ]
      : []),
    ['Today 6 PM', today(tz), '18:00'],
    ['Tomorrow 9 AM', addDays(today(tz), 1), '09:00'],
  ]
  const title = !post
    ? 'New post'
    : readOnly
      ? 'Published post'
      : post.status === 'draft'
        ? 'Edit draft'
        : post.status === 'failed'
          ? 'Failed post'
          : 'Edit post'
  const pvText = pvId ? (ov[pvId] ?? text) : ''
  const failCh = post?.targets?.find((t: any) => t.status === 'failed')
  const expired =
    failCh && state.channels.find((c) => c.id === failCh.channelId)?.status === 'expired'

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
                  {expired && (
                    <button
                      type="button"
                      className="btn sm"
                      onClick={() => {
                        onClose()
                        go(`settings/channels?ch=${failCh.channelId}`)
                      }}
                    >
                      Reconnect {state.channels.find((c) => c.id === failCh.channelId)?.name}
                    </button>
                  )}
                  {canFull && (
                    <button type="button" className="btn primary sm" onClick={retry}>
                      Retry now
                    </button>
                  )}
                </div>
              </div>
            )}
            {readOnly && (
              <div className="nochs">
                This post went out {post.publishedAt ? when(post.publishedAt, tz) : 'already'}.{' '}
                {post.targets
                  .filter((t: any) => t.remoteUrl)
                  .map((t: any) => (
                    <a
                      key={t.channelId}
                      className="link"
                      href={t.remoteUrl}
                      target="_blank"
                      rel="noreferrer"
                      style={{ marginRight: 8 }}
                    >
                      Open on {state.channels.find((c) => c.id === t.channelId)?.name}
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
                        <Tile id={c.id} short={c.short} />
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
                        <Tile id={c.id} short={c.short} size="xs" />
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
                    {((lib.data?.items ?? []) as MediaItem[])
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
                      onChange={(e) => {
                        void onFiles(e.target.files)
                        e.target.value = ''
                      }}
                    />
                    <input
                      ref={fileVid}
                      type="file"
                      accept="video/*"
                      hidden
                      onChange={(e) => {
                        void onFiles(e.target.files)
                        e.target.value = ''
                      }}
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
                          const n = { ...ov }
                          delete n[tab]
                          setOv(n)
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
                    ? 'One text for every channel. Open a channel tab to write a different version for it.'
                    : ''
                  : `This version only goes to ${chans.find((c) => c.id === tab)?.name}.`}
              </p>
              {mediaWarn && <p className="ed-warn">{mediaWarn}</p>}
              {canThread && thread.length > 0 && (
                <div className="thread">
                  {thread.map((t, i) => {
                    const lim = Math.min(...selC.filter((c) => c.threads).map((c) => c.limit))
                    const r =
                      lim - Math.max(...selC.filter((c) => c.threads).map((c) => countFor(c.id, t)))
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
                <span className="muted small">
                  {canThread
                    ? `Threads go to ${selC
                        .filter((c) => c.threads)
                        .map((c) => c.name)
                        .join(' and ')}${
                        selC.some((c) => !c.threads)
                          ? `; ${selC
                              .filter((c) => !c.threads)
                              .map((c) => c.name)
                              .join(
                                ', ',
                              )} get${selC.filter((c) => !c.threads).length === 1 ? 's' : ''} one post with all parts`
                          : ''
                      }.`
                    : ''}
                </span>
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
                  Posted as a reply right after the post goes out. Good for links, which some
                  platforms show less often in the post itself.
                </p>
              </div>
            )}
            {!readOnly && (
              <div className="cm-sec">
                <div className="cm-label">
                  <span>When</span>
                  <span className="muted small">
                    <Icon n="clock" /> {tz.replace(/_/g, ' ')}
                  </span>
                </div>
                <div className="when">
                  <div className="quick">
                    {quick.map(([l, d, t]) => (
                      <button
                        key={l}
                        type="button"
                        className={date === d && time === t ? 'qchip qchip-on' : 'qchip'}
                        onClick={() => {
                          setDate(d)
                          setTime(t)
                        }}
                      >
                        {l}
                      </button>
                    ))}
                  </div>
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
                {err || problems[0]}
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
                    <Tile id={c.id} short={c.short} size="xs" />
                  </button>
                ))}
              </div>
            </div>
            {pvC ? (
              <>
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
                    <Tile id={pvC.id} short={pvC.short} size="xs" />
                  </div>
                  <div className="pv-text">
                    {shownFor(pvC.id, pvText) || (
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
                  {pvC.threads && thread.filter((t) => t.trim()).length > 0 && (
                    <div className="pv-thread">
                      {thread
                        .filter((t) => t.trim())
                        .map((t, i) => (
                          <div key={i} className="pv-sub">
                            <span className="muted">
                              {i + 2}/{thread.length + 1}
                            </span>
                            {shownFor(pvC.id, t)}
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
                {countFor(pvC.id, pvText) > pvC.limit && (
                  <div className="err">This version is too long for {pvC.name}.</div>
                )}
                <p className="muted small">
                  Preview is a close guide. Each platform renders posts in its own way.
                </p>
              </>
            ) : (
              <div className="pv-empty">Pick a channel to see a preview.</div>
            )}
          </div>
        </div>
        <div className="cm-foot">
          {post && !readOnly && (canFull || post.status === 'draft') && (
            <button type="button" className="ghost danger" onClick={del}>
              <Icon n="trash" /> Delete
            </button>
          )}
          {post && <span className={`ps ps-${post.status}`}>{PST[post.status]}</span>}
          <span className="grow"></span>
          {readOnly ? (
            <button type="button" className="btn" onClick={onClose}>
              Close
            </button>
          ) : (
            <>
              <button type="button" className="btn" disabled={busy} onClick={() => save('draft')}>
                Save draft
              </button>
              {!draftOnly && (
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
                        : 'Add posting times in Queue first'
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
              )}
              {draftOnly && <span className="muted small">This session can save drafts only.</span>}
            </>
          )}
        </div>
      </DialogContent>
    </Dialog>
  )
}
