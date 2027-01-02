import { useQuery } from '@tanstack/react-query'
import { DialogTitle } from '@ui-sdk/react/dialog'
import * as React from 'react'
import { flushSync } from 'react-dom'

import { asSent } from '../../app/as-sent'
import { wordings } from '../../app/auto-answer'
import { contactsIn } from '../../app/contact'
import { companiesIn, fromChannel, namedIn, whenSent } from '../../app/from-channel'
import { labelsIn, sameLabel } from '../../app/labels'
import { leftIn } from '../../app/leftover'
import { FORMATS, hasMarkdown, hasQuote, NO_BUTTONS } from '../../app/markdown'
import { optionsIn, postIn, type slidesIn } from '../../app/pasted'
import { movePlaces, placesIn } from '../../app/photo-places'
import { googleDoc } from '../../app/plan/links'
import { cut, firstLink, sameOnX, threadWith } from '../../app/platforms/count'
import { pageOn, quotedIn, quoteOn } from '../../app/quotes'
import { slotLabel } from '../../app/time'
import { twoGroups } from '../../app/two-groups'
import { andList, hasDrawn, undrawn } from '../../core/words'
import { PickChannels, useApp, useRoute } from '../ctx'
import {
  accountName,
  addDays,
  api,
  askFor,
  canChangePost,
  canPost,
  countFor,
  errMsg,
  filesPerPart,
  forYou,
  fromZoned,
  inView,
  isOut,
  linksOnX,
  MAX_THREAD,
  names,
  newKey,
  onChannel,
  orpc,
  PDF_TYPE,
  PHOTO_TYPES,
  PLAIN,
  plural,
  type Post,
  postText,
  refresh,
  textFor,
  thumbOf,
  tidyThread,
  toThread,
  url,
  VIDEO_TYPES,
  warningLength,
  whenInText,
  zoned,
} from '../lib'
import { articleIn, withMarks } from '../paste'
import { isPdf } from '../pdf'
import {
  act,
  ConfirmButton,
  fixWord,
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
  keepChannels,
  lastChannels,
  type M,
  type Options,
  readUnsent,
  sameWords,
  stopWriting,
  tidy,
  type Unsent,
  usernames,
  withMine,
  writeUnsent,
} from '../unsent'
import { droppedIn, planIn, type Uploaded, useUploads } from '../uploads'
import { answering, AutoAnswer } from './AutoAnswer'
import { Comment, commentable, lacksComment } from './Comment'
import { Formats } from './Formats'
import { Hashtags } from './Hashtags'
import { SentLabels } from './Labels'
import { Pasted, type Put } from './Pasted'
import { type Naming, naming, People } from './People'
import { Library, PostFiles } from './PostFiles'
import { AddOptions, AllOptions, optionsOf, PostOptions } from './PostOptions'
import { PostState } from './PostState'
import { NoPage, Preview, Tagged } from './Preview'
import { canReword, Reword } from './Reword'
import { SavedTexts } from './SavedTexts'
import { askedOf, Remarks, SharePreview } from './Shared'
import { TextPicture } from './TextPicture'
import { WhatIsWrong } from './WhatIsWrong'
import { When } from './When'

const ring = (r: number) => (r > 20 ? 'ring' : r < 0 ? 'ring ring-over' : 'ring ring-warn')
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
  /** Files of this device, which go up as it opens. */
  files?: File[]
  /** Words brought from another page (see `newPostUrl`). */
  text?: string
  /** A post to start from, as a new post ("Duplicate"). */
  copy?: Unsent
  /** The id of a post to link to, with words of its own above the link ("Quote"). */
  quote?: string
  /**
   * Words that are several posts, or a file with a plan: the window for plans opens with them instead.
   * `unsent` is how the words are kept, if they are: no longer once they are drafts.
   */
  plan?: { text?: string; file?: File; channels?: string[]; unsent?: Unsent | null }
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
  /** What was written here when a save found the post changed (`at`), with that change in it. */
  const [kept, setKept] = React.useState<{ at: Date; words: Unsent } | null>(null)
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
  /** A save of a post someone else changed meanwhile: it opens again as it is now, with what was written here. */
  const openAgain = async (mine: () => Unsent, was: Post) => {
    const { data } = await existing.refetch()
    if (!data || +data.updatedAt === +was.updatedAt) return false
    if (canChangePost(scope, data.status))
      setKept({ at: data.updatedAt, words: withMine(mine(), asSaved(was), asSaved(data)) })
    return true
  }
  return (
    <Editor
      key={`${init.id ?? 'new'}:${fixed}:${kept ? +kept.at : 0}`}
      init={init}
      post={post}
      kept={kept?.words ?? null}
      openAgain={openAgain}
      onClose={onClose}
    />
  )
}

/** Brings a post just made into view, where it stands on the Calendar behind the composer. */
const showNew = (id: string) =>
  // The lists draw what they were just told in a timer of their own, before this one.
  setTimeout(() =>
    // The week is there twice, for a computer and a phone, and one is hidden.
    [...document.querySelectorAll<HTMLElement>(`[data-post="${id}"]`)]
      .find((e) => e.offsetParent)
      ?.scrollIntoView({ block: 'nearest' }),
  )

/** Puts the keyboard in a part just added: its first field, else its switch. */
const focusIn = (el: HTMLElement | null) =>
  (
    el?.querySelector<HTMLElement>('textarea, input[type=text], select') ??
    el?.querySelector<HTMLElement>('[role=switch]') ??
    el
  )?.focus()

/** Channels' own times named in full. */
const OWN = 3

/** As many photos as most places take in one article. */
const MOST_PHOTOS = 20
/** The options a composer offers at once, with those used last; the others are behind More options. */
const COMMON = ['fc', 'poll', 'story', 'storyText']
/** So many of those used last. */
const USED_LAST = 4
function usedLast() {
  try {
    return JSON.parse(localStorage.getItem(USED) ?? '[]') as string[]
  } catch {
    return []
  }
}
function keepUsed(id: string) {
  try {
    const ids = [id, ...usedLast().filter((x) => x !== id)].slice(0, USED_LAST)
    localStorage.setItem(USED, JSON.stringify(ids))
  } catch {}
}
/** How long Undo shows after Publish now. */
const UNDO_MS = 5000
const USED = 'composer:options'
const EVERY = 'composer:every-preview'

