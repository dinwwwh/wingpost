import { useQuery } from '@tanstack/react-query'
import { DialogTitle } from '@ui-sdk/react/dialog'
import { diffWordsWithSpace } from 'diff'
import * as React from 'react'
import { flushSync } from 'react-dom'

import { wordings } from '../../app/auto-answer'
import { askFor, onChannel, textFor } from '../../app/platforms/count'
import { BRAND } from '../../brand'
import { inside, useApp, useLeads } from '../ctx'
import {
  accountName,
  api,
  asCalendar,
  errMsg,
  onlyHere,
  orpc,
  plural,
  pollPosts,
  type Post,
  refresh,
  type State,
  thumbOf,
  url,
  when,
  whenInText,
} from '../lib'
import {
  act,
  Brand,
  CopyButton,
  Icon,
  Modal,
  Seg,
  Tile,
  toast,
  toastError,
  useKept,
  useMinute,
  Waiting,
} from '../ui'
import { Preview } from './Preview'
import { Unreachable } from './Unlock'

/** Just made, the link comes into view whole, with the keyboard on Copy. */
const showLink = (el: HTMLElement | null) => {
  el?.querySelector('button')?.focus({ preventScroll: true })
  el?.scrollIntoView({ block: 'nearest' })
}

/** Someone's own version of a text: what they took out, and what they put in. */
function Changed({ from, to }: { from: string; to: string }) {
  const parts = React.useMemo(
    () =>
      diffWordsWithSpace(from, to, { maxEditLength: 500 }) ?? [
        { value: to, added: false, removed: false },
      ],
    [from, to],
  )
  return (
    <p>
      {parts.map((x, i) =>
        x.removed ? <del key={i}>{x.value}</del> : x.added ? <ins key={i}>{x.value}</ins> : x.value,
      )}
    </p>
  )
}

/** What they ask for, and nobody has changed yet: it stands above the post. */
const isAsked = (post: Pick<Post, 'status' | 'remarks'>) => (r: Post['remarks'][number]) =>
  post.status !== 'published' && r.now && !!(r.text || r.words)
export const askedOf = (post: Post) => post.remarks.filter(isAsked(post))

/** What people sent the link said of the post, whose text is `text`. `onUse`: takes theirs instead. */
export function Remarks({
  all,
  tz,
  text,
  written,
  onUse,
}: {
  all: Post['remarks']
  tz: string
  text: string
  /** What it says in the composer. */
  written?: string
  onUse?: (words: string) => void
}) {
  if (!all.length) return null
  return (
    <ul className="remarks" aria-label="What they said">
      {all.map((r, i) => (
        <li key={i}>
          {r.ok && (
            <strong>
              <Icon n="check" /> Looks good
            </strong>
          )}
          {r.text && <p>{r.text}</p>}
          {r.words && <Changed from={r.now ? text : r.words} to={r.words} />}
          <span className="muted small">
            {r.by && `${r.by}, `}
            {when(new Date(r.at), tz)}
            {!r.now && ', before the last change'}
          </span>
          {r.words && r.now && onUse && r.words !== written && (
            <button type="button" className="btn sm" onClick={() => onUse(r.words!)}>
              Use this text
            </button>
          )}
        </li>
      ))}
    </ul>
  )
}

/** Under the preview of a saved post: a link that shows it to someone who has no access here. */
export function SharePreview({
  post,
  tz,
}: {
  post: Pick<Post, 'id' | 'status' | 'sharedAt' | 'remarks' | 'text'>
  tz: string
}) {
  const asked = isAsked(post)
  return (
    <>
      <ShareLink
        id={post.id}
        label="Share this preview"
        shared={!!post.sharedAt}
        put={(on) => api.posts.share({ id: post.id, on })}
        about="Anyone with this link sees the post as last saved, without signing in, and can say what to change or write another text."
      />
      <Remarks all={post.remarks.filter((r) => !asked(r))} tz={tz} text={post.text} />
    </>
  )
}

