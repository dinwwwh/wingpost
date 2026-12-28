import { useQuery } from '@tanstack/react-query'
import { DialogTitle } from '@ui-sdk/react/dialog'
import * as React from 'react'
import { flushSync } from 'react-dom'

import { fromChannel, namedIn, whenSent } from '../../app/from-channel'
import { labelsIn, sameLabel } from '../../app/labels'
import { cut, firstLink } from '../../app/platforms/count'
import { leaveOut, SEE_THROUGH } from '../../app/platforms/types'
import { quotedIn, quoteOn } from '../../app/quotes'
import { slotLabel } from '../../app/time'
import { PickChannels, useApp, useRoute } from '../ctx'
import {
  accountName,
  addDays,
  api,
  askFor,
  canChangePost,
  canPost,
  countFor,
  dayInText,
  errMsg,
  filesPerPart,
  forYou,
  fromZoned,
  isOut,
  linksOnX,
  MAX_THREAD,
  names,
  newKey,
  nextRepeat,
  onChannel,
  orpc,
  PDF_TYPE,
  PHOTO_TYPES,
  type Post,
  postText,
  refresh,
  type Repeat,
  REPEATS,
  repeatText,
  textFor,
  thumbOf,
  tidyThread,
  timeHere,
  toThread,
  tzLabel,
  url,
  VIDEO_TYPES,
  warningLength,
  whenInText,
  zoned,
} from '../lib'
import { isPdf } from '../pdf'
import {
  act,
  ConfirmButton,
  Icon,
  Modal,
  notConnected,
  StateMark,
  Tile,
  toast,
  toastError,
  toastUndo,
  useOneAtATime,
  useUndo,
  wait,
  Waiting,
} from '../ui'
import {
  asSaved,
  files,
  keepAsNew,
  type M,
  type Options,
  readUnsent,
  tidy,
  type Unsent,
  usernames,
  writeUnsent,
} from '../unsent'
import { onWhite } from './Crop'
import { SentLabels } from './Labels'
import { droppedIn, useUploads } from './Media'
import { type Naming, naming, People } from './People'
import { Library, PostFiles } from './PostFiles'
import { optionsOf, PostOptions } from './PostOptions'
import { PostState } from './PostState'
import { NoPage, Preview } from './Preview'
import { canReword, Reword } from './Reword'
import { SavedTexts } from './SavedTexts'
import { SharePreview } from './Shared'
import { TextPicture } from './TextPicture'

const ring = (r: number | null) =>
  r === null || r > 20 ? 'ring' : r < 0 ? 'ring ring-over' : 'ring ring-warn'
const circ = 2 * Math.PI * 8
const KEYS = /Mac/.test(navigator.userAgent) ? '⌘ Enter' : 'Ctrl+Enter'
export type ComposeInit = {
  id?: string
  date?: string
  time?: string
  channels?: string[]
  /** A label it starts with. */
  label?: string
  /** Opens on what this channel got: its version and its preview. */
  show?: string
  media?: M[]
  /** Words brought from another page (see `newPostUrl`). */
  text?: string
  /** A post to start from, as a new post ("Duplicate"). */
  copy?: Unsent
  /** The id of a post to link to, with words of its own above the link ("Quote"). */
  quote?: string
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
  if (init.id && !opened) return failed ? null : <Waiting />
  const post = existing.data ?? null
  // Gone out meanwhile: it opens again as it went out, not with words that were never sent.
  const fixed = !!post && !canChangePost(scope, post.status)
  return <Editor key={`${init.id ?? 'new'}:${fixed}`} init={init} post={post} onClose={onClose} />
}

/** Puts the keyboard in a part just added: its first field, else its switch. */
const focusIn = (el: HTMLElement | null) =>
  (
    el?.querySelector<HTMLElement>('textarea, input[type=text], select') ??
    el?.querySelector<HTMLElement>('[role=switch]') ??
    el
  )?.focus()

