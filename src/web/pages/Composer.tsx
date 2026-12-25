import { useQuery } from '@tanstack/react-query'
import { DialogTitle } from '@ui-sdk/react/dialog'
import * as React from 'react'

import type { Poll } from '../../app/platforms/types'
import { PickChannels, useApp, useRoute } from '../ctx'
import {
  accountName,
  addDays,
  api,
  askFor,
  BASE,
  canChangePost,
  canPost,
  countFor,
  errMsg,
  fromZoned,
  linksOnX,
  MAX_ALT,
  MAX_THREAD,
  newKey,
  orpc,
  PHOTO_TYPES,
  type Post,
  PST,
  refresh,
  textFor,
  toThread,
  tzLabel,
  VIDEO_TYPES,
  whenInText,
  zoned,
} from '../lib'
import {
  act,
  ConfirmButton,
  Find,
  Icon,
  Linked,
  Modal,
  notConnected,
  Switch,
  Tile,
  toast,
  toastError,
} from '../ui'
import { Thumb, useUploads, withWords } from './Media'
import { PollFields, pollSent } from './PollFields'
import { Preview } from './Preview'
import { canReword, Reword } from './Reword'
import { SavedTexts } from './SavedTexts'

type M = {
  id: string
  name: string
  kind: string
  alt: string
  path?: string
  width: number | null
  height: number | null
  cover?: number | null
  ai?: boolean
}
/** What a new post starts from: a post as shown. */
type Copy = Pick<
  Post,
  | 'text'
  | 'thread'
  | 'firstComment'
  | 'overrides'
  | 'channels'
  | 'story'
  | 'carousel'
  | 'poll'
  | 'ai'
  | 'collaborators'
  | 'trial'
> & {
  media: M[]
}
const ring = (r: number | null) =>
  r === null || r > 20 ? 'ring' : r < 0 ? 'ring ring-over' : 'ring ring-warn'
const circ = 2 * Math.PI * 8
/** Library files shown at once: thousands would make a phone wait. */
const LIB = 60
export type ComposeInit = {
  id?: string
  date?: string
  time?: string
  channels?: string[]
  /** Opens on what this channel got: its version and its preview. */
  show?: string
  media?: M[]
  /** Words brought from another page (see `newPostUrl`). */
  text?: string
  /** A post to start from, as a new post ("Duplicate"). */
  copy?: Copy
}

export function Composer({ init, onClose }: { init: ComposeInit; onClose: () => void }) {
  const existing = useQuery({
    ...orpc.posts.get.queryOptions({ input: { id: init.id ?? '' } }),
    enabled: !!init.id,
    // Always the post as saved now, never an older copy from the cache: a save is checked against it.
    refetchOnMount: 'always',
    // Offline, it fails at once and says so, rather than wait and open by itself later.
    networkMode: 'always',
    // While it is being taken down, show each channel's progress as it happens.
    refetchInterval: (q) =>
      q.state.data?.status === 'deleting' &&
      q.state.data.targets.some((t: { takedown?: string | null }) => t.takedown === 'pending')
        ? 3000
        : false,
  })
  // Opens once the post has been fetched since the composer opened: never from a cached copy, also
  // when that fetch failed (offline).
  const [opened, setOpened] = React.useState(false)
  if (!opened && existing.isSuccess && existing.isFetchedAfterMount) setOpened(true)
  // Deleted meanwhile (in another tab, by an agent) or not reachable: say so, rather than open nothing.
  // A failed check in the background while it is open keeps it open: only a deleted post closes it.
  const failed =
    !!init.id && existing.isError && (!opened || (existing.error as any)?.code === 'NOT_FOUND')
  const { scope } = useApp()
  React.useEffect(() => {
    if (!failed) return
    const gone = (existing.error as any)?.code === 'NOT_FOUND'
    toastError(
      gone
        ? keepAsNew(init.id!)
          ? 'This post was deleted. Your words are in New post.'
          : 'This post was deleted.'
        : existing.error,
    )
    void refresh()
    onClose()
  }, [failed])
  if (init.id && !opened) return null
  const post = existing.data ?? null
  // Gone out meanwhile: it opens again as it went out, not with words that were never sent.
  const fixed = !!post && !canChangePost(scope, post.status)
  return <Editor key={`${init.id ?? 'new'}:${fixed}`} init={init} post={post} onClose={onClose} />
}

// Unsent words survive closing the composer by accident (Escape, a tap outside, a reload): a new
// post's, in this tab only (another tab writing a new post has its own), and the changes to a
// saved one (kept only while nobody else has changed that post).
const UNSENT = `${BASE}unsent`
const storeFor = (post: Post | null) => (post ? localStorage : sessionStorage)
type Unsent = {
  text: string
  thread: string[]
  fc: string
  ov: Record<string, string>
  media: M[]
  story?: boolean
  carousel?: boolean
  poll?: Poll
  ai?: boolean | null
  collabs?: string
  trial?: boolean
  channels?: string[]
  // A new post's time, and its save key once a save was sent: sent again, it is the post it may
  // have made already.
  date?: string
  time?: string
  key?: string
}
const unsentKey = (post: Post | null) => (post ? `${UNSENT}:${post.id}` : UNSENT)
/** The files as kept with unsent words: what the composer shows of them. */
const files = (ms: M[]) =>
  ms.map(({ id, name, kind, alt, path, width, height, cover, ai }) => ({
    id,
    name,
    kind,
    alt,
    path,
    width,
    height,
    cover,
    ai,
  }))
/** Puts the keyboard in a part just added: its first field, else its switch. */
const focusIn = (el: HTMLElement | null) =>
  (
    el?.querySelector<HTMLElement>('textarea, input[type=text]') ??
    el?.querySelector<HTMLElement>('[role=switch]') ??
    el
  )?.focus()

/** One of the extras a post has: its switch takes it off. */
const Extra = ({
  id,
  name,
  disabled,
  onOff,
  children,
}: {
  id: string
  name: string
  disabled?: boolean
  onOff: () => void
  children: React.ReactNode
}) => (
  <div id={id} className="cm-sec">
    <div className="cm-label">
      <span>{name}</span>
      <Switch on onChange={onOff} label={name} disabled={disabled} />
    </div>
    {children}
  </div>
)

/** Usernames as typed ("@anna, ben") and as sent. */
const withAt = (names: string[]) => names.map((name) => `@${name}`).join(' ')
const usernames = (typed: string) =>
  typed
    .toLowerCase()
    .split(/[\s,]+/)
    .map((name) => name.replace(/^@/, ''))
    .filter(Boolean)