/** Asked each time one looks: someone may have just answered. */
const usePlans = () => {
  const { state } = useApp()
  const its = orpc.posts.unanswered.queryOptions()
  return useQuery({ ...its, staleTime: 0, refetchInterval: pollPosts(state) }).data ?? []
}
const answersIn = ({ all, open }: { all: number; open: number }) =>
  !all
    ? 'Nothing is planned.'
    : all === 1
      ? `The one post planned has ${open ? 'no answer yet' : 'an answer'}.`
      : open
        ? `${open} of ${all} posts ${open === 1 ? 'has' : 'have'} no answer yet.`
        : `All ${all} posts have an answer.`

/** In the Queue, with every channel shown: who has a plan to look over, and has not answered. */
export function PlansOut({ onPick }: { onPick: (group: string) => void }) {
  const { state } = useApp()
  const plans = usePlans()
  if (!plans.length) return null
  return (
    <section className="plan-link">
      <h3>Plans you shared</h3>
      <ul className="plans-out">
        {plans.map((p) => (
          <li key={p.id}>
            <button type="button" className="link" onClick={() => onPick(p.id)}>
              {state.groups.find((g) => g.id === p.id)?.name}
            </button>
            <span className="muted small">{answersIn(p)}</span>
          </li>
        ))}
      </ul>
    </section>
  )
}

/** A window for a link to something: what whoever has it sees, the link, and what goes with it. */
export function ShareBox({
  title,
  about,
  onClose,
  children,
}: {
  title: string
  about: string
  onClose: () => void
  children: React.ReactNode
}) {
  return (
    <Modal onClose={onClose} className="cm-dialog gd">
      <div className="gd-head">
        <div className="grow">
          <DialogTitle>{title}</DialogTitle>
        </div>
        <button type="button" className="ghost icon" aria-label="Close" onClick={onClose}>
          <Icon n="x" />
        </button>
      </div>
      <div className="gd-body">
        <p className="muted small">{about}</p>
        {children}
      </div>
    </Modal>
  )
}

/** In the Queue, with a group picked: a link to all that is planned for it. */
export function SharePlan({
  group,
  onClose,
}: {
  group: State['groups'][number]
  onClose: () => void
}) {
  const mine = usePlans().find((p) => p.id === group.id)
  return (
    <ShareBox
      title={`Share what is planned for ${group.name}`}
      about="Anyone with this link sees the next 50 posts for this group, drafts with a day too, as they are at that time, without signing in. They can say what to change, or write another text."
      onClose={onClose}
    >
      <ShareLink
        id={group.id}
        label="Make a link"
        shared={!!group.shared}
        put={async (on) => {
          const made = await api.groups.share({ id: group.id, on })
          void refresh(orpc.state.key())
          void refresh(orpc.posts.unanswered.key())
          return made
        }}
      />
      {group.shared && mine && <p className="small">{answersIn(mine)}</p>}
      {group.shared && (
        <label className="grp-ch plan-auto">
          <input
            type="checkbox"
            checked={!!group.likedGoOut}
            onChange={(e) => {
              const on = e.target.checked
              void act(api.groups.setLikedGoOut({ id: group.id, on }), on ? 'On' : 'Off')
            }}
          />
          <span>
            What they say decides: a draft they like, with no words to it, goes out at its time. A
            scheduled post they want changed goes back to your drafts.
          </span>
        </label>
      )}
    </ShareBox>
  )
}

/** From Analytics: a link to the numbers, of the group picked or of every channel. */
export function ShareReport({
  group,
  onClose,
}: {
  group?: State['groups'][number]
  onClose: () => void
}) {
  const { state } = useApp()
  const id = group?.id ?? 'all'
  const shared = state.sharedReports.find((x) => x.id === id)
  const paid = state.channels.some(
    (c) => ['x', 'zernio-x'].includes(c.platform) && (!group || group.channels.includes(c.id)),
  )
  return (
    <ShareBox
      title={`Share these numbers${group ? ` of ${group.name}` : ''}`}
      about={`Anyone with this link sees this page as it is at that time, for any days they pick, without signing in: a client or a sponsor. It leaves out your labels, who writes to you and the accounts you compare with.${paid ? ' The numbers from X are those you last looked at here, as X charges for reading them.' : ''}`}
      onClose={onClose}
    >
      <ShareLink
        id={`report-${id}`}
        label="Make a link"
        shared={!!shared}
        put={async (on) => {
          const made = await api.analytics.share({ id, on })
          void refresh(orpc.state.key())
          return made
        }}
        below={InSheets}
      />
      {shared && <ReportNote key={id} id={id} saved={shared.note} />}
    </ShareBox>
  )
}

