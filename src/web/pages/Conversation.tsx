import * as React from 'react'
import { flushSync } from 'react-dom'

import { LINK_RE } from '../../app/platforms/count'
import { useApp } from '../ctx'
import {
  api,
  BASE,
  countFor,
  initial,
  MAX_ALT,
  PHOTO_TYPES,
  type State,
  url,
  when,
  withMention,
  wordsStore,
} from '../lib'
import { act, ConfirmButton, Icon, useOneAtATime } from '../ui'
import { droppedIn, type Uploaded, useUploads } from '../uploads'
import { Thumb } from './Media'
import { SavedTexts } from './SavedTexts'

type Conversation = Awaited<ReturnType<typeof api.inbox.thread>>
type Message = Conversation['messages'][number]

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

/** One message of a conversation, and what can be done with it. */
export function Msg({ m, th, channel }: { m: Message; th: Conversation; channel: string }) {
  const { tz, canWrite } = useApp()
  const [busy, one] = useOneAtATime()
  return (
    <div className={m.mine ? 'msg msg-me' : m.hidden ? 'msg msg-hid' : 'msg'}>
      <span className="av" aria-hidden="true">
        {initial(m.author)}
      </span>
      <div>
        {m.text && <Said text={m.text} />}
        {m.files.length > 0 && <Files m={m} />}
        <div className="mtime">
          {m.mine ? 'You' : m.author} · {when(m.at, tz)}
          {m.url && (
            <a className="like" href={m.url} target="_blank" rel="noreferrer">
              Open
              <span className="sr"> this reply on {channel}</span>
            </a>
          )}
          {canWrite && th.canLike && !m.mine && (
            <button
              type="button"
              className={m.liked ? 'like like-on' : 'like'}
              aria-disabled={busy}
              title={m.liked ? 'Take the like back' : undefined}
              onClick={() => void one(() => act(api.inbox.like({ id: m.id, on: !m.liked })))}
            >
              <Icon n="heart" size={13} /> {m.liked ? 'Liked' : 'Like'}
            </button>
          )}
          {canWrite && th.canDelete && m.mine && (
            <ConfirmButton
              className="like"
              label="Delete this reply"
              onConfirm={() =>
                void one(() =>
                  act(api.inbox.removeReply({ id: m.id }), `Reply deleted on ${channel}`),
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
              aria-disabled={busy}
              onClick={() =>
                void one(() =>
                  act(
                    api.inbox.hide({ id: m.id, on: !m.hidden }),
                    `${m.hidden ? 'Shown to everyone' : 'Hidden from other people'} on ${channel}`,
                  ),
                )
              }
            >
              {m.hidden ? 'Hidden. Show it' : 'Hide'}
            </button>
          )}
        </div>
      </div>
    </div>
  )
}

const kept: Record<string, Record<string, any>> = {}
const showing = new Set<() => void>()
const show = (again: () => void) => {
  showing.add(again)
  return () => void showing.delete(again)
}
/**
 * Something for each conversation, kept while another page is open, or the page is loaded
 * again (see `wordsStore`). A change that comes once the Inbox is closed (a photo that was going up) is kept too.
 */
function useUnsent<T>(name: string) {
  const at = BASE + name
  const read = (): Record<string, T> => {
    try {
      return (kept[at] ??= JSON.parse(wordsStore().getItem(at) ?? '{}') ?? {})
    } catch {
      return (kept[at] = {})
    }
  }
  const change = (to: (all: Record<string, T>) => Record<string, T>) => {
    kept[at] = to(read())
    try {
      wordsStore().setItem(at, JSON.stringify(kept[at]))
    } catch {} // private browsing with storage off: kept until a reload
    for (const again of showing) again()
  }
  return [React.useSyncExternalStore(show, read), change] as const
}

/** Yes or no to an invite to be a collaborator on someone's post. */
export function InviteBox({ th }: { th: Conversation }) {
  const { canWrite } = useApp()
  const [busy, one] = useOneAtATime()
  const say = (yes: boolean) =>
    void one(() =>
      act(
        api.inbox.answerInvite({ key: th.key, yes }),
        yes ? 'Accepted: the post is on your profile too' : 'Invite declined',
      ),
    )
  return (
    <div className="ib-note">
      <p className="muted small">
        {
          {
            open: 'With your yes, the post is on your profile too, and names you both.',
            yes: 'You accepted. The post is on your profile too.',
            no: 'You declined.',
            gone: 'This invite is not open any more.',
          }[th.invite!]
        }
      </p>
      {canWrite && th.invite === 'open' && (
        <div className="cm-row">
          <button
            type="button"
            className="btn primary sm"
            aria-disabled={busy}
            onClick={() => say(true)}
          >
            <Icon n="check" /> Accept
          </button>
          <button type="button" className="btn sm" aria-disabled={busy} onClick={() => say(false)}>
            Decline
          </button>
        </div>
      )}
    </div>
  )
}

/** The reply someone wrote for you to send, if any, and the box to write one in. */
export function ReplyBox({
  th,
  channel,
  form,
  toPane,
  done,
}: {
  th: Conversation
  channel: State['channels'][number]
  form: React.Ref<HTMLFormElement>
  /** Puts the keyboard in the pane around it. */
  toPane: () => void
  /** Finishes the conversation, or opens it again. */
  done: () => Promise<void>
}) {
  // With Draft access a reply waits here for someone who can send it.
  const { state, canDraft, canWrite } = useApp()
  const canPhoto = canWrite && th.canPhoto
  // Each conversation keeps its own unsent reply, so words meant for one never go to another.
  const [drafts, setDrafts] = useUnsent<string>('replies')
  const [photos, setPhotos] = useUnsent<Uploaded>('reply-photos')
  const { percent, upload } = useUploads()
  const pick = React.useRef<HTMLInputElement>(null)
  const [busy, setBusy] = React.useState(false)
  const [savedOpen, setSavedOpen] = React.useState(false)
  const reply = drafts[th.key] ?? ''
  const setReply = (text: string) => setDrafts((all) => ({ ...all, [th.key]: text }))
  const photo = photos[th.key]
  const setPhoto = (m?: Uploaded) =>
    setPhotos(({ [th.key]: _, ...rest }) => (m ? { ...rest, [th.key]: m } : rest))
  /** Puts the first of these files with the reply. */
  const addPhoto = (files: ArrayLike<File> | null) => {
    if (files?.length && percent === null)
      void upload([files[0]], ([m]) => {
        if (m) setPhoto(m)
      })
  }

  async function send(text: string, photo?: Uploaded) {
    if (!(text.trim() || photo) || busy || percent !== null) return false
    setBusy(true)
    const { key } = th
    const ok = await act(
      canWrite
        ? api.inbox.reply({
            key,
            text,
            seen: th.latest,
            photo: photo && { id: photo.id, alt: photo.alt },
          })
        : api.inbox.suggest({ key, text, seen: th.latest }),
      canWrite ? 'Reply sent' : 'Saved for someone with Write access to send',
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

  // Characters left in the reply, shown once it gets close to the channel's limit.
  // Counted as sent: some platforms name the person first.
  const left =
    channel.commentLimit -
    countFor(channel.look, withMention(th.mention, reply, channel.account?.handle?.split('@')[2])) -
    countFor(channel.look, th.warning ?? '')
  const canSend = !busy && percent === null && !!(reply.trim() || photo) && left >= 0

  return (
    <div
      onDragOver={(e) => {
        if (canPhoto && e.dataTransfer.types.includes('Files')) e.preventDefault()
      }}
      onDrop={(e) => {
        const { files } = droppedIn(e.dataTransfer)
        if (!canPhoto || !files.length) return
        e.preventDefault()
        addPhoto(files)
      }}
    >
      {/* Written by an AI agent, or with Draft access: looked over here, then sent as it is or changed first. */}
      {th.suggestion && !reply && !photo && (
        <div className="ctx sug">
          <div className="ctx-l">{th.suggestion.by} wrote a reply</div>
          <p>{th.suggestion.text}</p>
          {canDraft && (
            <div className="row">
              {canWrite && (
                <button
                  type="button"
                  className="btn primary sm"
                  disabled={busy}
                  onClick={() => {
                    // Not the reply box: a phone would open its keyboard.
                    toPane()
                    void send(th.suggestion!.text)
                  }}
                >
                  <Icon n="plane" /> Send this reply
                </button>
              )}
              {canWrite && !th.done && (
                <button
                  type="button"
                  className="btn sm"
                  disabled={busy}
                  onClick={async (e) => {
                    if (e.detail > 1) return // as for Done: the next one may be here
                    toPane()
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
      {(canWrite || (canDraft && !th.messages.at(-1)?.mine)) && (
        <form
          className="replybox"
          ref={form}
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
              if (!canPhoto || e.clipboardData.getData('text/plain')) return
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
                onChange={(e) => setPhoto({ ...photo, alt: e.target.value })}
              />
              <button
                type="button"
                className="ghost icon"
                title="Remove"
                aria-label={`Remove ${photo.name}`}
                onClick={() => {
                  setPhoto()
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
                : `Replies ${th.isPrivate ? 'privately ' : ''}as ${channel.account?.name ?? state.general.workspaceName} on ${channel.name}`}
            </span>
            {left <= 20 && (
              <span id="reply-left" className={left < 0 ? 'reply-left ring-over' : 'reply-left'}>
                {left < 0 ? `${-left} over` : `${left} left`}
              </span>
            )}
            <button className="btn primary sm" type="submit" disabled={!canSend}>
              {canWrite ? (
                <>
                  <Icon n="plane" /> Send
                </>
              ) : (
                'Save reply'
              )}
            </button>
            {canWrite && !th.done && (
              <button
                type="button"
                className="btn sm"
                disabled={!canSend}
                onClick={async (e) => {
                  if (e.detail > 1) return // as for Done
                  toPane()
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
            {canPhoto && (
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
    </div>
  )
}