function Editor({
  init,
  post,
  kept,
  openAgain,
  onClose,
}: {
  init: ComposeInit
  post: Post | null
  /** What was written here before someone else's change to the post came in. */
  kept: Unsent | null
  /** `mine`: what is written here by then. */
  openAgain: (mine: () => Unsent, was: Post) => Promise<boolean>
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
    fresh || (post && !canChangePost(scope, post.status)) ? null : (kept ?? readUnsent(post)),
  )
  /** All channels. Not those of different groups (clients, say) at once: where the last post went. */
  const startsOn = () => {
    const ids = usable.map((c) => c.id)
    const last = twoGroups(state.groups, ids) && lastChannels()?.filter((id) => ids.includes(id))
    return last?.length ? last : ids
  }
  const [chosen, setSel] = React.useState<string[]>(
    () =>
      restored?.channels?.filter(
        (id) => usable.some((c) => c.id === id) || post?.channels.includes(id),
      ) ??
      post?.channels ??
      // A copy goes only where a post can go now: not to a channel removed or turned off since.
      init.copy?.channels?.filter((id) => usable.some((c) => c.id === id)) ??
      init.channels?.filter((id) => usable.some((c) => c.id === id)) ??
      startsOn(),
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
  /** The saved words, while others that were not saved are shown; then the other way round. */
  const [other, setOther] = React.useState(() => {
    if (!post || !restored) return null
    const { text, thread, ov } = asSaved(post)
    const saved = { text, thread, ov }
    return sameWords(saved, { text: restored.text, thread: restored.thread, ov: restored.ov })
      ? null
      : { ...saved, saved: true }
  })
  const swap = () => {
    if (!other) return
    setOther({ text, thread, ov, saved: !other.saved })
    setText(other.text)
    // A photo stays with its own post of the thread.
    setThread(threadWith(other.thread, [], media))
    setOv(other.ov)
  }
  React.useEffect(() => {
    if (restored && !kept)
      toast(
        (post ? 'Restored your unsaved changes' : 'Restored your unsent post') +
          (restored.goingUp ? '. A file was still uploading: add it again' : ''),
      )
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
    const now = zoned(new Date(), tz)
    // Back as it was picked, unless that has passed or it is opened at a time picked now (in the
    // Calendar).
    const { date, time } = (!post && restored) || {}
    if (date && time && !init.date && !init.time && date + time > now.date + now.time)
      return [date, time]
    const def = state.general.defaultTime
    const day = init.date ?? now.date
    if (init.time) return [day, init.time]
    if (day !== now.date || now.time < def) return [day, def]
    if (init.date && now.hour < 23) return [day, `${String(now.hour + 1).padStart(2, '0')}:00`]
    return [addDays(now.date, 1), def]
  })
  const [[date0, time0]] = React.useState(() => {
    const { date, time, tz: its = tz } = (post && restored) || {}
    if (!date || !time) return first
    const at = fromZoned(date, time, its)
    const here = zoned(at, tz)
    return +at > Date.now() ? [here.date, here.time] : first
  })
  const [date, setDate] = React.useState(date0)
  const [time, setTime] = React.useState(time0)
  /** The time of a post there was, where another one is picked. */
  const moved = date !== first[0] || time !== first[1] ? { date, time, tz } : {}
  /** Changes the files of one post of the thread (0: the first); all stay in the order of the posts. */
  const changed = (all: M[], part: number, change: (files: M[]) => M[]) => {
    const mine = (m: M) => (m.part ?? 0) === part
    return [
      ...all.filter((m) => !mine(m)),
      ...change(all.filter(mine)).map((m) => ({ ...m, part })),
    ].toSorted((a, b) => (a.part ?? 0) - (b.part ?? 0))
  }
  const setFilesOn = (part: number, change: (files: M[]) => M[]) =>
    setMedia((all) => changed(all, part, change))
  const latest = React.useRef(media)
  React.useEffect(() => {
    latest.current = media
  }, [media])
  const changeWords = (to: (words: string) => string) => {
    setText(to)
    setThread((all) => all.map(to))
    setOv((all) => Object.fromEntries(Object.entries(all).map(([id, words]) => [id, to(words)])))
    setO((o) => (o.repeatTexts ? { ...o, repeatTexts: o.repeatTexts.map(to) } : o))
  }
  /** Words that place a photo by its number go on placing that one. */
  const follow = (was: M[], now: M[]) =>
    changeWords((words) =>
      movePlaces(words, (n) => {
        const at = was[n - 1] ? now.findIndex((m) => m.id === was[n - 1].id) : n - 1
        // Cropped, or with a logo on: another file in its place.
        if (at < 0) return now.length === was.length ? n : undefined
        return at + 1
      }),
    )
  /** The same by hand. It returns what puts a photo taken out back to its place in the words. */
  const arrange = (part: number, change: (files: M[]) => M[]) => {
    const was = latest.current
    const now = changed(was, part, change)
    setFilesOn(part, change)
    follow(was, now)
    const before = [text, ...thread, ...Object.values(ov), ...(o.repeatTexts ?? [])]
    const isThere = (m?: M) => !m || now.some((x) => x.id === m.id)
    const without = (words: string) =>
      movePlaces(words, (n) => (isThere(was[n - 1]) ? n : undefined))
    return () => changeWords((words) => before.find((x) => without(x) === words) ?? words)
  }
  const { percent, upload, cancel, fetching, fromLink } = useUploads()
  // As asSaved() has them. An option switched off is not kept, so it never comes back on.
  const words = { text, thread, ov, media: files(media), ...sent }
  const goingUp = percent !== null || undefined
  const mine = { ...words, channels: chosen.toSorted(), ...moved }
  const written = React.useRef(mine)
  React.useEffect(() => {
    written.current = mine
  })
  React.useEffect(() => {
    if (fresh) return
    const key = tried ? saveKey : undefined
    writeUnsent(
      opened,
      opened ? { ...mine, goingUp } : { ...words, channels: chosen, goingUp, date, time, key },
    )
  }, [opened, JSON.stringify(words), chosen, goingUp, date, time, tried])
  // Closed by the person: a page loaded again later does not open it.
  React.useEffect(() => () => stopWriting(post), [])
  // Where it went wrong, there is something to change.
  const lookAt =
    init.show ?? post?.targets.find((t) => t.error && t.status !== 'published')?.channelId
  const [tabPick, setTab] = React.useState<string>(
    lookAt && ov[lookAt] !== undefined ? lookAt : 'all',
  )
  // A video's cover and subtitles are the file's, saved at once: not a change to the post.
  const [videos, setVideos] = React.useState<
    Record<string, Pick<M, 'cover' | 'coverPhoto' | 'subtitlesIn'>>
  >({})
  const shown = media.map((m) => ({ ...m, ...videos[m.id] }))
  const [pv, setPv] = React.useState<string | null>(lookAt ?? null)
  /** The post of the thread the library is open for. */
  const [libFor, setLibFor] = React.useState<number | null>(null)
  /** The post of the thread that gets a picture of its words. */
  const [drawing, setDrawing] = React.useState<number | null>(null)
  /** "Slide 1: …", "Slide 2: …" in the text, while pictures are made of them. */
  const [deck, setDeck] = React.useState<ReturnType<typeof slidesIn>>(null)
  const [savedOpen, setSavedOpen] = React.useState(false)
  // The box last typed in (the post, a thread part, the first comment): a saved text goes there.
  const typedIn = React.useRef<HTMLTextAreaElement>(null)
  /** The @name or #hashtag being typed, and the post of the thread it is in. */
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
    arrange(part, (files) => [...files, ...ms.map((m) => ({ ...m, skip }))])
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
  const [commenting, setCommenting] = React.useState(false)
  /** Auto-answer is being set up for a published post. */
  const [answeringNow, setAnsweringNow] = React.useState(false)
  /** New text for a published post, by channel id, while it is being changed. */
  const [newWords, setNewWords] = React.useState<Record<string, string> | null>(null)
  const changing = commenting || answeringNow || !!newWords
  const [busy, setBusy] = React.useState(false)
  const undo = useUndo()
  const allWords = [
    text,
    ...thread,
    ...Object.values(ov),
    o.fc ?? '',
    ...((repeat && o.repeatTexts) || []),
  ]
  /** The text typed in last. */
  const box = () =>
    typedIn.current?.isConnected
      ? typedIn.current
      : document.querySelector<HTMLTextAreaElement>('#cm-text')
  const uploading = percent !== null || fetching
  const held = busy || uploading
  const out = post?.status === 'published' || post?.status === 'publishing'
  const wasOut = out || post?.status === 'deleting'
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
    .map((c) => asSent(c, o))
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
  // A post that is out says the same everywhere, unless a channel has its own words.
  const tabs = !story && ((selC.length > 1 && !wasOut) || selC.some(hasOwn))
  // Every channel got its own words: the main text was never sent, so it does not show.
  const noMain = wasOut && !story && selC.length > 0 && selC.every((c) => ov[c.id] !== undefined)
  const tab = tabs && sel.includes(tabPick) ? tabPick : noMain ? selC[0].id : 'all'
  const tabC = selC.find((c) => c.id === tab)
  const only = tabC && {
    id: tabC.id,
    name: tabC.name,
    others: state.channels.flatMap((c) => (c.id === tabC.id ? [] : [c.id])),
  }
  // Tabs gone: typing went to the main text, and stays there when they come back.
  if (!tabs && tabPick !== 'all') setTab('all')
  const pvId = pv && sel.includes(pv) ? pv : (selC[0]?.id ?? null)
  const pvOn = chans.find((c) => c.id === pvId)
  /** One preview below the other, as this device last showed them. */
  const [stacked, setStacked] = React.useState(() => {
    try {
      return !!localStorage.getItem(EVERY)
    } catch {
      return false
    }
  })
  const every = stacked && selC.length > 1
  const showEvery = (on: boolean) => {
    setStacked(on)
    try {
      if (on) localStorage.setItem(EVERY, '1')
      else localStorage.removeItem(EVERY)
    } catch {}
  }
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
  const formatOn = selC.filter((c) => FORMATS.includes(c.look))
  const buttonsOn = formatOn.filter((c) => !NO_BUTTONS.includes(c.look))
  const plainOn = selC.filter((c) => !formatOn.includes(c) && c.look !== 'webhook')
  // Files take the place of a link's preview, but on Discord. Comments show what the platform likes.
  const previews = selC.filter((c) => {
    const { thread, files } = gets(c)
    const parts = textFor(c.threads, ov[c.id] ?? text, thread)
    return (c.threads === 'comments' ? parts.slice(0, 1) : parts).some(
      (words, i) =>
        firstLink(words, true) &&
        (c.look === 'discord' ||
          !files.some((m) => !filesPerPart(c.threads) || (m.part ?? 0) === i)),
    )
  })
  const loud = selC.filter(
    (c) =>
      c.ping &&
      textFor(c.threads, ov[c.id] ?? text, gets(c).thread).some((t) =>
        /@(everyone|here)\b/.test(t),
      ),
  )
  const options = optionsOf(o, selC, sentFiles, partOut, seen, previews, loud)
  // A draft with no channel yet keeps them all: they are for the one picked later.
  const can = (id: keyof Options) => !selC.length || options.some((x) => x.id === id && x.can)
  const fc = can('fc') ? sent.fc : null
  // The text of a story is for others to read, not a note.
  const told = o.storyText && can('storyText')
  const invited = can('collabs') ? usernames(o.collabs ?? '') : []
  const tagged = can('tags') ? usernames(o.tags ?? '') : []
  const named = can('paid') && o.paid && selC.some((c) => c.brands) ? usernames(o.brands ?? '') : []
  const music = can('music') ? sent.music : null
  const sound = can('sound') ? sent.sound : null
  // The button and the part take each other's place: the keyboard goes along.
  const [turned, setTurned] = React.useState('')
  React.useEffect(() => {
    if (turned) focusIn(document.getElementById(turned))
  }, [turned])
  // Those that suit most posts and those this person uses, then the many for one platform or another.
  const [more, setMore] = React.useState(false)
  const [near] = React.useState(() => [...COMMON, ...usedLast()])
  const offered = options.filter((x) => x.can && !x.on)
  const rare = offered.filter((x) => !near.includes(x.id))
  function showMore() {
    setMore(true)
    setTurned(`add-${rare[0].id}`)
  }
  // What was typed in an option comes back when it is switched off and on again.
  const was = React.useRef<Partial<Options>>({})
  const turn = (x: (typeof options)[number], on: boolean) => {
    if (on) {
      set({ [x.id]: was.current[x.id] ?? x.fresh })
      if (x.only) setSel(x.only.map((c) => c.id))
      if (x.see && !x.see.some((c) => c.id === pvId)) setPv(x.see[0].id)
      if (!COMMON.includes(x.id)) keepUsed(x.id)
    } else {
      was.current = { ...was.current, [x.id]: o[x.id] }
      set({ [x.id]: typeof x.fresh === 'boolean' ? false : null })
      // Its button is there to turn it on again.
      if (!near.includes(x.id)) setMore(true)
    }
    setTurned(`${on ? 'x' : 'add'}-${x.id}`)
  }
  // A post still to go out on X with a link: that costs over ten times more.
  const costly = dueC.find(
    (c) =>
      !story &&
      c.linkCost &&
      [
        ov[c.id] ?? text,
        ...gets(c).thread,
        (c.firstComment && (o.fc ?? o.likedComment?.text)) || '',
      ].some(linksOnX),
  )
  const same = sameOnX(dueC, text, ov)
  const google = story ? undefined : dueC.find((c) => c.look === 'google')
  const contacts = google ? contactsIn(ov[google.id] ?? text) : []
  const left = leftIn([
    text,
    ...Object.values(ov),
    ...thread,
    o.fc,
    o.likedComment?.text,
    ...(o.wordAnswer ? wordings(o.wordAnswer) : []),
    ...((repeat && o.repeatTexts) || []),
  ])
  // Said once: the words around the post are offered to be taken out.
  const isOffered = !!left && !media.length && !thread.length && !!(postIn(text) ?? optionsIn(text))
  const putPasted = (put: Put, said: string) => {
    setText(put.text)
    if (put.thread) setThread(put.thread)
    if (put.ov) setOv(put.ov)
    if (put.sel) setSel(put.sel)
    if (put.fc) set({ fc: put.fc })
    if (put.note && !o.note) set({ note: put.note })
    if (put.at) {
      const at = zoned(put.at, tz)
      setDate(at.date)
      setTime(at.time)
    }
    undo(said, () => {
      setText(text)
      setThread(thread)
      setOv(ov)
      setSel(chosen)
      set({ fc: o.fc, note: o.note })
      setDate(date)
      setTime(time)
    })
    document.getElementById('cm-text')?.focus()
  }
  const writeOwn = (c: { id: string }) => {
    setTab(c.id)
    setPv(c.id)
    document.getElementById('cm-text')?.focus()
  }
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
  /** Too long for a post there, but not for an article. */
  const longFor = mainC.filter((c) => c.asArticle && c.threads && counted(c.look, text) > c.limit)
  // A channel without threads gets the thread joined to the post, so count it all.
  const usedOn = (c: (typeof chans)[number]) =>
    counted(c.look, textFor(c.threads, curText, gets(c).thread)[0])
  /** Words alone may go on, where the rest of them opens with a press. TikTok takes more with photos. */
  const roomOn = (c: (typeof selC)[number]) => {
    const { files, thread } = gets(c)
    const longer = files.length
      ? files.every((f) => f.kind !== 'video') && c.photoText
      : !thread.length && !o.poll && !o.warning && c.longText
    return longer || c.limit
  }
  const longOn = story
    ? []
    : selC.filter((c) => {
        const n = counted(c.look, ov[c.id] ?? text)
        return c.longText && n > c.limit && n <= roomOn(c)
      })
  const richOn = selC.filter(
    (c) =>
      !story &&
      c.look === 'telegram' &&
      counted(c.look, textFor(c.threads, newWords?.[c.id] ?? ov[c.id] ?? text, gets(c).thread)[0]) >
        PLAIN - (o.warning ? warningLength(c.look, o.warning) : 0),
  )
  // Platforms count differently (links, emoji), so the counter shows the one with the least room.
  const limitC = story
    ? undefined
    : tab === 'all'
      ? mainC.toSorted((a, b) => roomOn(a) - usedOn(a) - (roomOn(b) - usedOn(b)))[0]
      : tabC
  const used = limitC ? usedOn(limitC) : 0
  const max = limitC ? roomOn(limitC) : 0
  const rem = max - used
  const frac = max && Math.min(1, used / max)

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
    noThread: o.noThread,
    firstComment: fc,
    story,
    storyText: o.storyText && can('storyText'),
    storyToo: o.storyToo && can('storyToo'),
    storyAfter: o.storyToo && can('storyToo') ? o.storyAfter : null,
    carousel: o.carousel,
    poll: sent.poll,
    ai: o.ai,
    paid: o.paid && can('paid'),
    brands: named,
    collaborators: invited,
    tags: tagged,
    trial: o.trial && can('trial'),
    reelsOnly: o.reelsOnly && can('reelsOnly'),
    commentPrompt: o.commentPrompt && can('commentPrompt'),
    igStory: o.igStory && can('igStory'),
    visibility: can('visibility') ? o.visibility : null,
    playlist: can('playlist') ? o.playlist || null : null,
    board: can('board') ? o.board || null : null,
    category: can('category') ? o.category || null : null,
    newsletter: can('newsletter') ? o.newsletter || null : null,
    button: can('button') ? o.button : null,
    event: can('event') ? o.event : null,
    music,
    sound,
    replyFrom: o.replyFrom,
    warning: can('warning') ? o.warning : null,
    sensitive: can('sensitive') ? o.sensitive : null,
    silent: o.silent && can('silent'),
    noCard: o.noCard && can('noCard'),
    textAbove: o.textAbove && can('textAbove'),
    finish: o.finish && can('finish'),
    bioLink: can('bioLink') ? o.bioLink?.trim() || null : null,
    ping: o.ping && can('ping'),
    // A channel that names it may be added later.
    original: can('original') ? o.original?.trim() || null : (post?.original ?? null),
    asArticle: o.asArticle && can('asArticle'),
    summary: can('summary') ? o.summary : null,
    topic: can('topic') ? o.topic : null,
    background: can('background') ? o.background : null,
    labels: labelsIn(o.labels ?? ''),
    note: story ? null : o.note,
    repost: can('repost') ? o.repost : null,
    pin: o.pin && can('pin'),
    removeAfter: can('removeAfter') ? o.removeAfter : null,
    likedComment: can('likedComment') ? sent.likedComment : null,
    wordAnswer: can('wordAnswer') ? sent.wordAnswer : null,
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
  const own = slot.data?.own ?? []
  const ownTime = (o: (typeof own)[number]) =>
    `${names(selC.filter((c) => o.channels.includes(c.id)))} ${whenInText(o.at, tz)}`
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
  const yours = (c: (typeof dueC)[number]) => c.byHand || (c.finish && o.finish)
  const byHand = dueC.filter(yours)
  const sentTo = dueC.filter((c) => !yours(c))
  /** Said once it is published now. */
  const going = [
    sentTo.length && `Publishing now on ${names(sentTo)}`,
    byHand.length && `Post it yourself on ${names(byHand)}`,
  ]
    .filter(Boolean)
    .join('. ')
  const twin = blank(now) || !sel.length ? null : check.data?.twin
  const postTo = (ids: string[]) => {
    // A tab left out stops taking typing, also when its channel is put back.
    if (!ids.includes(tabPick)) setTab('all')
    setSel(ids)
  }
  const editKey = JSON.stringify(input('draft'))
  const err = fail?.key === editKey ? fail.msg : ''

  // On its way already: its changes are saved, and a draft it becomes no longer goes out.
  const planned = post?.status === 'scheduled'
  // Nothing goes out while the queue is paused, not even "Publish now".
  const paused = 'The queue is paused: this post goes out when you resume it'
  /** Runs a save, says how it went, and closes. */
  async function saving<
    T extends { queuePaused: boolean } & ({ id: string } | { posts: { id: string }[] }),
  >(does: () => Promise<T>, said: (saved: T) => string, undo?: (saved: T) => void) {
    setBusy(true)
    setFail(null)
    setTried(true)
    try {
      const saved = await wait(does())
      if (!fresh) writeUnsent(opened, null)
      if (!post) keepChannels(sel)
      if (undo && !saved.queuePaused) toastUndo(said(saved), () => undo(saved), UNDO_MS)
      else toast(said(saved))
      onClose()
      void refresh().then(() => post || showNew('posts' in saved ? saved.posts[0].id : saved.id))
    } catch (e) {
      if (opened && (e as { code?: string }).code === 'CONFLICT') {
        if (await openAgain(() => written.current, opened)) return
      }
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
  /** Saves the post as it was before: planned for its time, or a draft. */
  function asBefore(to: { id?: string; updatedAt?: Date }) {
    const put = (action: 'draft' | 'schedule') => api.posts.save({ ...input(action), ...to })
    if (!planned) return put('draft')
    // Changed here to what cannot go out: the words are kept all the same.
    return put('schedule').catch((e) => {
      if (e.code !== 'BAD_REQUEST') throw e
      return put('draft')
    })
  }
  const save = (action: 'draft' | 'schedule' | 'now' | 'queue', first?: boolean) => {
    // Pressed too soon, it can be stopped for a moment. Not one that failed: part of it may be out.
    const undo = action === 'now' && (!post || post.status === 'draft' || planned) && !partOut
    return saving(
      () =>
        api.posts.save({
          ...input(action),
          first,
          key: saveKey,
          // A little more, for a press at the last moment.
          ...(undo && { undoMs: UNDO_MS + 1000 }),
        }),
      (p) => {
        if (action === 'draft') return planned ? 'Moved to drafts' : 'Draft saved'
        if (action === 'now') return p.queuePaused ? paused : going
        return `Scheduled for ${whenInText(p.scheduledAt!, tz)}${p.queuePaused ? `. ${paused}` : ''}`
      },
      undo
        ? ({ id, updatedAt }) =>
            void act(asBefore({ id, updatedAt }), (p) =>
              p.status === 'draft'
                ? 'Not published. It is a draft'
                : 'Not published. It is back at its time',
            ).then((ok) => ok && compose({ id }))
        : undefined,
    )
  }
  /** One post for each of the times its channels have next. */
  const saveApart = () =>
    saving(
      () => api.posts.saveApart({ ...input('queue'), key: saveKey }),
      (r) =>
        `Scheduled as ${plural(r.posts.length, 'post')}${r.queuePaused ? '. The queue is paused' : ''}`,
    )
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
    if (deleted && (post!.status === 'draft' || planned))
      toastUndo(
        'Post deleted',
        () =>
          void act(
            asBefore({ id: undefined }),
            (p) => `The post is back${p.status === 'draft' ? ' as a draft' : ''}`,
          ),
      )
    else toast(deleted ? 'Post deleted' : 'Taking the post down')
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
    const files = Array.from(list)
    // Dropped here, a plan for many posts is none of this one. What is written here is kept meanwhile.
    const plan = planIn(files)
    if (plan && !post && !fresh && !held) return compose({ plan: { file: plan, channels: sel } })
    // Saving waits for the upload: a post saved now would go out without the file.
    await upload(files, (ms) => {
      add(ms, part)
      // Its pages are made to swipe through.
      if (ms.length > 1 && files.some(isPdf) && selC.some((c) => c.carousel))
        set({ carousel: true })
    })
  }
  const startFiles = React.useEffectEvent(onFiles)
  React.useEffect(() => void Promise.resolve(init.files).then((files) => startFiles(files)), [])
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
    else void fromLink(link!, (r) => add(r, part))
  }
  /** Whether the text shows bold, italics and links on any channel it goes to. */
  const formatted = story ? [] : (tabC ? [tabC] : selC).filter((c) => FORMATS.includes(c.look))
  /** A whole document: its headings, lists and tables as Markdown, and its photos where they stood. */
  const pasteArticle = async (html: string, otherwise: string) => {
    const box = document.querySelector<HTMLTextAreaElement>('#cm-text')!
    const words = await api.posts.fromHtml({ html }).catch(() => otherwise)
    box.focus()
    const before = box.value.slice(0, box.selectionStart)
    const gap = !before.trim() || before.endsWith('\n\n') ? '' : '\n\n'
    document.execCommand('insertText', false, gap + words)
    const got = new Map<string, Uploaded>()
    for (const [line, alt, link] of words.matchAll(/^!\[(.*)\]\((https?:\/\/\S+)\)$/gm))
      if (!got.has(line) && got.size < MOST_PHOTOS)
        await fromLink(
          link,
          ([m]) => void got.set(line, { ...m, alt: alt.replace(/\\(.)/g, '$1') || m.alt }),
        )
    if (!got.size) return
    const first = latest.current.filter((m) => !m.part).length + 1
    const lines = [...got.keys()]
    add([...got.values()])
    const placed = (v: string) =>
      v.replace(/^!\[.*$/gm, (x) => (got.has(x) ? `[photo ${first + lines.indexOf(x)}]` : x))
    if (tab === 'all') setText(placed)
    else setOv((all) => ({ ...all, [tab]: placed(all[tab] ?? '') }))
  }
  /** Whether the text in the box is read as Markdown wherever it goes. */
  const isArticle = () => (tabC ? [tabC] : selC).every((c) => pageOn(c.look) === 'article')
  /** The words of a Google Doc instead of its link. */
  const bringDoc = () =>
    act(api.posts.fromDoc({ link: curText }), (doc) => {
      const there = latest.current.filter((m) => !m.part).length
      add(doc.media)
      const placed = movePlaces(doc.text, (n) => n + there)
      // In a post, "\[" would show as it is.
      const words = isArticle() ? placed : placed.replace(/\\([^\w\s])/g, '$1')
      // Typed on meanwhile, that stays.
      const put = (now: string) => (now === curText ? words : now)
      if (tab === 'all') setText(put)
      else setOv((all) => ({ ...all, [tab]: put(all[tab] ?? text) }))
      return doc.left ? `${plural(doc.left, 'photo')} could not come along` : undefined
    })
  const pasted = (e: React.ClipboardEvent, part: number) => {
    // Words copied from a spreadsheet or Word bring a picture of them too: words win.
    const text = e.clipboardData.getData('text/plain').replace(/\r\n?/g, '\n')
    if (text) {
      const html = e.clipboardData.getData('text/html')
      const marked = formatted.length ? withMarks(text, html) : text
      const article = formatted.length && isArticle() && !part && !readOnly && articleIn(html)
      if (article) {
        e.preventDefault()
        void pasteArticle(article, marked)
        return
      }
      if (marked === text || readOnly) return
      e.preventDefault()
      // As if typed, so the browser's own undo takes it back.
      document.execCommand('insertText', false, marked)
      return
    }
    if (!e.clipboardData.files.length) return
    e.preventDefault()
    void onFiles(e.clipboardData.files, part)
  }
  const people = (part: number, channels: React.ComponentProps<typeof People>['channels']) =>
    name?.part === part &&
    // Still there: another tab, or a post moved, shows other words in the box.
    (part ? thread[part - 1] : curText).slice(name.start, name.end) === name.sign + name.words &&
    !story &&
    (name.sign === '#' ? (
      <Hashtags at={name} channels={channels} onDone={() => setName(null)} />
    ) : (
      <People key={tab} at={name} channels={channels} onDone={() => setName(null)} />
    ))
  /** So many pictures the post has room for, on the channel that takes the most. */
  const roomFor = (part: number) => {
    const most = (tabC ? [tabC] : selC).map((c) => c.media.maxImages)
    const has = shown.filter((m) => (m.part ?? 0) === part && !(tabC && m.skip?.includes(tabC.id)))
    return Math.max(1, Math.min(MOST_PHOTOS, Math.max(0, ...most)) - has.length)
  }
  const library = libFor !== null && (
    <Library
      but={media}
      onPick={(m) => add([m], libFor)}
      onLink={(link) => fromLink(link, (r) => add(r, libFor))}
      busy={fetching}
      onDraw={(libFor ? thread[libFor - 1] : curText).trim() ? () => setDrawing(libFor) : undefined}
    />
  )
  /** The words as they were before an AI agent changed them. */
  const before = post?.before
  const isAsBefore =
    text === before?.text &&
    sameWords(thread, before.thread) &&
    sameWords(ov, before.overrides) &&
    (o.fc || null) === before.firstComment
  const putWords = (w: Omit<NonNullable<typeof before>, 'by'>) => {
    setText(w.text)
    setThread(w.thread)
    setOv(w.overrides)
    set({ fc: w.firstComment })
    // Files of a thread post that is not there any more go to the last one.
    setMedia(media.map((m) => ({ ...m, part: Math.min(m.part ?? 0, w.thread.length) })))
  }
  const setCur = (v: string) => (tab === 'all' ? setText(v) : setOv({ ...ov, [tab]: v }))
  const placed = placesIn(curText)
  /** Where a photo can stand between the words. */
  const places = !story &&
    (tabC ? [tabC] : selC).some((c) => pageOn(c.look) === 'article') && {
      has: placed,
      put: (n: number) => {
        if (placed.has(n)) return setCur(movePlaces(curText, (x) => (x === n ? undefined : x)))
        const box = document.querySelector<HTMLTextAreaElement>('#cm-text')!
        // After the line with the cursor. A box never clicked has it at the start: at the end then.
        const at = box.selectionEnd || curText.length
        const end = (curText + '\n').indexOf('\n', at)
        box.focus()
        box.setSelectionRange(end, end)
        // As if typed, so the browser's own undo takes it back.
        document.execCommand('insertText', false, `${curText.trim() ? '\n\n' : ''}[photo ${n}]`)
      },
    }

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
  // A post of yours that this one links to: each channel gets its link there.
  const quotes = story ? undefined : [text, ...Object.values(ov)].flatMap(quotedIn)[0]
  const quoted = useQuery({
    ...orpc.posts.get.queryOptions({ input: { id: quotes ?? '' } }),
    enabled: !!quotes && !out,
    retry: false,
  }).data
  const emailed = selC
    .filter((c) => c.look === 'listmonk' || c.look === 'buttondown')
    .map((c) => c.account?.name ?? c.name)
  // A video or an article is told of on the other channels.
  const quoters = usable.filter((c) => !pageOn(c.look)).map((c) => c.id)
  const on = (id: string) => !!post?.channels.includes(id)
  /** Only a page: nothing on the other channels to quote. */
  const toldOf = !quoters.some(on)
  const looks = (id: string) => state.channels.find((c) => c.id === id)?.look
  const quoting = (c: { id: string }, words: string) =>
    quoted && quoteOn(c.id, words, quoted, looks)
  const unlinked = selC.filter((c) => quoting(c, '')?.link === null)
  const toPage = selC.filter((c) => quoting(c, '')?.page)
  const wordsOn = (id: string) => newWords?.[id] ?? ov[id] ?? text
  const looked = every ? selC : pvOn ? [pvOn] : []
  /** What a channel's followers get: its own words, and only the options it takes. */
  const previewOn = (chan: (typeof chans)[number]) => {
    const c = asSent(chan, o)
    const words = wordsOn(c.id)
    const got = gets(c)
    const quote = quoting(c, words)
    const sentThere = post?.targets.find((t) => t.channelId === c.id && t.status === 'published')
    const shownAs = (look: string, words: string) => {
      // A link that is counted shows the page it leads to: its code comes when it is sent.
      if (!sentThere) return fromChannel(words, look, { ...state.general, linksVia: null })
      const own = whenSent(sentThere)
      // New words may name someone else.
      if (newWords) own.people = namedIn([words], state.general.people, own.people)
      return fromChannel(words, look, own)
    }
    return (
      <Tagged.Provider value={companiesIn(namedIn([words], state.general.people), c.companies)}>
        <Preview
          c={c}
          tz={tz}
          cards={canDraft && !(c.noCard && o.noCard)}
          parts={textFor(c.threads, quote?.words ?? words, got.thread).map((x) =>
            shownAs(c.look, x),
          )}
          firstComment={
            c.firstComment && o.fc && !(post && lacksComment(post, c))
              ? shownAs(chan.look, o.fc)
              : null
          }
          story={story}
          storyText={c.storyText && o.storyText}
          carousel={o.carousel}
          collaborators={c.collaborators ? invited : []}
          tags={c.tags ? tagged : []}
          music={c.music ? music : c.sound ? sound : null}
          topic={c.topic ? o.topic : null}
          background={c.background ? o.background : null}
          textAbove={c.textAbove && o.textAbove}
          commentPrompt={c.commentPrompt && o.commentPrompt}
          button={c.button ? o.button : null}
          event={c.event ? o.event : null}
          summary={c.summary ? o.summary : null}
          warning={c.warning ? o.warning?.trim() : undefined}
          sensitive={c.sensitive && !!o.sensitive}
          poll={
            sent.poll && c.poll
              ? {
                  ...sent.poll,
                  ...(c.poll.question &&
                    askFor(
                      c.threads,
                      shownAs(c.look, words),
                      got.thread.map((t) => shownAs(c.look, t)),
                    )),
                  out: sentThere && {
                    id: post!.id,
                    channel: c.id,
                    since: new Date(sentThere.publishedAt ?? post!.publishedAt ?? 0),
                    votes: c.poll.votes,
                  },
                }
              : null
          }
          quoted={
            quoted && quote?.shows
              ? {
                  text: quoted.overrides[c.id] ?? quoted.text,
                  image: quoted.media[0] && url(thumbOf(quoted.media[0])),
                }
              : null
          }
          media={got.files}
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
      </Tagged.Provider>
    )
  }
  // Many of them take a slow phone a while: each letter shows first.
  const stack = React.useDeferredValue(
    every &&
      selC.map((c) => (
        <div key={c.id}>
          <div className="pv-on">
            <Tile id={c.platform} short={c.short} size="sm" title={c.name} /> {c.name}
          </div>
          {previewOn(c)}
        </div>
      )),
  )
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
          {(kept || other) && !readOnly && (
            <p className="fhelp" role="status">
              {kept &&
                'This post was changed meanwhile. What you changed is still here: look it over, then save. '}
              {other && (
                <>
                  {other.saved ? 'This is your text, not saved yet.' : 'This is the saved text.'}{' '}
                  <button type="button" className="lnk" onClick={swap}>
                    {other.saved ? 'Show the saved one' : 'Show yours'}
                  </button>
                </>
              )}
            </p>
          )}
          {post && (
            <PostState
              post={post}
              tz={tz}
              busy={held}
              run={run}
              retry={retry}
              del={del}
              onAnswer={() => setAnsweringNow(true)}
              onClose={onClose}
            />
          )}
          {post && canWrite && (
            <Remarks
              all={askedOf(post)}
              tz={tz}
              text={post.text}
              written={text}
              onUse={
                readOnly
                  ? undefined
                  : (words) => {
                      setTab('all')
                      setText(words)
                      toast('Their text is in the post. Save it to keep it.')
                    }
              }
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
          {commenting && (
            <Comment
              post={post!}
              busy={busy}
              setBusy={setBusy}
              onDone={onClose}
              onCancel={() => setCommenting(false)}
            />
          )}
          {answeringNow && (
            <AutoAnswer
              post={post!}
              busy={busy}
              setBusy={setBusy}
              onClose={() => setAnsweringNow(false)}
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
                      {fixWord(broken[0])} {broken[0].name}
                    </button>
                  )}
                </p>
              )}
            </div>
          )}
          <div className="cm-sec">
            <div className="editor">
              {tabs && !(noMain && selC.length === 1) && (
                <div className="ctabs">
                  {!noMain && (
                    <button
                      type="button"
                      className={tab === 'all' ? 'ctab ctab-on' : 'ctab'}
                      aria-pressed={tab === 'all'}
                      onClick={() => setTab('all')}
                    >
                      All channels
                    </button>
                  )}
                  {selC.map((c) => (
                    <button
                      key={c.id}
                      ref={tab === c.id ? inView : undefined}
                      type="button"
                      title={accountName(c)}
                      className={tab === c.id ? 'ctab ctab-on' : 'ctab'}
                      aria-pressed={tab === c.id}
                      onClick={() => {
                        setTab(c.id)
                        setPv(c.id)
                      }}
                    >
                      <Tile id={c.platform} short={c.short} size="xs" title={c.name} />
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
              {!readOnly && !story && googleDoc(curText) && (
                <button
                  type="button"
                  className="btn sm from-doc"
                  disabled={bringing}
                  onClick={() => bring(bringDoc)}
                >
                  Bring in the words of this Google Doc
                </button>
              )}
              <PostFiles
                files={shown.filter((m) => !m.part)}
                setFiles={(change) => arrange(0, change)}
                places={places || undefined}
                channels={selC}
                only={only}
                story={story}
                readOnly={readOnly}
              />
              {libFor === 0 && library}
              {savedOpen && !readOnly && (
                <SavedTexts into={box} onDone={() => setSavedOpen(false)} />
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
                  {formatted.length > 0 && (
                    <Formats
                      into={box}
                      buttons={formatted.some((c) => !NO_BUTTONS.includes(c.look))}
                    />
                  )}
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
                  {limitC && (
                    <span className="ed-count">
                      <span className="muted small">{limitC.name} limit</span>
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
                        <span>{rem}</span>
                      </span>
                    </span>
                  )}
                </div>
              )}
            </div>
            {!readOnly && !post && !story && (
              <Pasted
                text={media.length || thread.length ? '' : text}
                channels={usable}
                canThread={canThread}
                canSwipe={selC.some((c) => c.media.maxImages > 1)}
                onPut={putPasted}
                onSlides={setDeck}
                onPlan={(cells) =>
                  compose({
                    plan: { text: cells, channels: sel, unsent: fresh ? null : readUnsent(null) },
                  })
                }
              />
            )}
            <p className="muted small">
              {story
                ? told
                  ? 'Instagram shows this text on the story.'
                  : 'A story shows only its photos and videos. This text stays in Wingpost, as a note.'
                : tab !== 'all'
                  ? readOnly
                    ? ''
                    : `What you write or add here goes only to ${tabC?.name}.`
                  : mainC.length === dueC.length
                    ? dueC.length > 1
                      ? 'Goes to every channel.'
                      : ''
                    : mainC.length
                      ? `Goes to ${names(mainC)}. The others have their own version.`
                      : selC.some((c) => ov[c.id] === undefined)
                        ? `This text is out already. ${names(dueC)} ${dueC.length > 1 ? 'have their' : 'has its'} own version.`
                        : 'Every channel has its own version, so this text is not sent.'}
              {!readOnly && !story && tab !== 'all' && ov[tab] !== undefined && (
                <>
                  {' '}
                  <button
                    type="button"
                    className="lnk"
                    onClick={() => {
                      const { [tab]: own, ...rest } = ov
                      setOv(rest)
                      undo(`${tabC?.name} gets the main text`, () =>
                        setOv((ov) => ({ ...ov, [tab]: own })),
                      )
                    }}
                  >
                    Use main text
                  </button>
                </>
              )}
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
                  ` Turn on notifications in Settings › Notifications, or nothing tells you when to post on ${names(byHand)}.`}
              </strong>
            </p>
            {!readOnly &&
              [
                ...new Set(
                  [...looked.flatMap((c) => [wordsOn(c.id), ...gets(c).thread]), o.fc].flatMap(
                    (t) => firstLink(t ?? '') ?? [],
                  ),
                ),
              ].map((l) => <NoPage key={l} link={l} />)}
            {!readOnly && !story && !o.ping && loud.length > 0 && (
              <p className="fhelp" role="status">
                On Discord, @everyone and @here notify nobody unless you say so.{' '}
                <button type="button" className="lnk" onClick={() => setO({ ...o, ping: true })}>
                  Notify the server
                </button>
              </p>
            )}
            {!readOnly &&
              plainOn.length > 0 &&
              !story &&
              allWords.some((x) => hasMarkdown(x) || hasQuote(x)) && (
                <p className="fhelp" role="status">
                  {formatOn.length > 0 &&
                    `Bold, italics, quotes${buttonsOn.length === formatOn.length ? ', buttons' : ''} and links in words show on ${names(formatOn)}. `}
                  {buttonsOn.length > 0 &&
                    buttonsOn.length < formatOn.length &&
                    `Buttons show on ${names(buttonsOn)}. `}
                  {formatOn.length && plainOn.length > 3
                    ? 'The rest get'
                    : `${names(plainOn)} get${plainOn.length > 1 ? '' : 's'}`}{' '}
                  the words without the marks
                  {allWords.some(hasQuote) && ', a quote with its >'}.
                </p>
              )}
            {!readOnly && emailed.length > 0 && (
              <p className="fhelp">
                Goes to everyone on {andList(emailed)} by email, which cannot be taken back.
              </p>
            )}
            {!readOnly && allWords.some(hasDrawn) && (
              <p className="fhelp" role="status">
                Screen readers leave out letters drawn like 𝗯𝗼𝗹𝗱 or 𝒊𝒕𝒂𝒍𝒊𝒄, or spell them one by
                one.{' '}
                <button
                  type="button"
                  className="lnk"
                  onClick={() => {
                    const now = { text, thread, overrides: ov, firstComment: o.fc }
                    putWords({
                      text: undrawn(text),
                      thread: thread.map(undrawn),
                      overrides: Object.fromEntries(
                        Object.entries(ov).map(([id, words]) => [id, undrawn(words)]),
                      ),
                      firstComment: o.fc && undrawn(o.fc),
                    })
                    set({ repeatTexts: o.repeatTexts?.map(undrawn) })
                    undo('The letters are plain', () => {
                      putWords(now)
                      set({ repeatTexts: o.repeatTexts })
                    })
                    document.getElementById('cm-text')?.focus()
                  }}
                >
                  Use plain letters
                </button>
              </p>
            )}
            {!readOnly && before && !isAsBefore && (
              <p className="muted small">
                {before.by} changed these words.{' '}
                <button
                  type="button"
                  className="lnk"
                  onClick={() => {
                    const now = { text, thread, overrides: ov, firstComment: o.fc }
                    putWords(before)
                    undo('The words from before are back. Save to keep them', () => {
                      putWords(now)
                      setMedia(media)
                    })
                    document.getElementById('cm-text')?.focus()
                  }}
                >
                  Put back the words from before
                </button>
              </p>
            )}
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
                {toPage.length > 0 &&
                  ` It is not on ${names(toPage)}, so the link of its ${quoting(toPage[0], '')!.page} goes there.`}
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
                              // Its files go along.
                              const to = { [part]: part - 1, [part - 1]: part }
                              // Moved first: the focus brings its new place into view.
                              flushSync(() => {
                                setThread(thread.with(i, thread[i - 1]).with(i - 1, t))
                                const now = media
                                  .map((m) => ({ ...m, part: to[m.part ?? 0] ?? m.part }))
                                  .toSorted((a, b) => (a.part ?? 0) - (b.part ?? 0))
                                setMedia(now)
                                follow(media, now)
                                setLibFor(null)
                              })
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
                              const now = media
                                .filter((m) => m.part !== part)
                                .map((m) => (m.part! > part ? { ...m, part: m.part! - 1 } : m))
                              setMedia(now)
                              follow(media, now)
                              if (empty) return
                              const files = media.filter((m) => m.part === part)
                              undo(`Post ${n} removed`, () => {
                                const was = latest.current
                                const now = [
                                  ...was.filter((m) => (m.part ?? 0) < part),
                                  ...files,
                                  ...was
                                    .filter((m) => (m.part ?? 0) >= part)
                                    .map((m) => ({ ...m, part: m.part! + 1 })),
                                ]
                                setMedia(now)
                                follow(was, now)
                                setThread((all) => all.toSpliced(i, 0, t))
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
                        setFiles={(change) => arrange(part, change)}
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
              {!readOnly && tooLong && !thread.length && longFor.length > 0 && (
                <button
                  type="button"
                  className="btn sm"
                  onClick={() =>
                    turn(
                      options.find((x) => x.id === 'asArticle')!,
                      true,
                    )
                  }
                >
                  Make it an article on {names(longFor)}
                </button>
              )}
              {!readOnly && (
                <AddOptions
                  list={offered.filter((x) => near.includes(x.id))}
                  channels={selC}
                  onAdd={(x) => turn(x, true)}
                />
              )}
              {!readOnly && !more && rare.length > 0 && (
                <button type="button" className="btn sm" onClick={showMore}>
                  <Icon n="more" /> More options
                </button>
              )}
              {threadNote && <span className="muted small">{threadNote}</span>}
              {longOn.length > 0 && (
                <span className="muted small">
                  On {names(longOn)}, a press on the post opens the rest of the text.
                </span>
              )}
              {richOn.length > 0 && (
                <span className="muted small">
                  On {names(richOn)}, a text this long needs an app from June 2026 or later.
                </span>
              )}
            </div>
            {!readOnly && more && rare.length > 0 && (
              <AllOptions list={rare} channels={selC} onAdd={(x) => turn(x, true)} />
            )}
            {/* Always there, so that a screen reader says what comes in. */}
            {!readOnly && (
              <div role="status">
                {left && !isOffered && (
                  <p className="muted small link-cost">
                    “{cut(left, 80)}” is still in it. Replace it or take it out.
                  </p>
                )}
                {same && !blank(now) && (
                  <p className="muted small link-cost">
                    X does not allow the same post on several accounts, and may suspend them.{' '}
                    <button type="button" className="link" onClick={() => writeOwn(same)}>
                      Write other words for {same.name}
                    </button>
                  </p>
                )}
                {google && contacts.length > 0 && (
                  <p className="muted small link-cost">
                    {google.name} may take down a post with {andList(contacts)}.{' '}
                    {contacts[0] === 'a phone number' &&
                      'To show your number, pick “Call now” under “Button on Google”. '}
                    {tabs && tab !== google.id && (
                      <button type="button" className="link" onClick={() => writeOwn(google)}>
                        Write other words for {google.name}
                      </button>
                    )}
                  </p>
                )}
                {costly && (
                  <p className="muted small link-cost">
                    {costly.linkCost}{' '}
                    {tabs && tab !== costly.id && linksOnX(ov[costly.id] ?? text) && (
                      <button type="button" className="link" onClick={() => writeOwn(costly)}>
                        Write {costly.name} without it
                      </button>
                    )}
                  </p>
                )}
              </div>
            )}
          </div>
          <PostOptions
            id={post?.id}
            // What PostState or SentLabels shows of a post that is out.
            options={options.filter(
              (x) =>
                !(out && canWrite && x.id === 'labels') &&
                !(
                  post?.status === 'published' &&
                  ['repost', 'pin', 'removeAfter', 'likedComment', 'wordAnswer'].includes(x.id)
                ),
            )}
            o={o}
            set={set}
            off={(x) => turn(x, false)}
            channels={selC}
            readOnly={readOnly}
            out={wasOut}
            partOut={partOut}
            seen={seen}
            silent={!media.some((m) => m.kind === 'video')}
          />
          {post && out && canWrite && <SentLabels post={post} />}
          {!readOnly && (
            <When
              date={date}
              setDate={setDate}
              time={time}
              setTime={setTime}
              when={when}
              // One tried again keeps to its usual time, unless it is given another.
              usual={(when === post?.scheduledAt && post?.repeatFrom) || when}
              o={o}
              set={set}
              text={text}
              ov={ov}
              channels={selC}
              tz={tz}
            >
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
              {own.length > 0 && !partOut && (
                <p className="muted small">
                  <button type="button" className="link" disabled={held} onClick={saveApart}>
                    Each channel at its own next time
                  </button>
                  : {own.slice(0, OWN).map(ownTime).join('; ')}
                  {own.length > OWN && `; and ${own.length - OWN} more`}.
                </p>
              )}
            </When>
          )}
          {deck && (
            <TextPicture
              texts={deck.slides}
              most={roomFor(0)}
              story={false}
              onDone={(made) => {
                add(made)
                // The words beside them stay.
                setText(deck.rest)
              }}
              onClose={() => setDeck(null)}
            />
          )}
          {drawing !== null && (
            <TextPicture
              texts={drawing ? [thread[drawing - 1]] : [curText, ...sentThread]}
              most={roomFor(drawing)}
              story={story}
              onDone={(made) => add(made, drawing)}
              onClose={() => setDrawing(null)}
            />
          )}
          <WhatIsWrong
            err={err}
            problems={readOnly ? [] : problems}
            due={readOnly || blank(now) ? [] : dueC}
            cannot={problems.length ? (check.data?.leaveOut ?? []) : []}
            copies={readOnly || !sel.length ? [] : (check.data?.copies ?? [])}
            story={story}
            carousel={o.carousel}
            textOn={(id) => ov[id] || text}
            thread={sentThread}
            media={shown}
            setMedia={setMedia}
            sel={sel}
            postTo={postTo}
          />
        </div>
        <div className="cm-prev">
          <div className="cm-label">
            <span>Preview</span>
            <div className="pvtabs">
              {selC.length > 1 && (
                <button
                  type="button"
                  className={every ? 'pvt pvt-all pvt-on' : 'pvt pvt-all'}
                  aria-pressed={every}
                  aria-label="All previews"
                  onClick={() => showEvery(!every)}
                >
                  All
                </button>
              )}
              {selC.map((c) => (
                <button
                  key={c.id}
                  type="button"
                  className={!every && pvId === c.id ? 'pvt pvt-on' : 'pvt'}
                  aria-pressed={!every && pvId === c.id}
                  aria-label={`Preview on ${c.name}`}
                  onClick={() => {
                    setPv(c.id)
                    showEvery(false)
                  }}
                >
                  <Tile id={c.platform} short={c.short} size="xs" />
                </button>
              ))}
            </div>
          </div>
          {every ? (
            stack
          ) : pvOn ? (
            previewOn(pvOn)
          ) : (
            <div className="pv-empty">
              {wasOut ? 'Its channel was removed.' : 'Pick a channel to see a preview.'}
            </div>
          )}
          {/* Once it is out, it has links of its own: only one shared before still shows. */}
          {post &&
            canWrite &&
            post.status !== 'deleting' &&
            (!!post.sharedAt || post.status !== 'published') && (
              <SharePreview post={post} tz={tz} />
            )}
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
        {post && canWrite && !changing && !!commentable(post, state.channels).length && (
          <button type="button" className="ghost" onClick={() => setCommenting(true)}>
            <Icon n="inbox" /> Add a comment
          </button>
        )}
        {post && canWrite && !changing && canReword(post, state.channels) && (
          <button type="button" className="ghost" onClick={() => setNewWords({})}>
            <Icon n="edit" /> Edit text
          </button>
        )}
        {post &&
          canWrite &&
          !changing &&
          !post.wordAnswer &&
          !!answering(post, state.channels).length && (
            <button type="button" className="ghost" onClick={() => setAnsweringNow(true)}>
              <Icon n="inbox" /> Auto-answer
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
            title={
              toldOf
                ? 'A new post with a link to this one, for your other channels'
                : 'A new post with a link to this one, right on each channel'
            }
            disabled={held}
            onClick={() =>
              compose({
                quote: post.id,
                channels: toldOf ? quoters : quoters.filter(on),
                // With an article or video, or the day after a post, when it is not out yet.
                ...(z0 && !out && (toldOf ? z0 : { date: addDays(z0.date, 1) })),
              })
            }
          >
            <Icon n="reply" /> {toldOf ? 'Share its link' : 'Quote'}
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
                {planned ? 'To drafts' : 'Save draft'}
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
                  {planned ? (
                    'Save'
                  ) : (
                    <>
                      <Icon n="clock" /> Schedule{when && ` for ${whenInText(when, tz)}`}
                    </>
                  )}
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