/** The same numbers in a spreadsheet of your own. */
function InSheets({ link }: { link: string }) {
  const [of, setOf] = React.useState<'posts' | 'followers'>('posts')
  const table = `${link}.csv${of === 'followers' ? '?of=followers' : ''}`
  const cell = `=IMPORTDATA("${table}")`
  return (
    <details className="cd-setup in-sheets">
      <summary>Use them in Google Sheets or Excel</summary>
      <Seg
        label="What the table has"
        value={of}
        onChange={setOf}
        options={[
          ['posts', 'Each post'],
          ['followers', 'Followers by day'],
        ]}
      />
      <div className="cb-row">
        <code>{cell}</code>
        <CopyButton text={cell} />
      </div>
      <p className="small muted">
        Paste this in a cell of a Google Sheet: it gets the numbers of the last 365 days, and reads
        them again every hour while it is open. In Excel, use Data › From Web with the address
        between the quotes. Charts and reports you make of them stay up to date.
      </p>
    </details>
  )
}

/** What you say of the numbers, above them behind the link. */
function ReportNote({ id, saved }: { id: string; saved: string }) {
  const [typed, setTyped] = React.useState<string | null>(null)
  const note = typed ?? saved
  return (
    <form
      className="saved-new report-say"
      onSubmit={async (e) => {
        e.preventDefault()
        if (await act(api.analytics.note({ id, note }), 'Saved'))
          setTyped((now) => (now === typed ? null : now))
      }}
    >
      <textarea
        className="input"
        aria-label="Words above the numbers"
        rows={3}
        maxLength={2000}
        value={note}
        onChange={(e) => setTyped(e.target.value)}
        placeholder="Words above the numbers, if you like: what went well, why, and what comes next."
      />
      <button className="btn sm" type="submit" disabled={note.trim() === saved}>
        Save
      </button>
    </form>
  )
}

function ShareLink({
  id,
  shared,
  put,
  below: Below,
  ...more
}: {
  id: string
  /** It has a link already. */
  shared: boolean
  put: (on: boolean) => Promise<{ link: string | null }>
  label: string
  about?: string
  /** What else can be done with the link, below it. */
  below?: React.ComponentType<{ link: string }>
}) {
  const [now, setNow] = React.useState<{ link: string | null }>()
  // Shared before: its link shows again.
  const kept = useQuery({
    queryKey: ['link', id, shared],
    queryFn: () => put(true),
    enabled: shared && !now,
    staleTime: Infinity,
    gcTime: 0,
  })
  const link = (now ?? kept.data)?.link
  return (
    <>
      <LinkToSend {...more} link={link} put={async (on) => setNow(await put(on))} />
      {link && Below && <Below link={link} />}
    </>
  )
}