const asSaved = (post: Copy): Unsent => ({
  text: post.text,
  thread: post.thread,
  fc: post.firstComment ?? '',
  ov: post.overrides,
  media: files(post.media),
  story: post.story,
  // Left out when off, as in words kept before there were carousels.
  carousel: post.carousel || undefined,
  poll: post.poll ?? undefined,
  ai: post.ai,
  collabs: withAt(post.collaborators) || undefined,
  trial: post.trial || undefined,
  channels: post.channels.toSorted(),
})
function readUnsent(post: Post | null): Unsent | null {
  try {
    const u = JSON.parse(storeFor(post).getItem(unsentKey(post)) ?? 'null')
    if (!u || !post || u.at === new Date(post.updatedAt).getTime()) return u
    // Changed since only in other ways (moved on the calendar, retried): the words still hold.
    if (JSON.stringify(u.saved) === JSON.stringify(asSaved(post))) return u
    localStorage.removeItem(unsentKey(post)) // its words were changed since: as saved, they win
    return null
  } catch {
    return null
  }
}
/** A deleted post's unsent words go to New post (when that has none of its own): true if moved. */
function keepAsNew(id: string) {
  try {
    const kept = localStorage.getItem(`${UNSENT}:${id}`)
    localStorage.removeItem(`${UNSENT}:${id}`)
    if (!kept || sessionStorage.getItem(UNSENT)) return false
    sessionStorage.setItem(UNSENT, kept)
    return true
  } catch {
    return false
  }
}
function writeUnsent(post: Post | null, u: Unsent | null) {
  try {
    const keep = post
      ? u && JSON.stringify(u) !== JSON.stringify(asSaved(post))
      : u &&
        (u.media.length > 0 ||
          [u.text, u.fc, ...u.thread, ...Object.values(u.ov)].some((t) => t?.trim()))
    if (keep)
      storeFor(post).setItem(
        unsentKey(post),
        JSON.stringify({
          ...u,
          at: post && new Date(post.updatedAt).getTime(),
          saved: post && asSaved(post),
        }),
      )
    else storeFor(post).removeItem(unsentKey(post))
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
  const { state, tz: liveTz, scope, canDraft, canWrite, canFull, compose } = useApp()
  // The date and time are read in the zone they were filled in: a time zone changed meanwhile (in
  // Settings, another tab) never moves the post.
  const [tz] = React.useState(liveTz)
  const { go } = useRoute()
  // A channel turned off since the post was saved still shows, so it can be taken off the post.
  const chans = state.channels.filter((c) => c.enabled || post?.channels.includes(c.id))
  const usable = chans.filter(canPost)
  const z0 = post?.scheduledAt ? zoned(post.scheduledAt, tz) : null
  // A duplicate keeps no unsent words: it shares the new post's place for them, and those words
  // cannot be made again, while a copy can.
  // A post that can no longer be changed (it went out meanwhile) shows as it is.
  const [restored] = React.useState(() =>
    init.copy || (post && !canChangePost(scope, post.status)) ? null : readUnsent(post),
  )
  const [chosen, setSel] = React.useState<string[]>(
    () =>
      restored?.channels?.filter(
        (id) => usable.some((c) => c.id === id) || post?.channels.includes(id),
      ) ??
      post?.channels ??
      // A copy goes only where a post can go now: not to a channel removed or turned off since.
      init.copy?.channels.filter((id) => usable.some((c) => c.id === id)) ??
      init.channels?.filter((id) => usable.some((c) => c.id === id)) ??
      usable.map((c) => c.id),
  )
  // A channel removed or turned off meanwhile (in another tab, by an agent) drops out, so saving
  // still works.
  const sel = chosen.filter((id) => chans.some((c) => c.id === id))
  // The post as opened: a save says which version it changes, and unsent words belong to it.
  const [opened] = React.useState(post)
  // Sent with each save: a save sent again after a lost answer changes the post it made.
  const [saveKey] = React.useState(() => restored?.key ?? newKey())
  // Kept with the words only once a save was sent: a tab duplicated before then (which copies
  // them) writes a post of its own, not over this one.
  const [tried, setTried] = React.useState(!!restored?.key)
  const from = post ?? init.copy
  const start = restored ?? (from ? asSaved(from) : null)
  // Words brought from another page go after the ones kept here.
  const [text, setText] = React.useState<string>(() =>
    [start?.text, init.text].filter(Boolean).join('\n\n'),
  )
  const [ov, setOv] = React.useState<Record<string, string>>(() => start?.ov ?? {})
  const [thread, setThread] = React.useState<string[]>(start?.thread ?? [])
  const [fcOn, setFcOn] = React.useState<boolean>(!!start?.fc)
  const [fc, setFc] = React.useState<string>(start?.fc ?? '')
  // A story shows its photo or video only: the text stays here as a note, the rest is left out.
  const [story, setStory] = React.useState(!!start?.story)
  const [carousel, setCarousel] = React.useState(!!start?.carousel)
  const [poll, setPoll] = React.useState<Poll | null>(start?.poll ?? null)
  const asked = poll ? pollSent(poll) : null
  // Null: nobody is invited.
  const [collabs, setCollabs] = React.useState(start?.collabs ?? null)
  const [trial, setTrial] = React.useState(!!start?.trial)
  // Null: as its files say.
  const [aiPick, setAi] = React.useState(start?.ai ?? null)
  React.useEffect(() => {
    if (restored) toast(post ? 'Restored your unsaved changes' : 'Restored your unsent post')
    if (init.copy) toast('A copy of the post, as a new post')
  }, [])
  // Files kept with unsent words come back too (a copy kept before files were kept has none), with
  // the files picked to start it (Media › Use in new post).
  const [media, setMedia] = React.useState<M[]>(() => {
    const kept = restored?.media ?? post?.media ?? init.copy?.media ?? []
    // A file brought from Media comes with the alt text written there, also when it was in already.
    const brought = new Map((init.media ?? []).map((m) => [m.id, m]))
    return [
      ...kept.map((k) => brought.get(k.id) ?? k),
      ...(init.media ?? []).filter((m) => !kept.some((k) => k.id === m.id)),
    ]
  })
  // A new post is at the default time: today, or tomorrow once that time has passed. Today picked in
  // the Calendar after the default time is the next full hour.
  const [first] = React.useState((): [string, string] => {
    if (z0) return [z0.date, z0.time]
    // Back as it was picked, unless opened at a time picked now (in the Calendar).
    if (restored?.date && restored.time && !init.date && !init.time)
      return [restored.date, restored.time]
    const now = zoned(new Date(), tz)
    const def = state.general.defaultTime
    const day = init.date ?? now.date
    if (init.time) return [day, init.time]
    if (day !== now.date || now.time < def) return [day, def]
    if (init.date && now.hour < 23) return [day, `${String(now.hour + 1).padStart(2, '0')}:00`]
    return [addDays(now.date, 1), def]
  })
  const [date, setDate] = React.useState(first[0])
  const [time, setTime] = React.useState(first[1])
  // As asSaved() has them. A first comment switched off is not kept, so it never comes back on.
  const words = {
    text,
    thread,
    fc: fcOn ? fc : '',
    ov,
    media: files(media),
    story,
    carousel: carousel || undefined,
    poll: asked ?? undefined,
    ai: aiPick,
    collabs: withAt(usernames(collabs ?? '')) || undefined,
    trial: trial || undefined,
  }
  React.useEffect(() => {
    if (init.copy) return
    const key = tried ? saveKey : undefined
    writeUnsent(
      opened,
      opened
        ? { ...words, channels: chosen.toSorted() }
        : { ...words, channels: chosen, date, time, key },
    )
  }, [
    opened,
    text,
    thread,
    fc,
    fcOn,
    ov,
    media,
    story,
    carousel,
    poll,
    aiPick,
    collabs,
    trial,
    chosen,
    date,
    time,
    tried,
  ])
  const [tabPick, setTab] = React.useState<string>(
    init.show && ov[init.show] !== undefined ? init.show : 'all',
  )
  // A video's cover is the file's, saved at once: not a change to the post.
  const [covers, setCovers] = React.useState<Record<string, number>>({})
  const shown = media.map((m) => (m.id in covers ? { ...m, cover: covers[m.id] } : m))
  const [pv, setPv] = React.useState<string | null>(init.show ?? null)
  const [libOpen, setLibOpen] = React.useState(false)
  const [libWords, setLibWords] = React.useState('')
  const [savedOpen, setSavedOpen] = React.useState(false)
  // The box last typed in (the post, a thread part, the first comment): a saved text goes there.
  const typedIn = React.useRef<HTMLTextAreaElement>(null)
  // Said once files are in: the newest, whose alt text is next.
  const [added, setAdded] = React.useState<M[]>([])
  // The file just added, whose alt text field takes the focus once (not on later changes).
  const altNext = React.useRef<string | null>(null)
  const add = (ms: M[]) => {
    setMedia((m) => [...m, ...ms])
    setAdded(ms)
    altNext.current = ms[0]?.id ?? null
  }
  // A control used went away (a library file picked, a file or thread post removed, Use main text):
  // carry on where it led, not at the top of the page.
  React.useEffect(() => {
    const id = altNext.current
    altNext.current = null
    if (document.activeElement !== document.body) return
    const alt = id && document.getElementById(`alt-${id}`)
    ;(alt || document.getElementById('cm-text'))?.focus()
  }, [media, thread.length, ov])
  // A failed save's reason, shown until the post or its time is changed.
  const [fail, setFail] = React.useState<{ msg: string; key: string } | null>(null)
  // A failed save says why where the person can see it, not below the fold.
  const errBox = React.useRef<HTMLDivElement>(null)
  const [rewording, setRewording] = React.useState(false)
  const [busy, setBusy] = React.useState(false)
  const { percent, upload, cancel } = useUploads()
  const uploading = percent !== null
  const held = busy || uploading
  const out = post?.status === 'published' || post?.status === 'publishing'
  // Out on some channel already: it can be changed and scheduled, but not be a draft again.
  const partOut = post?.targets.some((t) => t.status === 'published' || t.remoteId)
  // While a save or an upload is under way the composer stays open, so its answer lands here.
  const close = () => {
    if (!held) onClose()
  }
  const fileImg = React.useRef<HTMLInputElement>(null)
  const fileVid = React.useRef<HTMLInputElement>(null)
  const readOnly = post ? !canChangePost(scope, post.status) : !canDraft

  const selC = chans.filter((c) => sel.includes(c.id))
  // Channel tabs show while several are picked, or one has its own version: typing goes where it
  // is seen, and a version is never out of reach.
  const tabs = !story && (selC.length > 1 || selC.some((c) => ov[c.id] !== undefined))
  const tab = tabs && sel.includes(tabPick) ? tabPick : 'all'
  // Tabs gone: typing went to the main text, and stays there when they come back.
  if (!tabs && tabPick !== 'all') setTab('all')
  const pvId = pv && sel.includes(pv) ? pv : (selC[0]?.id ?? null)
  const pvC = chans.find((c) => c.id === pvId)
  const threadC = selC.filter((c) => c.threads)
  // Channels the post is out on already keep what they got, so new words do not count there.
  const outOn = new Set(
    post?.targets.filter((t) => t.status === 'published').map((t) => t.channelId),
  )
  const dueC = selC.filter((c) => !outOn.has(c.id))
  const plainC = selC.filter((c) => !c.threads)
  const canThread = !story && threadC.length > 0
  // Empty thread posts are never sent; channels without threads get the parts joined.
  const sentThread = story ? [] : thread.filter((t) => t.trim())
  // Where the thread goes, and how: "X and Bluesky as replies; Facebook as comments; Telegram gets one post".
  const ai = aiPick ?? media.some((m) => m.ai)
  // Several photos and no video, where a channel can show them so.
  const canSwipe =
    !story &&
    media.length > 1 &&
    media.every((m) => m.kind === 'image') &&
    selC.some((c) => c.carousel)
  const aiC = selC.filter((c) => c.aiLabel)
  const pollC = selC.filter((c) => c.poll)
  const pollFits = pollC.filter((c) => !!c.poll!.files === media.length > 0)
  // Those that show the question on its own, and the one that ends a poll when it likes.
  const askC = pollC.filter((c) => c.poll!.question)
  const endC = pollC.filter((c) => c.poll!.ownEnd)
  const noAiC = selC.filter((c) => !c.aiLabel)
  const names = (cs: typeof selC) => new Intl.ListFormat('en').format(cs.map((c) => c.name))
  // Channels this post would fail on, unless they are fixed before its time. With none that can
  // post, none can be picked: what to connect is said all the same.
  const broken = usable.length ? dueC.filter(notConnected) : chans
  const HOW = { replies: 'as replies', comments: 'as comments', messages: 'as separate messages' }
  const asOne = plainC.length
    ? `${names(plainC)} get${plainC.length === 1 ? 's' : ''} one post with all parts`
    : ''
  const ways = Object.entries(HOW)
    .map(([k, how]) => [threadC.filter((c) => c.threads === k), how] as const)
    .filter(([cs]) => cs.length)
    .map(([cs, how]) => `${names(cs)} ${how}`)
  // A post that can no longer change says where its thread went only when it has one.
  const threadNote =
    story || !(readOnly ? sentThread : thread).length
      ? ''
      : canThread
        ? `The thread goes to ${[...ways, asOne].filter(Boolean).join('; ')}.`
        : thread.length && asOne
          ? `${asOne}.`
          : ''
  // One video, alone, where a channel has trial reels. Those are shared with nobody.
  const trialC = selC.filter((c) => c.trial)
  const canTry =
    !story && !collabs && media.length === 1 && media[0].kind === 'video' && trialC.length > 0
  const trying = canTry && trial
  const canInvite = !story && !trying && selC.some((c) => c.collaborators)
  const invited = canInvite ? usernames(collabs ?? '') : []
  const canFc = !story && selC.some((c) => c.firstComment)
  // What a post can have besides its text and files: a button each, and once on, a part of its own.
  const extras = [
    { id: 'fc', name: 'First comment', can: canFc, on: fcOn, set: setFcOn },
    {
      id: 'poll',
      name: 'Poll',
      can: !story && !partOut && (media.length ? pollFits : pollC).length > 0,
      on: !!poll,
      set: (on: boolean) => {
        setPoll(on ? { options: [], days: 1 } : null)
        // It still goes only where there are polls: with files on Instagram, without elsewhere.
        const fits = pollFits.length ? pollFits : pollC
        if (on) setSel(selC.filter((c) => fits.includes(c) || outOn.has(c.id)).map((c) => c.id))
      },
    },
    {
      id: 'story',
      name: 'Story',
      can: !poll && !partOut && selC.some((c) => c.stories),
      on: story,
      set: (on: boolean) => {
        setStory(on)
        // It goes only where there are stories.
        if (on) setSel(selC.filter((c) => c.stories).map((c) => c.id))
      },
    },
    {
      id: 'carousel',
      name: 'Carousel on LinkedIn',
      can: canSwipe,
      on: carousel,
      set: (on: boolean) => {
        setCarousel(on)
        if (on) setPv(selC.find((c) => c.carousel)!.id)
      },
    },
    {
      id: 'collabs',
      name: 'Collaborators',
      can: canInvite,
      on: collabs !== null,
      set: (on: boolean) => {
        setCollabs(on ? '' : null)
        if (on) setPv(selC.find((c) => c.collaborators)!.id)
      },
    },
    {
      id: 'trial',
      name: 'Trial reel',
      can: canTry,
      on: trial,
      set: (on: boolean) => {
        setTrial(on)
        if (on) setPv(trialC[0].id)
      },
    },
    {
      id: 'ai',
      name: 'Made with AI',
      can: media.length > 0 && aiC.length > 0,
      on: ai,
      set: setAi,
    },
  ]
  // The button and the part take each other's place: the keyboard goes along.
  const [turned, setTurned] = React.useState('')
  React.useEffect(() => {
    if (turned) focusIn(document.getElementById(turned))
  }, [turned])
  const turn = (x: (typeof extras)[number], on: boolean) => {
    x.set(on)
    setTurned(`${on ? 'x' : 'add'}-${x.id}`)
  }
  const extra = (id: string) => {
    const x = extras.find((x) => x.id === id)!
    return {
      id: `x-${id}`,
      name: x.name,
      // Out somewhere already: a story stays one, and a poll as it was asked.
      disabled: readOnly || (partOut && (id === 'story' || id === 'poll')),
      onOff: () => turn(x, false),
    }
  }
  // A post still to go out on X with a link: that costs over ten times more.
  const costly = dueC.find(
    (c) =>
      !story &&
      c.linkCost &&
      [ov[c.id] ?? text, ...sentThread, c.firstComment && fcOn ? fc : ''].some(linksOnX),
  )
  const curText = tab === 'all' ? text : (ov[tab] ?? text)
  const tabC = chans.find((c) => c.id === tab)
  // The main text goes only to channels without their own version, so only their limits count.
  const mainC = dueC.filter((c) => ov[c.id] === undefined)
  // Too long for a channel that takes threads: it can become one. Not offered when some channel
  // would get the rest as comments.
  const fits = (part: string) => mainC.every((c) => !c.threads || countFor(c.look, part) <= c.limit)
  const tooLong =
    !story && tab === 'all' && !fits(text) && mainC.every((c) => c.threads !== 'comments')
  // A channel without threads gets the thread joined to the post, so count it all.
  const usedOn = (c: (typeof chans)[number]) =>
    countFor(c.look, textFor(c.threads, curText, sentThread)[0])
  // Platforms count differently (links, emoji), so the counter shows the one with the least room.
  const limitC = story
    ? undefined
    : tab === 'all'
      ? mainC.toSorted((a, b) => a.limit - usedOn(a) - (b.limit - usedOn(b)))[0]
      : tabC
  const used = limitC ? usedOn(limitC) : 0
  const rem = limitC ? limitC.limit - used : null
  const frac = limitC ? Math.min(1, used / limitC.limit) : 0

  // Undefined while the Date or Time field is cleared. A time left as it was is sent as it was:
  // the night clocks go back, 1:30 happens twice, and the fields cannot say which.
  const at = fromZoned(date, time, tz)
  const when =
    post?.scheduledAt && z0 && date === z0.date && time === z0.time
      ? post.scheduledAt
      : isNaN(+at)
        ? undefined
        : at
  const untimed = !!post && !post.scheduledAt && date === first[0] && time === first[1]
  const input = (action: 'draft' | 'schedule' | 'now' | 'queue') => ({
    id: post?.id,
    channels: sel,
    text,
    action,
    overrides: Object.fromEntries(sel.map((id) => [id, story ? null : (ov[id] ?? null)])),
    thread: sentThread,
    firstComment: canFc && fcOn && fc.trim() ? fc : null,
    story,
    carousel,
    poll: asked,
    ai: aiPick,
    collaborators: invited,
    trial: trying,
    media: media.map((m) => ({ id: m.id, alt: m.alt })),
    // Null when cleared, so Schedule asks for a time rather than keeping the old one. A draft with
    // no time keeps none unless one is picked here.
    scheduledAt: action === 'draft' && untimed ? null : (when ?? null),
    updatedAt: opened?.updatedAt,
  })

  const slot = useQuery({
    ...orpc.posts.nextSlot.queryOptions({ input: { channels: sel, exceptPost: post?.id } }),
    enabled: sel.length > 0 && !readOnly && canWrite,
  })
  // Ask the server what is wrong once typing pauses, not on every key. The time cannot make a
  // problem, so changing it asks nothing.
  const now = { ...input('schedule'), scheduledAt: undefined }
  // Nothing written yet: a new post does not open on a list of what is missing, nor flash "Write
  // the post first" at the first key.
  const blank = (p: typeof now) =>
    !p.media.length && ![p.text, ...p.thread, ...Object.values(p.overrides)].some((t) => t?.trim())
  const [checked, setChecked] = React.useState(now)
  const nowKey = JSON.stringify(now)
  React.useEffect(() => {
    const t = setTimeout(() => setChecked(now), 400)
    return () => clearTimeout(t)
  }, [nowKey])
  const check = useQuery({
    ...orpc.posts.check.queryOptions({ input: checked }),
    enabled: sel.length > 0 && !readOnly && !blank(checked),
    placeholderData: (p) => p,
  })
  // With no channel picked the check is off, and its last answer is about channels no longer picked.
  const problems = blank(now) || !sel.length ? [] : (check.data?.problems ?? [])
  const lib = useQuery({ ...orpc.media.list.queryOptions(), enabled: libOpen })
  const libFiles = withWords(lib.data?.items ?? [], libWords).filter(
    (l) => !media.some((m) => m.id === l.id),
  )
  const editKey = JSON.stringify(input('draft'))
  const err = fail?.key === editKey ? fail.msg : ''
  React.useEffect(() => {
    // In the middle: on a phone the buttons stick to the bottom and would cover it.
    if (err) errBox.current?.scrollIntoView({ block: 'center', behavior: 'smooth' })
  }, [err])

  // Nothing goes out while the queue is paused, not even "Publish now".
  const paused = 'The queue is paused: this post goes out when you resume it'
  async function save(action: 'draft' | 'schedule' | 'now' | 'queue') {
    setBusy(true)
    setFail(null)
    setTried(true)
    try {
      const p = await api.posts.save({ ...input(action), key: saveKey })
      if (!init.copy) writeUnsent(opened, null)
      toast(
        action === 'draft'
          ? 'Draft saved'
          : action === 'now'
            ? p.queuePaused
              ? paused
              : 'Publishing now'
            : `Scheduled for ${whenInText(p.scheduledAt!, tz)}${p.queuePaused ? `. ${paused}` : ''}`,
      )
      onClose()
      void refresh()
    } catch (e) {
      setFail({ msg: errMsg(e), key: editKey })
      setBusy(false)
      // A channel (or the post) removed on another device: looked at again, a removed channel
      // drops out of what is picked, so the next try works. The note below would go with it.
      if ((e as { code?: string }).code === 'NOT_FOUND') {
        toastError(e)
        void refresh()
      }
    }
  }
  /** Deletes the post; one that is out is taken down there first. `byHand`: the person did it there. */
  async function del(byHand?: boolean) {
    setBusy(true)
    let deleted
    try {
      ;({ deleted } = await api.posts.remove({ id: post!.id, byHand }))
    } catch (e) {
      setBusy(false)
      toastError(e)
      void refresh()
      return
    }
    // Closed before the lists refresh: this composer's own look at the post would find it gone.
    writeUnsent(opened, null)
    toast(deleted ? 'Post deleted' : 'Taking the post down')
    onClose()
    void refresh()
  }
  // Changed since it failed: Retry sends the post as it is now, not the version that failed.
  const edited =
    !!opened &&
    JSON.stringify({ ...words, channels: sel.toSorted() }) !== JSON.stringify(asSaved(opened))
  async function retry() {
    if (edited) return save('now')
    // Once: a double-click would ask again for a post no longer failed.
    setBusy(true)
    if (await act(api.posts.retry({ id: post!.id }), state.queuePaused ? paused : 'Trying again'))
      onClose()
    else setBusy(false)
  }
  /** Files picked, pasted (a screenshot) or dropped on the editor. */
  async function onFiles(list: FileList | null | undefined) {
    if (!list?.length || readOnly) return
    // Saving waits for the upload: a post saved now would go out without the file.
    await upload([...list], add)
  }
  const picked = (e: React.ChangeEvent<HTMLInputElement>) =>
    void onFiles(e.target.files).then(() => (e.target.value = ''))
  const setCur = (v: string) => (tab === 'all' ? setText(v) : setOv({ ...ov, [tab]: v }))

  const title = !post
    ? 'New post'
    : post.status === 'deleting'
      ? 'Deleting post'
      : post.status === 'publishing'
        ? 'Publishing post'
        : out
          ? 'Published post'
          : post.status === 'draft'
            ? 'Edit draft'
            : post.status === 'failed'
              ? 'Failed post'
              : 'Edit post'
  // What the previewed channel is sent: the post, then its thread posts (or all in one).
  const pvParts = pvC ? textFor(pvC.threads, ov[pvC.id] ?? text, sentThread) : []
  const pvOut = post?.targets.find((t) => t.channelId === pvId && t.status === 'published')
  const failCh = post?.targets?.find((t) => t.status === 'failed')
  const chan = (id?: string) => state.channels.find((c) => c.id === id)
  const failC = chan(failCh?.channelId)
  // Where the post stands, with links to where it is out already.
  const note =
    !post || post.status === 'deleting'
      ? null
      : post.status === 'publishing'
        ? 'This post is going out now.'
        : post.status === 'published'
          ? `This post went out ${post.publishedAt ? whenInText(post.publishedAt, tz) : 'already'}.`
          : post.status === 'scheduled' && post.failReason
            ? post.failReason
            : partOut
              ? 'This post is out on some channels already.'
              : null

  return (
    // A new post starts in its text; closing gives focus back to what opened it.
    <Modal onClose={close} className="cm cm-dialog" initialFocus={post ? undefined : '#cm-text'}>
      <div className="cm-head">
        <DialogTitle id="cm-title">{title}</DialogTitle>
        <button type="button" className="ghost icon" aria-label="Close" onClick={close}>
          <Icon n="x" />
        </button>
      </div>
      <div className="cm-body">
        <div
          className="cm-edit"
          onFocus={(e) => {
            const box = e.target
            if (box instanceof HTMLTextAreaElement && box.classList.contains('ed-text'))
              typedIn.current = box
          }}
        >
          {post?.status === 'failed' && (
            <div className="fail-box" role="alert">
              <h3>
                <Icon n="warn" />
                This post failed to publish
              </h3>
              <p>
                <Linked text={post.failReason ?? failCh?.error ?? ''} />
              </p>
              <div className="fail-meta">
                <span>
                  {post.attempts} {post.attempts === 1 ? 'try' : 'tries'}
                </span>
                {post.lastTryAt && <span>Last try: {whenInText(post.lastTryAt, tz)}</span>}
              </div>
              <div className="fail-acts">
                {/* The channel needs a fix in Settings first: a new login, or its keys (Full only). */}
                {canFull && (failC?.status === 'expired' || failC?.status === 'need') && (
                  <button
                    type="button"
                    className="btn sm"
                    onClick={() => {
                      onClose()
                      go(`settings/channels?ch=${failC.id}`)
                    }}
                  >
                    {failC.status === 'expired' ? 'Reconnect' : 'Set up'} {failC.name}
                  </button>
                )}
                {canWrite && (
                  <button type="button" className="btn primary sm" disabled={held} onClick={retry}>
                    Retry now
                  </button>
                )}
              </div>
            </div>
          )}
          {post?.status === 'deleting' && (
            <TakedownBox
              post={post}
              name={(id) => chan(id)?.name ?? id}
              canWrite={canWrite}
              busy={held}
              onAct={del}
            />
          )}
          {note && (
            <div className="nochs">
              <Linked text={note} />{' '}
              {post!.targets.map((t) => t.status === 'published' && t.error && `${t.error} `)}
              {post!.targets
                .filter((t) => t.remoteUrl)
                .map((t) => (
                  <a
                    key={t.channelId}
                    className="link out-link"
                    href={t.remoteUrl!}
                    target="_blank"
                    rel="noreferrer"
                  >
                    Open on {chan(t.channelId)?.name ?? new URL(t.remoteUrl!).hostname}
                  </a>
                ))}
            </div>
          )}
          {rewording && (
            <Reword
              post={post!}
              busy={busy}
              setBusy={setBusy}
              onDone={onClose}
              onCancel={() => setRewording(false)}
            />
          )}
          <div className="cm-sec">
            <div className="cm-label">
              <span>Post to</span>
              <span className="muted small">
                {selC.length} of {chans.length} selected
              </span>
            </div>
            {chans.length ? (
              <PickChannels
                from={chans}
                sel={sel}
                disabled={readOnly}
                onChange={(ids) => {
                  // A tab left out stops taking typing, also when its channel is put back.
                  if (!ids.includes(tabPick)) setTab('all')
                  setSel(ids)
                }}
              />
            ) : (
              <div className="nochs">
                No channels are on yet.{' '}
                {canFull && (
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
                )}
              </div>
            )}
            {/* Said before the post is due, not when it fails. A failed post says it above. */}
            {!readOnly && post?.status !== 'failed' && broken.length > 0 && (
              <p className="chps-note small">
                {names(broken)} {broken.length > 1 ? 'are' : 'is'} not connected. Connect{' '}
                {broken.length > 1 ? 'them' : 'it'} before this post goes out.{' '}
                {canFull && (
                  <button
                    type="button"
                    className="link"
                    onClick={() => {
                      onClose()
                      go(`settings/channels?ch=${broken[0].id}`)
                    }}
                  >
                    {broken[0].status === 'expired' ? 'Reconnect' : 'Set up'} {broken[0].name}
                  </button>
                )}
              </p>
            )}
          </div>
          <div className="cm-sec">
            <div
              className="editor"
              onDragOver={(e) => {
                if (!readOnly && e.dataTransfer.types.includes('Files')) e.preventDefault()
              }}
              onDrop={(e) => {
                if (!e.dataTransfer.files.length) return
                e.preventDefault()
                void onFiles(e.dataTransfer.files)
              }}
            >
              {tabs && (
                <div className="ctabs">
                  <button
                    type="button"
                    className={tab === 'all' ? 'ctab ctab-on' : 'ctab'}
                    aria-pressed={tab === 'all'}
                    onClick={() => setTab('all')}
                  >
                    All channels
                  </button>
                  {selC.map((c) => (
                    <button
                      key={c.id}
                      type="button"
                      title={accountName(c)}
                      className={tab === c.id ? 'ctab ctab-on' : 'ctab'}
                      aria-pressed={tab === c.id}
                      onClick={() => {
                        setTab(c.id)
                        setPv(c.id)
                      }}
                    >
                      <Tile id={c.platform} short={c.short} size="xs" />
                      {accountName(c)}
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
                onPaste={(e) => {
                  // Words copied from a spreadsheet or Word bring a picture of them too: words win.
                  if (!e.clipboardData.files.length || e.clipboardData.getData('text/plain')) return
                  e.preventDefault()
                  void onFiles(e.clipboardData.files)
                }}
                placeholder={story ? 'A note to find it by' : 'What would you like to share?'}
              />
              {media.length > 0 && (
                <div className="media">
                  {shown.map((m, i) => (
                    <div key={m.id} className="mitem">
                      <div className="mthumb">
                        <Thumb m={m} size={16} />
                        <span className="mname">{m.name}</span>
                        {!readOnly && media.length > 1 && (
                          <button
                            type="button"
                            className="mx mx-back"
                            title="Move earlier"
                            aria-label={`Move ${m.name} earlier`}
                            // Not left out once it is first: focus would drop to the top of the page.
                            aria-disabled={i === 0}
                            onClick={() =>
                              i && setMedia(media.with(i, media[i - 1]).with(i - 1, m))
                            }
                          >
                            <Icon n="back" />
                          </button>
                        )}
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
                      {/* No platform takes one with a story. */}
                      {!story && (
                        <label className={m.alt?.trim() ? 'malt' : 'malt malt-miss'}>
                          <span className="sr">Alt text for {m.name}</span>
                          <input
                            id={`alt-${m.id}`}
                            className="input"
                            type="text"
                            value={m.alt ?? ''}
                            maxLength={MAX_ALT}
                            readOnly={readOnly}
                            onChange={(e) =>
                              setMedia(
                                media.map((x, j) => (j === i ? { ...x, alt: e.target.value } : x)),
                              )
                            }
                            placeholder="Alt text"
                          />
                        </label>
                      )}
                    </div>
                  ))}
                </div>
              )}
              {libOpen && (
                <div className="lib" role="group" aria-label="Media library">
                  <Find
                    value={libWords}
                    onChange={setLibWords}
                    what="files"
                    by="name or alt text"
                  />
                  {libFiles.slice(0, LIB).map((l) => (
                    <button
                      key={l.id}
                      type="button"
                      className="lib-item"
                      title={l.name}
                      onClick={() => add([l])}
                    >
                      <span className="lib-th">
                        <Thumb m={l} size={20} />
                      </span>
                      <span>{l.name}</span>
                    </button>
                  ))}
                  {lib.data && (!libFiles.length || libFiles.length > LIB) && (
                    <span className="muted small lib-note">
                      {!lib.data.items.length
                        ? 'The library is empty.'
                        : libFiles.length
                          ? `The newest ${LIB} of ${libFiles.length} files. Find older ones by name or alt text.`
                          : libWords.trim()
                            ? 'No other file has these words.'
                            : 'Every file is in this post.'}
                    </span>
                  )}
                </div>
              )}
              {savedOpen && !readOnly && (
                <SavedTexts
                  into={() =>
                    typedIn.current?.isConnected
                      ? typedIn.current
                      : document.querySelector<HTMLTextAreaElement>('#cm-text')
                  }
                  onDone={() => setSavedOpen(false)}
                />
              )}
              {!readOnly && (
                <div className="ed-bar">
                  <input
                    ref={fileImg}
                    type="file"
                    accept={PHOTO_TYPES}
                    multiple
                    hidden
                    onChange={picked}
                  />
                  <input ref={fileVid} type="file" accept={VIDEO_TYPES} hidden onChange={picked} />
                  {/* Not disabled while a file goes up: focus would drop to the top of the page. */}
                  <button
                    type="button"
                    className="ghost"
                    aria-disabled={uploading}
                    onClick={() => uploading || fileImg.current?.click()}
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
                    aria-disabled={uploading}
                    onClick={() => uploading || fileVid.current?.click()}
                  >
                    <Icon n="video" /> Video
                  </button>
                  <button
                    type="button"
                    className="ghost"
                    aria-expanded={savedOpen}
                    onClick={() => setSavedOpen(!savedOpen)}
                  >
                    <Icon n="bookmark" /> Saved texts
                  </button>
                  <span className="muted small ed-up">
                    <span role="status">
                      {uploading ? (
                        'Uploading…'
                      ) : added.length ? (
                        <span className="sr">Added {added.map((m) => m.name).join(', ')}</span>
                      ) : null}
                    </span>{' '}
                    {uploading && <span>{percent}%</span>}
                  </span>
                  {uploading && (
                    <button
                      type="button"
                      className="ghost"
                      onClick={() => {
                        cancel()
                        document.getElementById('cm-text')?.focus()
                      }}
                    >
                      Cancel
                    </button>
                  )}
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
                  {!story && (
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
                  )}
                </div>
              )}
            </div>
            <p className="muted small">
              {story
                ? 'A story shows only its photos and videos. This text stays in Wingpost, as a note.'
                : tab !== 'all'
                  ? `This version only goes to ${tabC?.name}.`
                  : mainC.length === dueC.length
                    ? dueC.length > 1
                      ? 'Goes to every channel.'
                      : ''
                    : mainC.length
                      ? `Goes to ${names(mainC)}. The others have their own version.`
                      : 'Every channel has its own version, so this text is not sent.'}
            </p>
            {!story && thread.length > 0 && (
              <div className="thread">
                {thread.map((t, i) => {
                  // Joined into one post elsewhere, so only thread channels count a part alone.
                  const dueThreadC = threadC.filter((c) => !outOn.has(c.id))
                  const r = dueThreadC.length
                    ? Math.min(...dueThreadC.map((c) => c.commentLimit - countFor(c.look, t)))
                    : null
                  // Numbered as sent: empty parts are left out.
                  const n = thread.slice(0, i).filter((x) => x.trim()).length + 2
                  return (
                    <div key={i} className="tpart">
                      <div className="tpart-h">
                        <span className="tnum">
                          {n}/{sentThread.length + (t.trim() ? 1 : 2)}
                        </span>
                        <span className="grow"></span>
                        {r !== null && (
                          <span className={ring(r)}>
                            <span>{r}</span>
                          </span>
                        )}
                        {!readOnly && (
                          <button
                            type="button"
                            className="ghost icon"
                            aria-label={`Remove post ${n}${t.trim() ? '' : ' (empty)'}`}
                            onClick={() => setThread(thread.filter((_, j) => j !== i))}
                          >
                            <Icon n="x" />
                          </button>
                        )}
                      </div>
                      <textarea
                        className="ed-text tp-text"
                        aria-label={`Thread post ${n}${t.trim() ? '' : ' (empty)'}`}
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
              {canThread && !readOnly && thread.length < MAX_THREAD && (
                <button type="button" className="btn sm" onClick={() => setThread([...thread, ''])}>
                  <Icon n="plus" /> Add to thread
                </button>
              )}
              {!readOnly && tooLong && (
                <button
                  type="button"
                  className="btn sm"
                  onClick={() => {
                    const [first, ...rest] = toThread(text, fits)
                    setText(first)
                    setThread([...rest, ...thread])
                    document.getElementById('cm-text')?.focus()
                  }}
                >
                  Split into a thread
                </button>
              )}
              {!readOnly &&
                extras.map(
                  (x) =>
                    x.can &&
                    !x.on && (
                      <button
                        key={x.id}
                        id={`add-${x.id}`}
                        type="button"
                        className="btn sm"
                        onClick={() => turn(x, true)}
                      >
                        <Icon n="plus" /> {x.name}
                      </button>
                    ),
                )}
              {threadNote && <span className="muted small">{threadNote}</span>}
            </div>
            {!readOnly && costly && (
              <p className="muted small link-cost">
                {costly.linkCost}{' '}
                {tabs && tab !== costly.id && linksOnX(ov[costly.id] ?? text) && (
                  <button
                    type="button"
                    className="link"
                    onClick={() => {
                      setTab(costly.id)
                      setPv(costly.id)
                      document.getElementById('cm-text')?.focus()
                    }}
                  >
                    Write {costly.name} without it
                  </button>
                )}
              </p>
            )}
          </div>
          {canFc && fcOn && (
            <Extra {...extra('fc')}>
              <label className="sr" htmlFor="cm-fc">
                First comment text
              </label>
              <div className="fc-box">
                <textarea
                  id="cm-fc"
                  className="ed-text"
                  value={fc}
                  readOnly={readOnly}
                  onChange={(e) => setFc(e.target.value)}
                  placeholder="A link, a source or a call to action"
                />
              </div>
              <p className="muted small">Goes under the post as soon as it is out.</p>
            </Extra>
          )}
          {poll && (
            <Extra {...extra('poll')}>
              <PollFields
                poll={poll}
                most={Math.min(10, ...pollC.map((c) => c.poll!.options))}
                timed={endC.length < pollC.length || !pollC.length}
                readOnly={readOnly || !!partOut}
                onChange={setPoll}
              />
              {!readOnly && (askC.length > 0 || endC.length > 0) && (
                <p className="muted small">
                  {askC.length > 0 &&
                    `The last line of the post is the question on ${names(askC)}. `}
                  {endC.length > 0 && `On ${names(endC)} the platform decides when it ends.`}
                </p>
              )}
            </Extra>
          )}
          {story && (
            <Extra {...extra('story')}>
              <p className="muted small">
                Shows for 24 hours on Instagram and Facebook. Several photos or videos go out one
                after another.
              </p>
            </Extra>
          )}
          {canSwipe && carousel && (
            <Extra {...extra('carousel')}>
              <p className="muted small">
                The photos become pages to swipe through, titled with the first line of the post.
                LinkedIn shows no alt text on them.
              </p>
            </Extra>
          )}
          {canInvite && collabs !== null && (
            <Extra {...extra('collabs')}>
              <input
                className="input"
                type="text"
                aria-label="Instagram usernames"
                placeholder="@username, @username"
                autoCapitalize="none"
                autoCorrect="off"
                spellCheck={false}
                value={collabs}
                readOnly={readOnly}
                onChange={(e) => setCollabs(e.target.value)}
              />
              <p className="muted small">
                Up to 3 public Instagram accounts. Once they accept, the post is on their profile
                too.
              </p>
            </Extra>
          )}
          {trying && (
            <Extra {...extra('trial')}>
              <p className="muted small">
                Instagram shows it only to people who do not follow you, and to your followers too
                if it does well. Your account needs about 200 followers.
              </p>
            </Extra>
          )}
          {media.length > 0 && ai && (readOnly || aiC.length > 0) && (
            <Extra {...extra('ai')}>
              <p className="muted small">
                {aiPick === null
                  ? 'The file says it was made with AI. '
                  : 'For a photo or video that looks real but was made with AI. '}
                {aiC.length > 0 && `Labelled on ${names(aiC)}`}
                {aiC.length > 0 && noAiC.length > 0
                  ? `; ${names(noAiC)} ${noAiC.length > 1 ? 'take' : 'takes'} no label.`
                  : aiC.length > 0 && '.'}
              </p>
            </Extra>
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
                {slot.isEnabled && (
                  <p className="muted small">
                    {/* Its line is there while it loads, so nothing moves. */}
                    {!slot.data
                      ? '\u00a0'
                      : slot.data.at
                        ? `Add to queue takes the next free posting time: ${whenInText(slot.data.at, tz)}.`
                        : slot.data.reason}
                  </p>
                )}
              </div>
            </div>
          )}
          {(err || (problems.length > 0 && !readOnly)) && (
            <div className="err" role="alert" ref={errBox}>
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
                  aria-pressed={pvId === c.id}
                  aria-label={`Preview on ${c.name}`}
                  onClick={() => setPv(c.id)}
                >
                  <Tile id={c.platform} short={c.short} size="xs" />
                </button>
              ))}
            </div>
          </div>
          {pvC ? (
            <Preview
              c={pvC}
              parts={pvParts}
              firstComment={pvC.firstComment && fcOn ? fc : null}
              story={story}
              carousel={carousel}
              collaborators={pvC.collaborators ? invited : []}
              poll={
                asked && pvC.poll
                  ? {
                      ...asked,
                      ...(pvC.poll.question && askFor(pvC.threads, ov[pvC.id] ?? text, sentThread)),
                      out: pvOut && {
                        id: post!.id,
                        channel: pvC.id,
                        since: new Date(pvOut.publishedAt ?? post!.publishedAt ?? 0),
                        votes: pvC.poll.votes,
                      },
                    }
                  : null
              }
              media={shown}
              onCover={
                readOnly
                  ? undefined
                  : (id, at) => {
                      setCovers((c) => ({ ...c, [id]: at }))
                      void refresh()
                    }
              }
              at={post?.publishedAt ?? when ?? new Date()}
            />
          ) : (
            <div className="pv-empty">Pick a channel to see a preview.</div>
          )}
        </div>
      </div>
      <div className="cm-foot">
        {post && (!readOnly || (canWrite && post.status === 'published')) && (
          <ConfirmButton
            className="ghost danger"
            // Where it is out, it is taken down first.
            again={partOut ? 'Click again to take it down everywhere' : undefined}
            onConfirm={() => void del()}
          >
            <Icon n="trash" /> Delete
          </ConfirmButton>
        )}
        {post && canWrite && !rewording && canReword(post, state.channels) && (
          <button type="button" className="ghost" onClick={() => setRewording(true)}>
            <Icon n="edit" /> Edit text
          </button>
        )}
        {post && canDraft && (
          <button
            type="button"
            className="ghost"
            // After a save or an upload: else the copy misses the file, or that save closes it.
            disabled={held}
            onClick={() =>
              compose({
                // The post as shown, with changes not saved yet.
                copy: {
                  text,
                  thread,
                  firstComment: fcOn ? fc : null,
                  overrides: ov,
                  story,
                  carousel,
                  poll: asked,
                  ai: aiPick,
                  collaborators: usernames(collabs ?? ''),
                  trial,
                  media,
                  channels: sel,
                },
              })
            }
          >
            <Icon n="copy" /> Duplicate
          </button>
        )}
        {post && <span className={`ps ps-${post.status}`}>{PST[post.status]}</span>}
        <span className="grow"></span>
        {readOnly ? (
          <>
            {/* Out, or being taken down: no post can change then, whatever the session. */}
            {!out && post?.status !== 'deleting' && (
              <span className="muted small">This session cannot change this post.</span>
            )}
            <button type="button" className="btn" onClick={onClose}>
              Close
            </button>
          </>
        ) : (
          <>
            {!partOut && (
              <button type="button" className="btn" disabled={held} onClick={() => save('draft')}>
                Save draft
              </button>
            )}
            {canWrite ? (
              <>
                <button type="button" className="btn" disabled={held} onClick={() => save('now')}>
                  Publish now
                </button>
                <button
                  type="button"
                  className="btn"
                  disabled={held || !slot.data?.at}
                  onClick={() => save('queue')}
                >
                  <Icon n="clock" /> Add to queue
                </button>
                <button
                  type="button"
                  className="btn primary"
                  disabled={held}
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
    </Modal>
  )
}

/** How taking a post down goes on each channel, said for people. */
const TAKEDOWN: Record<string, string> = {
  pending: 'Taking down…',
  done: 'Taken down',
  hand: 'Taken down by you',
  failed: 'Failed',
  manual: 'Take down by hand',
}

/** A post being deleted: where it is down, and where it still is, with what to do there. */
function TakedownBox({
  post,
  name,
  canWrite,
  busy,
  onAct,
}: {
  post: Post
  name: (channelId: string) => string
  canWrite: boolean
  busy: boolean
  onAct: (byHand?: boolean) => Promise<void>
}) {
  const ts = post.targets.filter((t) => t.takedown)
  const failed = ts.some((t) => t.takedown === 'failed')
  const stuck = failed || ts.some((t) => t.takedown === 'manual')
  const going = ts.some((t) => t.takedown === 'pending')
  return (
    <div className={stuck && !going ? 'fail-box' : 'nochs takedown'} role="status">
      <h3>
        {stuck && !going && <Icon n="warn" />}
        {going ? 'Taking this post down' : 'This post is still up on some channels'}
      </h3>
      <ul className="takedown-list">
        {ts.map((t) => (
          <li key={t.channelId}>
            <strong>{name(t.channelId)}</strong>: {TAKEDOWN[t.takedown!]}
            {t.error && (
              <Linked text={`. ${t.takedown === 'pending' ? 'Trying again: ' : ''}${t.error}`} />
            )}
            {(t.takedown === 'failed' || t.takedown === 'manual') && t.remoteUrl && (
              <>
                {' '}
                <a className="link out-link" href={t.remoteUrl} target="_blank" rel="noreferrer">
                  Open on {name(t.channelId)}
                </a>
              </>
            )}
          </li>
        ))}
      </ul>
      {canWrite && stuck && !going && (
        <div className="fail-acts">
          {failed && (
            <button
              type="button"
              className="btn primary sm"
              disabled={busy}
              onClick={() => void onAct()}
            >
              Try again
            </button>
          )}
          <button type="button" className="btn sm" disabled={busy} onClick={() => void onAct(true)}>
            I deleted it there
          </button>
        </div>
      )}
    </div>
  )
}