/** The options a new composer offers at once; the others are behind More options. */
const COMMON = ['fc', 'poll', 'story', 'storyText']
const MORE = 'composer:more'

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
  const fresh = !!(init.copy || init.quote)
  const z0 = post?.scheduledAt ? zoned(post.scheduledAt, tz) : null
  // A duplicate or a quote keeps no unsent words: it shares the new post's place for them, and those words
  // cannot be made again, while a copy can.
  // A post that can no longer be changed (it went out meanwhile) shows as it is.
  const [restored] = React.useState(() =>
    fresh || (post && !canChangePost(scope, post.status)) ? null : readUnsent(post),
  )
  const [chosen, setSel] = React.useState<string[]>(
    () =>
      restored?.channels?.filter(
        (id) => usable.some((c) => c.id === id) || post?.channels.includes(id),
      ) ??
      post?.channels ??
      // A copy goes only where a post can go now: not to a channel removed or turned off since.
      init.copy?.channels?.filter((id) => usable.some((c) => c.id === id)) ??
      init.channels?.filter((id) => usable.some((c) => c.id === id)) ??
      usable.map((c) => c.id),
  )
  // A channel removed or turned off meanwhile (in another tab, by an agent) drops out, so saving
  // still works.
  const sel = chosen.filter((id) => chans.some((c) => c.id === id))
  // The post as opened: a save says which version it changes, and unsent words belong to it.
  const [opened, setOpened] = React.useState(post)
  // Sent with each save: a save sent again after a lost answer changes the post it made.
  const [saveKey] = React.useState(() => restored?.key ?? newKey())
  // Kept with the words only once a save was sent: a tab duplicated before then (which copies
  // them) writes a post of its own, not over this one.
  const [tried, setTried] = React.useState(!!restored?.key)
  const start = restored ?? init.copy ?? (post ? asSaved(post) : null)
  // Words brought from another page go after the ones kept here.
  const [text, setText] = React.useState<string>(() =>
    init.quote
      ? `\n\n${url(`?post=${init.quote}`)}`
      : [start?.text, init.text].filter(Boolean).join('\n\n'),
  )
  const [ov, setOv] = React.useState<Record<string, string>>(() => start?.ov ?? {})
  const [thread, setThread] = React.useState<string[]>(start?.thread ?? [])
  const [o, setO] = React.useState<Options>(() => tidy(start ?? { labels: init.label }))
  const set = (change: Partial<Options>) => setO((o) => ({ ...o, ...change }))
  const sent = tidy(o)
  // A story shows its photo or video only: the text stays here as a note, the rest is left out.
  const { story, repeat, repeatUntil } = o
  const others = o.repeatTexts ?? []
  const varied = others.some((t) => t.trim() && t.trim() !== text.trim())
  React.useEffect(() => {
    if (restored) toast(post ? 'Restored your unsaved changes' : 'Restored your unsent post')
    if (init.quote) document.querySelector<HTMLTextAreaElement>('#cm-text')?.setSelectionRange(0, 0)
    else if (init.copy) toast('A copy of the post, as a new post')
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
  /** Changes the files of one post of the thread (0: the first); all stay in the order of the posts. */
  const setFilesOn = (part: number, change: (files: M[]) => M[]) =>
    setMedia((all) => {
      const mine = (m: M) => (m.part ?? 0) === part
      return [
        ...all.filter((m) => !mine(m)),
        ...change(all.filter(mine)).map((m) => ({ ...m, part })),
      ].toSorted((a, b) => (a.part ?? 0) - (b.part ?? 0))
    })
  // As asSaved() has them. An option switched off is not kept, so it never comes back on.
  const words = { text, thread, ov, media: files(media), ...sent }
  React.useEffect(() => {
    if (fresh) return
    const key = tried ? saveKey : undefined
    writeUnsent(
      opened,
      opened
        ? { ...words, channels: chosen.toSorted() }
        : { ...words, channels: chosen, date, time, key },
    )
  }, [opened, JSON.stringify(words), chosen, date, time, tried])
  const [tabPick, setTab] = React.useState<string>(
    init.show && ov[init.show] !== undefined ? init.show : 'all',
  )
  // A video's cover and subtitles are the file's, saved at once: not a change to the post.
  const [videos, setVideos] = React.useState<
    Record<string, Pick<M, 'cover' | 'coverPhoto' | 'subtitlesIn'>>
  >({})
  const shown = media.map((m) => ({ ...m, ...videos[m.id] }))
  const [pv, setPv] = React.useState<string | null>(init.show ?? null)
  /** The post of the thread the library is open for. */
  const [libFor, setLibFor] = React.useState<number | null>(null)
  const [savedOpen, setSavedOpen] = React.useState(false)
  // The box last typed in (the post, a thread part, the first comment): a saved text goes there.
  const typedIn = React.useRef<HTMLTextAreaElement>(null)
  /** The @name being typed, and the post of the thread it is in. */
  const [name, setName] = React.useState<(Naming & { part: number }) | null>(null)
  const typed = (box: HTMLTextAreaElement, part: number) => {
    const at = naming(box)
    setName(at && { ...at, part })
  }
  // Said once files are in: the newest, whose alt text is next.
  const [added, setAdded] = React.useState<M[]>([])
  // The file just added, whose alt text field takes the focus once (not on later changes).
  const altNext = React.useRef<string | null>(null)
  const add = (ms: M[], part = 0) => {
    // Added on the tab of one channel: for that one alone.
    const skip = part ? undefined : only?.others
    setFilesOn(part, (files) => [...files, ...ms.map((m) => ({ ...m, skip }))])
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
  /** New text for a published post, by channel id, while it is being changed. */
  const [newWords, setNewWords] = React.useState<Record<string, string> | null>(null)
  const [busy, setBusy] = React.useState(false)
  const undo = useUndo()
  const { percent, upload, cancel, fetching, fromLink } = useUploads()
  const uploading = percent !== null || fetching
  const held = busy || uploading
  const out = post?.status === 'published' || post?.status === 'publishing'
  // Out on some channel already: it can be changed and scheduled, but not be a draft again.
  const outAt = post?.targets.filter((t) => t.status === 'published' || t.remoteId) ?? []
  const partOut = outAt.length > 0
  // While a save or an upload is under way the composer stays open, so its answer lands here. (A
  // file on its way from a link ends up in the library.)
  const close = () => {
    if (!busy && percent === null) onClose()
  }
  const fileImg = React.useRef<HTMLInputElement>(null)
  const fileVid = React.useRef<HTMLInputElement>(null)
  const filePart = React.useRef<HTMLInputElement>(null)
  /** The post of the thread that files are being picked for. */
  const pickFor = React.useRef(0)
  const readOnly = post ? !canChangePost(scope, post.status) : !canDraft

  const selC = chans
    .filter((c) => sel.includes(c.id))
    // The words of a content warning count toward the limit.
    .map((c) => {
      const words = c.warning && o.warning ? warningLength(c.look, o.warning) : 0
      return { ...c, limit: c.limit - words, commentLimit: c.commentLimit - words }
    })
  // Channel tabs show while several are picked, or one has its own version: typing goes where it
  // is seen, and a version is never out of reach.
  const ownFiles = (id: string) => media.some((m) => !m.part && m.skip?.includes(id))
  /** It gets only the first post of the thread. */
  const alone = (c: { id: string }) => o.noThread.includes(c.id)
  const hasOwn = (c: { id: string }) =>
    ov[c.id] !== undefined || ownFiles(c.id) || (alone(c) && thread.length > 0)
  const tabs = !story && (selC.length > 1 || selC.some(hasOwn))
  const tab = tabs && sel.includes(tabPick) ? tabPick : 'all'
  const tabC = selC.find((c) => c.id === tab)
  const only = tabC && {
    id: tabC.id,
    name: tabC.name,
    others: state.channels.flatMap((c) => (c.id === tabC.id ? [] : [c.id])),
  }
  // Tabs gone: typing went to the main text, and stays there when they come back.
  if (!tabs && tabPick !== 'all') setTab('all')
  const pvId = pv && sel.includes(pv) ? pv : (selC[0]?.id ?? null)
  const pvC = chans.find((c) => c.id === pvId)
  const threadC = selC.filter((c) => c.threads && !alone(c))
  // Channels the post is out on already keep what they got, so new words do not count there.
  const outOn = new Set(
    post?.targets.filter((t) => t.status === 'published').map((t) => t.channelId),
  )
  const dueC = selC.filter((c) => !outOn.has(c.id))
  const plainC = selC.filter((c) => !c.threads && !alone(c))
  const firstC = selC.filter(alone)
  const canThread = !story && selC.some((c) => c.threads)
  // Empty thread posts are never sent; channels without threads get the parts joined. A story has
  // none, nor their files.
  const { thread: sentThread, files: sentFiles } = story
    ? { thread: [], files: shown.filter((m) => !m.part) }
    : tidyThread(thread, shown)
  /** What of them a channel gets. */
  const gets = (c: { id: string }) =>
    onChannel(c.id, { thread: sentThread, noThread: o.noThread }, sentFiles)
  /** A thread post that is sent: `part` 1 is the one after the first post. */
  const holds = (part: number) => !!thread[part - 1].trim() || shown.some((m) => m.part === part)
  // Channels this post would fail on, unless they are fixed before its time. With none that can
  // post, none can be picked: what to connect is said all the same.
  const broken = usable.length ? dueC.filter(notConnected) : chans
  // Where the thread goes, and how: "X and Bluesky as replies; Facebook as comments; Telegram gets one post".
  const HOW = { replies: 'as replies', comments: 'as comments', messages: 'as separate messages' }
  const asOne = plainC.length
    ? `${names(plainC)} get${plainC.length === 1 ? 's' : ''} one post with all parts`
    : ''
  const ways = Object.entries(HOW)
    .map(([k, how]) => [threadC.filter((c) => c.threads === k), how] as const)
    .filter(([cs]) => cs.length)
    .map(([cs, how]) => `${names(cs)} ${how}`)
  const [ownC, firstOnly] = [true, false].map((x) =>
    firstC.filter((c) => (ov[c.id] !== undefined) === x),
  )
  const s = (cs: unknown[]) => (cs.length === 1 ? 's' : '')
  const onlyFirst = firstOnly.length
    ? `${names(firstOnly)} get${s(firstOnly)} only the first post`
    : ''
  const onlyOwn = ownC.length ? `${names(ownC)} get${s(ownC)} one post with text of its own` : ''
  const together = selC.filter((c) => !filesPerPart(c.threads) && !alone(c))
  const goes = [ways.length && `The thread goes to ${ways.join('; ')}`, asOne, onlyFirst, onlyOwn]
  // A post that can no longer change says where its thread went only when it has one.
  const threadNote =
    story || !selC.length || !(readOnly ? sentThread : thread).length
      ? ''
      : `${goes.filter(Boolean).join('; ')}.${
          ways.length && together.length && media.some((m) => m.part)
            ? ` On ${names(together)}, all photos and videos go with the first post.`
            : ''
        }`
  const seen = outAt.some((t) => chans.some((c) => c.id === t.channelId && c.visibility))
  const options = optionsOf(o, selC, sentFiles, partOut, seen)
  const can = (id: keyof Options) => options.some((x) => x.id === id && x.can)
  const fc = can('fc') ? sent.fc : null
  // The text of a story is for others to read, not a note.
  const told = o.storyText && can('storyText')
  const invited = can('collabs') ? usernames(o.collabs ?? '') : []
  const tagged = can('tags') ? usernames(o.tags ?? '') : []
  const named = can('paid') && o.paid && selC.some((c) => c.brands) ? usernames(o.brands ?? '') : []
  const music = can('music') ? sent.music : null
  // The button and the part take each other's place: the keyboard goes along.
  const [turned, setTurned] = React.useState('')
  React.useEffect(() => {
    if (turned) focusIn(document.getElementById(turned))
  }, [turned])
  // Three that suit most posts, then those for one platform or another. Asked for once, all of
  // them show from then on.
  const [more, setMore] = React.useState(() => {
    try {
      return !!localStorage.getItem(MORE)
    } catch {
      return false
    }
  })
  const offered = options.filter((x) => x.can && !x.on)
  const rare = offered.filter((x) => !COMMON.includes(x.id))
  const hidden = more ? [] : rare
  function showMore() {
    setMore(true)
    setTurned(`add-${rare[0].id}`)
    try {
      localStorage.setItem(MORE, '1')
    } catch {}
  }
  // What was typed in an option comes back when it is switched off and on again.
  const was = React.useRef<Partial<Options>>({})
  const turn = (x: (typeof options)[number], on: boolean) => {
    if (on) {
      set({ [x.id]: was.current[x.id] ?? x.fresh })
      if (x.only) setSel(x.only.map((c) => c.id))
      if (x.see && !x.see.some((c) => c.id === pvId)) setPv(x.see[0].id)
    } else {
      was.current = { ...was.current, [x.id]: o[x.id] }
      set({ [x.id]: typeof x.fresh === 'boolean' ? false : null })
      // Its button is there to turn it on again.
      setMore(true)
    }
    setTurned(`${on ? 'x' : 'add'}-${x.id}`)
  }
  // A post still to go out on X with a link: that costs over ten times more.
  const costly = dueC.find(
    (c) =>
      !story &&
      c.linkCost &&
      [ov[c.id] ?? text, ...gets(c).thread, (c.firstComment && o.fc) || ''].some(linksOnX),
  )
  const curText = tab === 'all' ? text : (ov[tab] ?? text)
  // The main text goes only to channels without their own version, so only their limits count.
  const mainC = dueC.filter((c) => ov[c.id] === undefined)
  /** A link to your website is longer once it says which channel it is on. */
  const linked = (look: string, words: string) => fromChannel(words, look, state.general)
  const counted = (look: string, words: string) => countFor(look, linked(look, words))
  // Too long for a channel that takes threads: it can become one. A channel that would get the rest
  // as comments keeps it whole; not offered when it is too long for that one, or has a thread already.
  const whole = mainC.filter((c) => c.threads === 'comments' && counted(c.look, text) <= c.limit)
  const fits = (part: string) =>
    mainC.every((c) => !c.threads || whole.includes(c) || counted(c.look, part) <= c.limit)
  const tooLong =
    !story &&
    tab === 'all' &&
    !fits(text) &&
    mainC.every((c) => c.threads !== 'comments' || (whole.includes(c) && !thread.length))
  // A channel without threads gets the thread joined to the post, so count it all.
  const usedOn = (c: (typeof chans)[number]) =>
    counted(c.look, textFor(c.threads, curText, gets(c).thread)[0])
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
  const here = when && timeHere(when, tz)
  // One tried again keeps to its usual time, unless it is given another.
  const usual = (when === post?.scheduledAt && post?.repeatFrom) || when
  const again = repeat && usual ? nextRepeat(usual, repeat, tz, usual, repeatUntil) : null
  const echo = selC.filter(
    (c) => (c.look === 'x' || c.look === 'facebook') && !(varied && ov[c.id] === undefined),
  )
  const untimed = !!post && !post.scheduledAt && date === first[0] && time === first[1]
  const input = (action: 'draft' | 'schedule' | 'now' | 'queue') => ({
    id: post?.id,
    channels: sel,
    text,
    action,
    overrides: Object.fromEntries(sel.map((id) => [id, story ? null : (ov[id] ?? null)])),
    thread: sentThread,
    noThread: o.noThread,
    firstComment: fc,
    story,
    storyText: o.storyText && can('storyText'),
    storyToo: o.storyToo && can('storyToo'),
    carousel: o.carousel,
    poll: sent.poll,
    ai: o.ai,
    paid: o.paid && can('paid'),
    brands: named,
    collaborators: invited,
    tags: tagged,
    trial: o.trial && can('trial'),
    reelsOnly: o.reelsOnly && can('reelsOnly'),
    visibility: can('visibility') ? o.visibility : null,
    playlist: can('playlist') ? o.playlist || null : null,
    music,
    replyFrom: o.replyFrom,
    warning: can('warning') ? o.warning : null,
    sensitive: can('sensitive') ? o.sensitive : null,
    silent: o.silent && can('silent'),
    topic: can('topic') ? o.topic : null,
    background: can('background') ? o.background : null,
    labels: labelsIn(o.labels ?? ''),
    note: story ? null : o.note,
    repost: can('repost') ? o.repost : null,
    repeat,
    repeatUntil: repeat && repeatUntil,
    repeatTexts: repeat && !story ? sent.repeatTexts : null,
    media: sentFiles.map(({ id, alt, part, skip }) => ({ id, alt, part, skip })),
    // Null when cleared, so Schedule asks for a time rather than keeping the old one. A draft with
    // no time keeps none unless one is picked here.
    scheduledAt: action === 'draft' && untimed ? null : (when ?? null),
    updatedAt: opened?.updatedAt,
  })

  // Only the labels some posting time is kept for: another one changes nothing.
  const timed = labelsIn(o.labels ?? '').filter((l) =>
    selC.some((c) => c.postingTimes.some((s) => sameLabel(slotLabel(s), l))),
  )
  const slot = useQuery({
    ...orpc.posts.nextSlot.queryOptions({
      input: { channels: sel, labels: timed, exceptPost: post?.id },
    }),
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
  const stopped = problems.length ? dueC.filter((c) => check.data?.leaveOut.includes(c.id)) : []
  const byHand = dueC.filter((c) => c.byHand)
  // More photos than a channel takes, or a photo beside a video where it takes no mix: one press
  // keeps the rest off it.
  const roomy =
    story || o.carousel
      ? shown
      : leaveOut(
          shown,
          dueC.map((c) => ({ id: c.id, media: c.media, perPart: filesPerPart(c.threads) })),
        )
  const crowded = dueC.filter((c) =>
    roomy.some((m, i) => m.skip?.includes(c.id) && !shown[i].skip?.includes(c.id)),
  )
  // Channels that take no post without a photo, and get none.
  const bare = blank(now)
    ? []
    : dueC.filter(
        (c) =>
          (story || c.media.needed) &&
          c.media.maxImages > 0 &&
          !shown.some((m) => !m.part && !m.skip?.includes(c.id)),
      )
  const [drawing, setDrawing] = React.useState(false)
  const clear = media.filter((m) => problems.some((p) => p.startsWith(`${m.name} ${SEE_THROUGH}`)))
  const [whitening, whiten] = useOneAtATime()
  const twin = blank(now) || !sel.length ? null : check.data?.twin
  const postTo = (ids: string[]) => {
    // A tab left out stops taking typing, also when its channel is put back.
    if (!ids.includes(tabPick)) setTab('all')
    setSel(ids)
  }
  const editKey = JSON.stringify(input('draft'))
  const err = fail?.key === editKey ? fail.msg : ''
  React.useEffect(() => {
    // In the middle: on a phone the buttons stick to the bottom and would cover it.
    if (err) errBox.current?.scrollIntoView({ block: 'center', behavior: 'smooth' })
  }, [err])

  // Nothing goes out while the queue is paused, not even "Publish now".
  const paused = 'The queue is paused: this post goes out when you resume it'
  async function save(action: 'draft' | 'schedule' | 'now' | 'queue', first?: boolean) {
    setBusy(true)
    setFail(null)
    setTried(true)
    try {
      const p = await wait(api.posts.save({ ...input(action), first, key: saveKey }))
      if (!fresh) writeUnsent(opened, null)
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
  // Ctrl+Enter (⌘ on a Mac) is the last button. A dialog opened from here (Library, a crop) has its
  // own keys.
  const onKey = React.useEffectEvent((e: KeyboardEvent) => {
    if (e.key !== 'Enter' || !(e.ctrlKey || e.metaKey) || readOnly) return
    if (!(e.target as Element).closest('.cm-edit')) return
    e.preventDefault()
    if (!held && !e.repeat && (canWrite || !partOut)) void save(canWrite ? 'schedule' : 'draft')
  })
  React.useEffect(() => {
    addEventListener('keydown', onKey)
    return () => removeEventListener('keydown', onKey)
  }, [])
  /** Deletes the post; one that is out is taken down there first. `byHand`: the person did it there. */
  async function del(byHand?: boolean) {
    setBusy(true)
    let deleted
    try {
      ;({ deleted } = await wait(api.posts.remove({ id: post!.id, byHand })))
    } catch (e) {
      setBusy(false)
      toastError(e)
      void refresh()
      return
    }
    // Closed before the lists refresh: this composer's own look at the post would find it gone.
    writeUnsent(opened, null)
    // One that never went out can be put back, as it was on the screen.
    if (deleted && (post!.status === 'draft' || post!.status === 'scheduled')) {
      const put = (action: 'draft' | 'schedule') =>
        api.posts.save({ ...input(action), id: undefined })
      const back = () =>
        post!.status === 'draft'
          ? put('draft')
          : // Changed here to what cannot go out: the words are kept all the same.
            put('schedule').catch((e) => {
              if (e.code !== 'BAD_REQUEST') throw e
              return put('draft')
            })
      toastUndo(
        'Post deleted',
        () =>
          void act(back(), (p) => `The post is back${p.status === 'draft' ? ' as a draft' : ''}`),
      )
    } else toast(deleted ? 'Post deleted' : 'Taking the post down')
    onClose()
    void refresh()
  }
  // Changed since it failed: Retry sends the post as it is now, not the version that failed.
  const edited =
    !!opened &&
    JSON.stringify({ ...words, channels: sel.toSorted() }) !== JSON.stringify(asSaved(opened))
  /** Does one thing to the post as it is, and closes. */
  async function run(does: Promise<unknown>, said: string) {
    // Once: a double-click would ask again for a post no longer failed.
    setBusy(true)
    if (await act(does, said)) onClose()
    else setBusy(false)
  }
  const many = post?.filesWere === 'photos'
  const [bringing, bring] = useOneAtATime()
  /** Its files, back from the channel: Duplicate then takes them along. */
  const bringFiles = async () => {
    try {
      const r = await api.posts.bringFiles({ id: post!.id })
      setOpened(r.post)
      setMedia(r.post.media)
      toast(r.missing ? 'Not all of them could be copied' : 'Copied')
      void refresh()
    } catch (e) {
      toastError(e)
    }
  }
  const retry = () =>
    edited
      ? save('now')
      : run(api.posts.retry({ id: post!.id }), state.queuePaused ? paused : 'Trying again')
  /** Files picked, pasted (a screenshot) or dropped on the editor. */
  async function onFiles(list: ArrayLike<File> | null | undefined, part = 0) {
    if (!list?.length || readOnly) return
    // Saving waits for the upload: a post saved now would go out without the file.
    const files = Array.from(list)
    await upload(files, (ms) => {
      add(ms, part)
      // Its pages are made to swipe through.
      if (ms.length > 1 && files.some(isPdf) && selC.some((c) => c.carousel))
        set({ carousel: true })
    })
  }
  const picked = (e: React.ChangeEvent<HTMLInputElement>) =>
    void onFiles(e.target.files, pickFor.current).then(() => (e.target.value = ''))
  const pick = (from: typeof fileImg, part = 0) => {
    if (uploading) return
    pickFor.current = part
    from.current?.click()
  }
  /**
   * Files or a picture from another page dropped on a post of the thread, or pasted in its words, go
   * with it. Dropped anywhere else here, they go with the first.
   */
  const dragged = (e: React.DragEvent) => {
    // The text box takes a link by itself, as text; not once this says it takes it.
    const takes = e.target instanceof HTMLTextAreaElement ? ['Files'] : ['Files', 'text/uri-list']
    if (!readOnly && takes.some((t) => e.dataTransfer.types.includes(t))) e.preventDefault()
  }
  const dropped = (e: React.DragEvent, part: number) => {
    const { files, link } = droppedIn(e.dataTransfer)
    const taken = e.isDefaultPrevented()
    if (readOnly || taken || !(link || files.length)) return
    e.preventDefault()
    if (files.length) void onFiles(files, part)
    else void fromLink(link!, (m) => add([m], part))
  }
  const pasted = (e: React.ClipboardEvent, part: number) => {
    // Words copied from a spreadsheet or Word bring a picture of them too: words win.
    if (!e.clipboardData.files.length || e.clipboardData.getData('text/plain')) return
    e.preventDefault()
    void onFiles(e.clipboardData.files, part)
  }
  const people = (part: number, channels: React.ComponentProps<typeof People>['channels']) =>
    name?.part === part &&
    // Still there: another tab, or a post moved, shows other words in the box.
    (part ? thread[part - 1] : curText).slice(name.start, name.end) === `@${name.words}` &&
    !story && <People key={tab} at={name} channels={channels} onDone={() => setName(null)} />
  const library = libFor !== null && (
    <Library
      but={media}
      onPick={(m) => add([m], libFor)}
      onLink={(link) => fromLink(link, (m) => add([m], libFor))}
      busy={fetching}
    />
  )
  const setCur = (v: string) => (tab === 'all' ? setText(v) : setOv({ ...ov, [tab]: v }))

  const title = !post
    ? 'New post'
    : post.status === 'deleting'
      ? 'Deleting post'
      : post.status === 'publishing'
        ? 'Publishing post'
        : out
          ? forYou(post).length === post.targets.length
            ? 'Post it yourself'
            : 'Published post'
          : post.status === 'draft'
            ? 'Edit draft'
            : post.status === 'failed'
              ? 'Failed post'
              : 'Edit post'
  // What the previewed channel is sent: the post, then its thread posts (or all in one).
  const pvGets = gets(pvC ?? { id: '' })
  // A post of yours that this one links to: each channel gets its link there.
  const quotes = story ? undefined : [text, ...Object.values(ov)].flatMap(quotedIn)[0]
  const quoted = useQuery({
    ...orpc.posts.get.queryOptions({ input: { id: quotes ?? '' } }),
    enabled: !!quotes && !out,
    retry: false,
  }).data
  // A video on YouTube quotes nothing: a quote of one is for the other channels.
  const quoters = usable.filter((c) => c.look !== 'youtube').map((c) => c.id)
  const on = (id: string) => !!post?.channels.includes(id)
  const looks = (id: string) => state.channels.find((c) => c.id === id)?.look
  const quoting = (c: { id: string }, words: string) =>
    quoted && quoteOn(c.id, words, quoted, looks)
  const unlinked = selC.filter((c) => quoting(c, '')?.link === null)
  const toVideo = selC.filter((c) => quoting(c, '')?.video)
  const pvWords = pvC ? (newWords?.[pvC.id] ?? ov[pvC.id] ?? text) : ''
  const pvQuote = pvC && quoting(pvC, pvWords)
  const pvOut = post?.targets.find((t) => t.channelId === pvId && t.status === 'published')
  const shownAs = (look: string, words: string) => {
    if (!pvOut) return linked(look, words)
    const own = whenSent(pvOut)
    // New words may name someone else.
    if (newWords) own.people = namedIn([words], state.general.people, own.people)
    return fromChannel(words, look, own)
  }
  const pvParts = pvC
    ? textFor(pvC.threads, pvQuote?.words ?? pvWords, pvGets.thread).map((words) =>
        shownAs(pvC.look, words),
      )
    : []
  return (
    // A new post starts in its text; closing gives focus back to what opened it.
    <Modal onClose={close} className="cm cm-dialog" initialFocus={post ? undefined : '#cm-text'}>
      <div className="cm-head">
        <DialogTitle id="cm-title">{title}</DialogTitle>
        <button type="button" className="ghost icon" aria-label="Close" onClick={close}>
          <Icon n="x" />
        </button>
      </div>
      <div className="cm-body" onDragOver={dragged} onDrop={(e) => dropped(e, 0)}>
        <div
          className="cm-edit"
          onFocus={(e) => {
            const box = e.target
            if (box instanceof HTMLTextAreaElement && box.classList.contains('ed-text'))
              typedIn.current = box
          }}
        >
          {post && (
            <PostState
              post={post}
              tz={tz}
              busy={held}
              run={run}
              retry={retry}
              del={del}
              onClose={onClose}
            />
          )}
          {newWords && (
            <Reword
              post={post!}
              words={newWords}
              setWords={setNewWords}
              busy={busy}
              setBusy={setBusy}
              onDone={onClose}
              onCancel={() => setNewWords(null)}
            />
          )}
          {/* Out, or being taken down: where is said above. */}
          {post?.status !== 'published' && post?.status !== 'deleting' && (
            <div className="cm-sec">
              <div className="cm-label">
                <span>Post to</span>
                {chans.length > 1 && (
                  <span className="muted small">
                    {selC.length} of {chans.length} selected
                  </span>
                )}
              </div>
              {chans.length ? (
                <PickChannels from={chans} sel={sel} disabled={readOnly} onChange={postTo} />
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
          )}
          <div className="cm-sec">
            <div className="editor">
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
                      {hasOwn(c) && (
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
                onChange={(e) => {
                  setCur(e.target.value)
                  typed(e.target, 0)
                }}
                onPaste={(e) => pasted(e, 0)}
                placeholder={
                  story
                    ? told
                      ? 'The text on the story'
                      : 'A note to find it by'
                    : 'What would you like to share?'
                }
              />
              {people(0, tabC ? [tabC] : mainC)}
              <PostFiles
                files={shown.filter((m) => !m.part)}
                setFiles={(change) => setFilesOn(0, change)}
                channels={selC}
                only={only}
                story={story}
                readOnly={readOnly}
              />
              {libFor === 0 && library}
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
                    accept={`${PHOTO_TYPES},${PDF_TYPE}`}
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
                    onClick={() => pick(fileImg)}
                  >
                    <Icon n="image" /> Image
                  </button>
                  <button
                    type="button"
                    className="ghost"
                    aria-expanded={libFor === 0}
                    onClick={() => setLibFor(libFor === 0 ? null : 0)}
                  >
                    <Icon n="grid" /> Library
                  </button>
                  <button
                    type="button"
                    className="ghost"
                    aria-disabled={uploading}
                    onClick={() => pick(fileVid)}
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
                    {percent !== null && <span>{percent}%</span>}
                  </span>
                  {percent !== null && (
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
                        const { [tab]: own, ...rest } = ov
                        setOv(rest)
                        undo(`${tabC?.name} gets the main text`, () =>
                          setOv((ov) => ({ ...ov, [tab]: own })),
                        )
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
                ? told
                  ? 'Instagram shows this text on the story.'
                  : 'A story shows only its photos and videos. This text stays in Wingpost, as a note.'
                : tab !== 'all'
                  ? `What you write or add here goes only to ${tabC?.name}.`
                  : mainC.length === dueC.length
                    ? dueC.length > 1
                      ? 'Goes to every channel.'
                      : ''
                    : mainC.length
                      ? `Goes to ${names(mainC)}. The others have their own version.`
                      : 'Every channel has its own version, so this text is not sent.'}
              <strong role="status">
                {twin &&
                  !readOnly &&
                  ` The same post ${
                    twin.status === 'draft'
                      ? 'is in your drafts'
                      : `${twin.status === 'published' ? 'went out' : 'is scheduled for'} ${whenInText(twin.at!, tz)}`
                  } on ${names(selC.filter((c) => twin.on.includes(c.id)))}.`}
                {!readOnly &&
                  !state.notified &&
                  byHand.length > 0 &&
                  ` Turn on notifications in Settings › General, or nothing tells you when to post on ${names(byHand)}.`}
              </strong>
            </p>
            {!readOnly &&
              [
                ...new Set(
                  [pvWords, ...pvGets.thread, o.fc].flatMap((t) => firstLink(t ?? '') ?? []),
                ),
              ].map((l) => <NoPage key={l} link={l} />)}
            {post && (post.outside || post.filesWere) && (
              <p className="muted small">
                {post.outside && 'Made outside Wingpost. '}
                {post.filesWere && !media.length && (
                  <>
                    {post.outside
                      ? `Its ${post.filesWere} ${many ? 'are' : 'is'} only on the channel. `
                      : `Its ${post.filesWere} ${many ? 'were' : 'was'} deleted here. ${many ? 'They are' : 'It is'} still on the channel. `}
                    {canDraft && selC.some((c) => c.filesOn) && !post.story && (
                      <button
                        type="button"
                        className="link"
                        disabled={bringing}
                        onClick={() => bring(bringFiles)}
                      >
                        Copy {many ? 'them' : 'it'} here
                      </button>
                    )}
                  </>
                )}
              </p>
            )}
            {quoted && (
              <p className="muted small">
                Each channel gets its own link to your post “{cut(postText(quoted), 40)}”.
                {toVideo.length > 0 &&
                  ` It is not on ${names(toVideo)}, so its link on YouTube goes there.`}
                {unlinked.length > 0 &&
                  ` It is not on ${names(unlinked)}, so the link is left out there.`}
              </p>
            )}
            {!story && thread.length > 0 && !(tabC && alone(tabC)) && (
              <div className="thread">
                <input
                  ref={filePart}
                  type="file"
                  accept={`${PHOTO_TYPES},${VIDEO_TYPES},${PDF_TYPE}`}
                  multiple
                  hidden
                  onChange={picked}
                />
                {thread.map((t, i) => {
                  // Joined into one post elsewhere, so only thread channels count a part alone.
                  const dueThreadC = threadC.filter((c) => !outOn.has(c.id))
                  const r = dueThreadC.length
                    ? Math.min(...dueThreadC.map((c) => c.commentLimit - counted(c.look, t)))
                    : null
                  // Numbered as sent: empty parts are left out.
                  const part = i + 1
                  const n = thread.slice(0, i).filter((_, j) => holds(j + 1)).length + 2
                  const empty = holds(part) ? '' : ' (empty)'
                  return (
                    <div
                      key={i}
                      className="tpart"
                      onDragOver={dragged}
                      onDrop={(e) => dropped(e, part)}
                    >
                      <div className="tpart-h">
                        <span className="tnum">
                          {n}/{sentThread.length + (empty ? 2 : 1)}
                        </span>
                        <span className="grow"></span>
                        {r !== null && (
                          <span className={ring(r)}>
                            <span>{r}</span>
                          </span>
                        )}
                        {!readOnly && threadC.some((c) => filesPerPart(c.threads)) && (
                          <>
                            <button
                              type="button"
                              className="ghost icon"
                              title="Photo or video"
                              aria-label={`Add a photo or video to post ${n}`}
                              aria-disabled={uploading}
                              onClick={() => pick(filePart, part)}
                            >
                              <Icon n="image" />
                            </button>
                            <button
                              type="button"
                              className="ghost icon"
                              title="Library"
                              aria-label={`Library for post ${n}`}
                              aria-expanded={libFor === part}
                              onClick={() => setLibFor(libFor === part ? null : part)}
                            >
                              <Icon n="grid" />
                            </button>
                          </>
                        )}
                        {!readOnly && thread.length > 1 && (
                          <button
                            type="button"
                            className="ghost icon"
                            id={`up-${i}`}
                            title="Move up"
                            aria-label={`Move post ${n}${empty} up`}
                            // Not left out on the first: focus would drop to the top of the page.
                            // A file on its way goes to the place its post had.
                            aria-disabled={i === 0 || uploading}
                            onClick={() => {
                              if (!i || uploading) return
                              setThread(thread.with(i, thread[i - 1]).with(i - 1, t))
                              // Its files go along.
                              const to = { [part]: part - 1, [part - 1]: part }
                              setMedia(
                                media
                                  .map((m) => ({ ...m, part: to[m.part ?? 0] ?? m.part }))
                                  .toSorted((a, b) => (a.part ?? 0) - (b.part ?? 0)),
                              )
                              setLibFor(null)
                              document.getElementById(`up-${i - 1}`)?.focus()
                            }}
                          >
                            <Icon n="up" />
                          </button>
                        )}
                        {!readOnly && (
                          <button
                            type="button"
                            className="ghost icon"
                            aria-label={`Remove post ${n}${empty}`}
                            aria-disabled={uploading}
                            onClick={() => {
                              if (uploading) return
                              setThread(thread.filter((_, j) => j !== i))
                              setLibFor(null)
                              // Its files go too; those of later posts move up with them.
                              setMedia(
                                media
                                  .filter((m) => m.part !== part)
                                  .map((m) => (m.part! > part ? { ...m, part: m.part! - 1 } : m)),
                              )
                              if (empty) return
                              const files = media.filter((m) => m.part === part)
                              undo(`Post ${n} removed`, () => {
                                setThread((all) => all.toSpliced(i, 0, t))
                                setMedia((all) => [
                                  ...all.filter((m) => (m.part ?? 0) < part),
                                  ...files,
                                  ...all
                                    .filter((m) => (m.part ?? 0) >= part)
                                    .map((m) => ({ ...m, part: m.part! + 1 })),
                                ])
                              })
                            }}
                          >
                            <Icon n="x" />
                          </button>
                        )}
                      </div>
                      <textarea
                        id={`post-${part}`}
                        className="ed-text tp-text"
                        aria-label={`Thread post ${n}${empty}`}
                        value={t}
                        readOnly={readOnly}
                        onChange={(e) => {
                          setThread(thread.map((x, j) => (j === i ? e.target.value : x)))
                          typed(e.target, part)
                        }}
                        onPaste={(e) => pasted(e, part)}
                        placeholder="Keep going…"
                      />
                      {people(part, dueC)}
                      <PostFiles
                        files={shown.filter((m) => m.part === part)}
                        setFiles={(change) => setFilesOn(part, change)}
                        channels={selC}
                        story={false}
                        readOnly={readOnly}
                      />
                      {libFor === part && library}
                    </div>
                  )
                })}
              </div>
            )}
            <div className="cm-row">
              {canThread && !readOnly && thread.length < MAX_THREAD && !(tabC && alone(tabC)) && (
                <button
                  type="button"
                  className="btn sm"
                  onClick={() => {
                    // Typing goes on in it: an iPhone opens its keyboard only within the tap.
                    flushSync(() => setThread([...thread, '']))
                    document.getElementById(`post-${thread.length + 1}`)?.focus()
                  }}
                >
                  <Icon n="plus" /> Add to thread
                </button>
              )}
              {tabC && !readOnly && thread.length > 0 && (
                <button
                  type="button"
                  className="btn sm"
                  onClick={() =>
                    set({
                      noThread: alone(tabC)
                        ? o.noThread.filter((id) => id !== tabC.id)
                        : [...o.noThread, tabC.id],
                    })
                  }
                >
                  <Icon n={alone(tabC) ? 'plus' : 'x'} />
                  {alone(tabC) ? `Send the thread to ${tabC.name}` : `No thread on ${tabC.name}`}
                </button>
              )}
              {!readOnly && tooLong && (
                <button
                  type="button"
                  className="btn sm"
                  aria-disabled={uploading}
                  onClick={() => {
                    if (uploading) return
                    const [first, ...rest] = toThread(text, fits)
                    setText(first)
                    setThread([...rest, ...thread])
                    setMedia(media.map((m) => (m.part ? { ...m, part: m.part + rest.length } : m)))
                    setOv({ ...ov, ...Object.fromEntries(whole.map((c) => [c.id, text])) })
                    set({ noThread: [...o.noThread, ...whole.map((c) => c.id)] })
                    document.getElementById('cm-text')?.focus()
                  }}
                >
                  Split into a thread
                </button>
              )}
              {!readOnly &&
                offered
                  .filter((x) => !hidden.includes(x))
                  .map((x) => (
                    <button
                      key={x.id}
                      id={`add-${x.id}`}
                      type="button"
                      className="btn sm"
                      onClick={() => turn(x, true)}
                    >
                      <Icon n="plus" /> {x.name}
                    </button>
                  ))}
              {!readOnly && hidden.length > 0 && (
                <button type="button" className="btn sm" onClick={showMore}>
                  <Icon n="more" /> More options
                </button>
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
          <PostOptions
            options={post && out && canWrite ? options.filter((x) => x.id !== 'labels') : options}
            o={o}
            set={set}
            off={(x) => turn(x, false)}
            channels={selC}
            readOnly={readOnly}
            partOut={partOut}
            seen={seen}
          />
          {post && out && canWrite && <SentLabels post={post} />}
          {!readOnly && (
            <div className="cm-sec">
              <div className="cm-label">
                <span>When</span>
                <span className="muted small">
                  <Icon n="clock" /> {tzLabel(tz)}
                  {here && ` (${here} here)`}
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
                  <label className="field">
                    <span className="flabel">Repeat</span>
                    <select
                      className="input"
                      value={repeat ?? ''}
                      onChange={(e) => set({ repeat: (e.target.value || null) as Repeat | null })}
                    >
                      <option value="">Never</option>
                      {REPEATS.map((r) => (
                        <option key={r} value={r}>
                          {repeatText(r)}
                        </option>
                      ))}
                    </select>
                  </label>
                  {repeat && (
                    <label className="field">
                      <span className="flabel">Last day (optional)</span>
                      <input
                        className="input"
                        type="date"
                        min={date}
                        value={repeatUntil ?? ''}
                        onChange={(e) => set({ repeatUntil: e.target.value || null })}
                      />
                    </label>
                  )}
                </div>
                {repeat && (
                  <p className="muted small">
                    {again
                      ? `Goes out again ${whenInText(again, tz)}, and so on, `
                      : repeat === 'queue'
                        ? 'Once it is out, it goes back into the queue, for the next free posting time a week later or more, '
                        : usual && 'Goes out once: the next time is after its last day. '}
                    {(again || repeat === 'queue') &&
                      (repeatUntil
                        ? `until ${dayInText(repeatUntil, tz)}. `
                        : 'until you delete it or set Repeat to Never. ')}
                    {echo.length > 0 && `${names(echo)} may refuse the same words twice.`}
                  </p>
                )}
                {repeat && !story && (
                  <>
                    {others.map((t, i) => (
                      <label key={i} className="field">
                        <span className="flabel">Other words {i + 1}</span>
                        <textarea
                          className="input own-note"
                          rows={3}
                          value={t}
                          readOnly={readOnly}
                          onChange={(e) =>
                            set({ repeatTexts: others.with(i, e.currentTarget.value) })
                          }
                        />
                      </label>
                    ))}
                    <div className="cm-row">
                      {!readOnly && (
                        <button
                          type="button"
                          className="btn sm"
                          onClick={() => set({ repeatTexts: [...others, text] })}
                        >
                          <Icon n="plus" /> Other words for next time
                        </button>
                      )}
                      {others.length > 0 && (
                        <span className="muted small">
                          Each time takes the next, then the text above again.
                          {selC.some((c) => ov[c.id]) && ' A channel’s own version stays the same.'}
                        </span>
                      )}
                    </div>
                  </>
                )}
                {slot.isEnabled && (
                  <p className="muted small">
                    {/* Its line is there while it loads, so nothing moves. */}
                    {!slot.data
                      ? '\u00a0'
                      : slot.data.at
                        ? `Add to queue takes the next free posting time: ${whenInText(slot.data.at, tz)}. `
                        : slot.data.reason}
                    {slot.data?.first && (
                      <button
                        type="button"
                        className="link"
                        title="The posts before it each take the next one’s time"
                        disabled={held}
                        onClick={() => save('queue', true)}
                      >
                        Put it first: {whenInText(slot.data.first, tz)}
                      </button>
                    )}
                  </p>
                )}
              </div>
            </div>
          )}
          {(err || (problems.length > 0 && !readOnly)) && (
            <div className="err" role="alert" ref={errBox}>
              {err && err !== problems.join(' ')
                ? err
                : problems.map((p) => <div key={p}>{p}</div>)}
            </div>
          )}
          {stopped.length > 0 && !readOnly && (
            <div>
              <button
                type="button"
                className="btn sm"
                onClick={() => postTo(sel.filter((id) => !stopped.some((c) => c.id === id)))}
              >
                Leave out {names(stopped)}
              </button>
            </div>
          )}
          {!readOnly &&
            clear.map((m) => (
              <div key={m.id}>
                <button
                  type="button"
                  className="btn sm"
                  aria-disabled={whitening}
                  onClick={() =>
                    void whiten(() =>
                      act(onWhite(m), (made) => {
                        setMedia((all) =>
                          all.map((x) => (x.id === m.id ? { ...x, ...made, alt: x.alt } : x)),
                        )
                      }),
                    )
                  }
                >
                  Give {m.name} a white background
                </button>
              </div>
            ))}
          {bare.length > 0 && !readOnly && (
            <div>
              <button type="button" className="btn sm" onClick={() => setDrawing(true)}>
                Make a picture of the text{!story && ` for ${names(bare)}`}
              </button>
            </div>
          )}
          {drawing && (
            <TextPicture
              text={bare.map((c) => ov[c.id]).find(Boolean) ?? text}
              story={story}
              onDone={(made) => {
                // The rest have the words themselves.
                const skip = story ? [] : sel.filter((id) => !bare.some((c) => c.id === id))
                setMedia((all) => [...all, { ...made, skip }])
              }}
              onClose={() => setDrawing(false)}
            />
          )}
          {crowded.length > 0 && !readOnly && (
            <div>
              <button
                type="button"
                className="btn sm"
                onClick={() => setMedia(media.map((m, i) => ({ ...m, skip: roomy[i].skip })))}
              >
                Leave out the files {names(crowded)} {crowded.length === 1 ? 'has' : 'have'} no room
                for
              </button>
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
              tz={tz}
              cards={canDraft}
              parts={pvParts}
              firstComment={pvC.firstComment && o.fc ? shownAs(pvC.look, o.fc) : null}
              story={story}
              storyText={pvC.storyText && o.storyText}
              carousel={o.carousel}
              collaborators={pvC.collaborators ? invited : []}
              tags={pvC.tags ? tagged : []}
              music={pvC.music ? music : null}
              topic={pvC.topic ? o.topic : null}
              background={pvC.background ? o.background : null}
              warning={pvC.warning ? o.warning?.trim() : undefined}
              sensitive={pvC.sensitive && !!o.sensitive}
              poll={
                sent.poll && pvC.poll
                  ? {
                      ...sent.poll,
                      ...(pvC.poll.question &&
                        askFor(pvC.threads, ov[pvC.id] ?? text, pvGets.thread)),
                      out: pvOut && {
                        id: post!.id,
                        channel: pvC.id,
                        since: new Date(pvOut.publishedAt ?? post!.publishedAt ?? 0),
                        votes: pvC.poll.votes,
                      },
                    }
                  : null
              }
              quoted={
                quoted && pvQuote?.shows
                  ? {
                      text: quoted.overrides[pvC.id] ?? quoted.text,
                      image: quoted.media[0] && url(thumbOf(quoted.media[0])),
                    }
                  : null
              }
              media={pvGets.files}
              onVideo={
                readOnly
                  ? undefined
                  : (id, now) => {
                      setVideos((c) => ({ ...c, [id]: { ...c[id], ...now } }))
                      void refresh()
                    }
              }
              at={post?.publishedAt ?? when ?? new Date()}
            />
          ) : (
            <div className="pv-empty">Pick a channel to see a preview.</div>
          )}
          {post && canWrite && post.status !== 'deleting' && <SharePreview post={post} />}
        </div>
      </div>
      <div className="cm-foot">
        {post && (!readOnly || (canWrite && post.status === 'published')) && (
          <ConfirmButton
            className="ghost danger"
            // Where it is out, it is taken down first.
            again={
              post.targets.some(isOut)
                ? 'Click again to take it down everywhere'
                : post.targets.some((t) => t.sending !== null)
                  ? 'Click again. If it is out, it is taken down.'
                  : post.repeat
                    ? 'Click again. It stops repeating too.'
                    : undefined
            }
            onConfirm={() => void del()}
          >
            <Icon n="trash" /> Delete
          </ConfirmButton>
        )}
        {post && canWrite && !newWords && canReword(post, state.channels) && (
          <button type="button" className="ghost" onClick={() => setNewWords({})}>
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
                  ...words,
                  // Once it is out they are saved on their own.
                  labels: out ? post.labels.join(', ') : words.labels,
                  ov: Object.fromEntries(
                    Object.entries(ov).filter(
                      ([id, own]) =>
                        own !== post.overrides[id] ||
                        !post.targets.find((t) => t.channelId === id)?.asSent,
                    ),
                  ),
                  channels: sel,
                },
              })
            }
          >
            <Icon n="copy" /> Duplicate
          </button>
        )}
        {post && canDraft && !post.story && (out || post.status === 'scheduled') && (
          <button
            type="button"
            className="ghost"
            title="A new post with a link to this one, right on each channel"
            disabled={held}
            onClick={() =>
              compose({
                quote: post.id,
                channels: quoters.some(on) ? quoters.filter(on) : quoters,
                // The day after that one, when it is not out yet.
                date: z0 && !out ? addDays(z0.date, 1) : undefined,
              })
            }
          >
            <Icon n="reply" /> Quote
          </button>
        )}
        {post && <StateMark p={post} />}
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
              <button
                type="button"
                className="btn"
                title={canWrite ? undefined : KEYS}
                disabled={held}
                onClick={() => save('draft')}
              >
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
                  title={KEYS}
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