/** A button that makes a link, then the link, to copy, send or stop. */
export function LinkToSend({
  label,
  link,
  put,
  about,
}: {
  label: string
  link?: string | null
  put: (on: boolean) => Promise<unknown>
  /** Who sees what with it, under the link. */
  about?: string
}) {
  const { state } = useApp()
  const leads = useLeads(!!link && state.isPublic)
  const [pressed, setPressed] = React.useState(false)
  const [busy, setBusy] = React.useState(false)
  const set = async (on: boolean) => {
    setBusy(true)
    setPressed(true)
    try {
      await put(on)
      if (!on) toast('The link does not work any more')
    } catch (e) {
      toastError(e)
    } finally {
      setBusy(false)
    }
  }
  if (!link)
    return (
      <button
        type="button"
        className="btn sm share-on"
        // The sharing just stopped: the keyboard stays here.
        autoFocus={pressed}
        disabled={busy}
        onClick={() => set(true)}
      >
        <Icon n="globe" /> <span className="one-line">{label}</span>
      </button>
    )
  return (
    <div className="share-link" ref={pressed ? showLink : undefined}>
      <input
        className="input mono"
        readOnly
        aria-label="Link to share"
        value={link}
        onFocus={(e) => e.currentTarget.select()}
      />
      <div className="share-acts">
        <CopyButton text={link} className="btn sm" />
        {'share' in navigator && (
          <button
            type="button"
            className="btn sm"
            onClick={() =>
              navigator.share({ url: link }).catch((e) => {
                // Closed without sending: nothing to say.
                if (e.name !== 'AbortError') toastError(e)
              })
            }
          >
            <Icon n="share" /> Send
          </button>
        )}
        <button type="button" className="ghost" disabled={busy} onClick={() => set(false)}>
          Stop sharing
        </button>
      </div>
      {!state.isPublic && (
        <p className="small link-near">
          Only {onlyHere(link) ? 'this computer' : 'devices on your network'} can open this link.
          For anyone else, {BRAND.name} needs a public address: set it in Settings › General.
        </p>
      )}
      {leads?.inside && (
        <p className="small link-near">
          From this server, {inside(leads)} If it does so everywhere, nobody else can open this
          link.
        </p>
      )}
      {about && <p className="muted small">{about}</p>}
    </div>
  )
}

/** Where the person who looks says what they think. Of many posts, each has only the buttons first. */
function Answer({
  link,
  post: { id, version, text: now },
  many,
  by,
  onSent,
}: {
  link: string
  post: SeenPost
  many: boolean
  by: string
  onSent: () => Promise<unknown>
}) {
  // A phone may end the page while they look something up elsewhere: their words stay.
  const [text, setText] = useKept(`say-${id}`, '')
  const [open, setOpen] = React.useState(!many || !!text)
  /** The text of the post as they would have it, while they write it. */
  const [own, setOwn] = useKept<string | null>(`own-${id}`, null)
  const [busy, setBusy] = React.useState(false)
  const [said, setSaid] = React.useState('')
  const box = React.useRef<HTMLTextAreaElement>(null)
  const ownBox = React.useRef<HTMLTextAreaElement>(null)
  const edit = () => {
    flushSync(() => setOwn(now))
    ownBox.current?.focus()
  }
  const send = async (ok: boolean) => {
    if (own !== null && own.trim() === now?.trim()) return setSaid('Change the text first.')
    if (!ok && own === null && !text.trim()) {
      if (open) setSaid('Write what you would change first.')
      flushSync(() => setOpen(true))
      box.current?.focus()
      return
    }
    setBusy(true)
    try {
      await api.posts.remark({
        key: link,
        id,
        seen: version,
        ok,
        text,
        words: own ?? undefined,
        by,
      })
      setText('')
      setOwn(null)
      setOpen(!many)
      setSaid(many ? 'Sent.' : 'Sent. You can close this page.')
    } catch (e) {
      setSaid(errMsg(e))
    } finally {
      setBusy(false)
      // Also when it was not taken: the post may have changed.
      void onSent()
    }
  }
  return (
    <div className="shared-say no-print">
      {own !== null && (
        <>
          <label className="flabel" htmlFor={`own-${id}`}>
            The text as you would have it
          </label>
          <textarea
            id={`own-${id}`}
            ref={ownBox}
            className="input"
            rows={Math.min(own.split('\n').length + 4, 16)}
            maxLength={10_000}
            value={own}
            onChange={(e) => {
              setOwn(e.target.value)
              setSaid('')
            }}
          />
        </>
      )}
      {open && own === null && (
        <>
          <label className="flabel" htmlFor={`say-${id}`}>
            What do you think?
          </label>
          <textarea
            id={`say-${id}`}
            ref={box}
            className="input"
            rows={3}
            maxLength={2000}
            placeholder="What you would change, if anything"
            value={text}
            onChange={(e) => setText(e.target.value)}
          />
        </>
      )}
      <div className="share-acts">
        {own !== null ? (
          <>
            <button
              type="button"
              className="btn primary"
              disabled={busy}
              onClick={() => send(false)}
            >
              Send this text
            </button>
            <button type="button" className="btn" disabled={busy} onClick={() => setOwn(null)}>
              Cancel
            </button>
          </>
        ) : (
          <>
            <button
              type="button"
              className={many ? 'btn' : 'btn primary'}
              disabled={busy}
              onClick={() => send(true)}
            >
              <Icon n="check" /> Looks good
            </button>
            <button type="button" className="btn" disabled={busy} onClick={() => send(false)}>
              Ask for a change
            </button>
            {now !== null && (
              <button type="button" className="btn" disabled={busy} onClick={edit}>
                Edit the text
              </button>
            )}
          </>
        )}
      </div>
      <p className="muted small" role="status">
        {said}
      </p>
    </div>
  )
}

/** Who answers, kept on their device for the next time. */
export function useMyName() {
  const [name, setName] = React.useState(() => {
    try {
      return localStorage.getItem('answers:by') ?? ''
    } catch {
      return ''
    }
  })
  return [
    name,
    (to: string) => {
      setName(to)
      try {
        localStorage.setItem('answers:by', to)
      } catch {}
    },
  ] as const
}

export type Seen = Awaited<ReturnType<typeof api.posts.shared>>
type SeenPost = Seen['posts'][number]

/** When it goes out: "is planned for tomorrow, 9:00 AM (Asia/Saigon)". */
export function timeOf(p: SeenPost, tz: string) {
  if (p.out) return `It went out ${whenInText(p.at!, tz)}.`
  if (!p.at) return 'It has no time to go out yet.'
  const is = p.draft ? 'is a draft' : `${+p.at > Date.now() ? 'is' : 'was'} planned`
  return `It ${is} for ${whenInText(p.at, tz)} (${tz.replaceAll('_', ' ')}).`
}

/** How a post looks on each of its channels. */
export function Looks({ p, s }: { p: SeenPost; s: Seen }) {
  const { post } = p
  const Name = s.plan ? 'h3' : 'h2'
  return (
    // The words as they go out, also where the page around them is translated.
    <div className="shared-all" translate="no">
      {p.channels.map(({ words, article, quoted, comment, ...rest }) => {
        const c = { ...rest, picture: s.pictures[rest.id] ?? null }
        const { thread, files } = onChannel(c.id, { ...post, thread: c.thread }, post.media)
        return (
          <section key={c.id} aria-label={c.name}>
            <Name className="shared-ch">
              <Tile id={c.platform} short={c.short} size="sm" title={c.name} /> {accountName(c)}
            </Name>
            <Preview
              c={c}
              tz={s.tz}
              cards={false}
              parts={textFor(c.threads, words, thread)}
              article={article}
              firstComment={comment}
              media={files}
              story={post.story}
              storyText={c.storyText && post.storyText}
              carousel={post.carousel}
              collaborators={c.collaborators ? post.collaborators : []}
              tags={c.tags ? post.tags : []}
              music={c.music ? post.music : c.sound ? post.sound : null}
              topic={c.topic ? post.topic : null}
              background={c.background ? post.background : null}
              textAbove={c.textAbove && post.textAbove}
              commentPrompt={c.commentPrompt && post.commentPrompt}
              button={c.button ? post.button : null}
              event={c.event ? post.event : null}
              summary={c.summary ? post.summary : null}
              warning={c.warning ? (post.warning ?? undefined) : undefined}
              sensitive={c.sensitive && !!post.sensitive}
              poll={
                post.poll && c.poll
                  ? { ...post.poll, ...(c.poll.question && askFor(c.threads, words, thread)) }
                  : null
              }
              quoted={
                quoted && {
                  text: quoted.text,
                  image: quoted.media[0] && url(thumbOf(quoted.media[0])),
                }
              }
              at={p.at ?? new Date()}
            />
          </section>
        )
      })}
      {p.likedComment && (
        <p className="muted">
          Once it has {plural(p.likedComment.likes, 'like')}, this comment follows: “
          {p.likedComment.text}”
        </p>
      )}
      {p.wordAnswer && (
        <p className="muted">
          Comments that say “{p.wordAnswer.word}” get this answer: “
          {wordings(p.wordAnswer).join('” or “')}”
        </p>
      )}
    </div>
  )
}

/** The page behind such a link: how the post, or each one planned, looks on each channel, and when it goes out. */
export function Shared({ link }: { link: string }) {
  // Its time passes while the page is open.
  useMinute()
  /** Of a plan, only these: those without an answer when that was asked, so one answered stays. */
  const [only, setOnly] = React.useState<string[]>()
  const q = useQuery({
    ...orpc.posts.shared.queryOptions({ input: { key: link } }),
    refetchInterval: (x) => (x.state.status === 'error' ? 5000 : false),
  })
  const s = q.data
  const title = s?.plan ? 'Posts to look over' : 'A post to look over'
  React.useEffect(() => {
    document.title = `${title} · ${s?.by.name ?? 'Wingpost'}`
  }, [title, s])
  const [by, setBy] = useMyName()
  const gone = (q.error as { code?: string } | null)?.code === 'NOT_FOUND'
  if (q.isError && !gone && !s) return <Unreachable retry={() => q.refetch()} />
  if (q.isLoading) return <Waiting />
  const shown = gone ? undefined : s
  const many = !!shown?.plan
  const calendar = asCalendar(url(`calendar/${link}.ics`))
  // Nobody said anything about them, or not since they changed.
  const open = (shown?.posts ?? []).filter((p) => !p.remarks.at(-1)?.now)
  return (
    <div className="shared">
      <header className="e-lhead">
        <Brand by={shown?.by} />
      </header>
      <main>
        <h1 className="serif e-h1">{shown ? title : 'Nothing to see here'}</h1>
        <p className="muted">
          {!shown
            ? 'This link does not work any more. Ask the person who sent it for a new one.'
            : !many
              ? timeOf(shown.posts[0], shown.tz)
              : shown.posts.length
                ? `What is planned for ${shown.plan}, the soonest first. Times are in ${shown.tz.replaceAll('_', ' ')}.${shown.likedGoOut ? ' What you say decides: a draft you like goes out at its time, and a post you want changed waits.' : ''}`
                : `Nothing is planned for ${shown.plan} yet. Look again later.`}
        </p>
        {many && (
          <p className="muted small no-print">
            See it in your own calendar: <a href={calendar.device}>Apple or Outlook</a>,{' '}
            <a href={calendar.google} target="_blank" rel="noreferrer">
              Google
            </a>
            . It stays up to date there.
          </p>
        )}
        {shown?.posts.some((p) => !p.out) && (
          <label className="field shared-by no-print">
            <span className="flabel">Your name (optional)</span>
            <input
              className="input"
              autoComplete="name"
              maxLength={60}
              value={by}
              onChange={(e) => setBy(e.target.value)}
            />
          </label>
        )}
        {many && (only || (open.length > 0 && open.length < shown.posts.length)) && (
          <button
            type="button"
            className="btn sm shared-open no-print"
            onClick={() => setOnly(only ? undefined : open.map((p) => p.id))}
          >
            {only
              ? `Show all ${shown.posts.length} posts`
              : `Show only the ${open.length === 1 ? 'one' : `${open.length} posts`} without an answer`}
          </button>
        )}
        {shown?.posts
          .filter((p) => !only || only.includes(p.id))
          .map((p) => (
            <article key={p.id} className={many ? 'shared-one' : undefined}>
              {many && (
                <h2 className="serif">{when(p.at!, shown.tz) + (p.draft ? ' (a draft)' : '')}</h2>
              )}
              <Looks p={p} s={shown} />
              <Remarks all={p.remarks} tz={shown.tz} text={p.text ?? ''} />
              {!p.out && (
                <Answer link={link} post={p} many={many} by={by} onSent={() => q.refetch()} />
              )}
            </article>
          ))}
      </main>
    </div>
  )
}
