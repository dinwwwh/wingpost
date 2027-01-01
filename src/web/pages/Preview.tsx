// The composer's preview: the post the way each platform shows it, close enough to judge how it
// reads (wrapping, "See more", photo grids, link cards, replies and comments), in Wingpost's look.
import { useQuery } from '@tanstack/react-query'
import * as React from 'react'

import { type Background, BACKGROUNDS } from '../../app/backgrounds'
import { MATRIX_NAME, NO_LINKS } from '../../app/from-channel'
import { type Button, buttonsOf, FORMATS, NO_BUTTONS, type Style, styled } from '../../app/markdown'
import { placed } from '../../app/photo-places'
import { byCompany, type Company } from '../../app/platforms/companies'
import {
  BARE_LINK,
  BSKY_POST,
  BSKY_TAG,
  CASHTAG,
  countFor,
  cut as cutTo,
  filesPerPart,
  firstLink,
  graphemes,
  LINK_RE,
  linkApart,
  longWords,
  mastodonPost,
  misskeyNote,
  peertubeWords,
  pinWords,
  PLAIN,
  shownLink,
  tiktokWords,
  tumblrWords,
  TURNS,
  warningLength,
  wordsOn,
  X_CASHTAG,
  youtubeWords,
} from '../../app/platforms/count'
import type { LinkCard as Card } from '../../app/platforms/link-card'
import {
  type Button as Goes,
  BUTTON_NAMES,
  type Music,
  pickMedia,
  type Poll,
  type PostEvent,
  tagSpots,
} from '../../app/platforms/types'
import { pageOn } from '../../app/quotes'
import type { SHOWN } from '../../app/services/share'
import {
  accountName,
  clock,
  dateText,
  errMsg,
  initial,
  orpc,
  shortDate,
  type State,
  thumbOf,
  today,
  url,
  zoned,
} from '../lib'
import { Icon, useSettled } from '../ui'
import { PickCover } from './Media'
import { songOf } from './MusicPicker'
import { days } from './PollFields'
import { Subtitles } from './Subtitles'

/** Platforms that link an address typed without https:// ("wingpost.app/docs"). */
const LINKS_BARE = ['x', 'bluesky', 'threads', 'facebook', 'telegram']

/** What the preview knows of a channel: no more, as people without a sign-in may see it (`Shared`). */
type Chan = Pick<State['channels'][number], (typeof SHOWN)[number]>
type PvMedia = {
  id: string
  /** Its number among the files of the post, from 1. */
  n?: number
  kind: string
  alt: string
  /** Not told to a client. */
  name?: string
  path?: string
  width: number | null
  height: number | null
  cover?: number | null
  coverPhoto?: Date | null
  subtitlesIn?: string | null
  /** The post of the thread it goes with (0: the first). */
  part?: number
}

/** The companies tagged in the post shown, but not in its comments. */
const NOBODY: Company[] = []
export const Tagged = React.createContext(NOBODY)
export function Preview({
  c,
  parts,
  article,
  firstComment,
  media,
  story,
  storyText = false,
  carousel,
  collaborators,
  tags,
  music,
  topic,
  background,
  textAbove,
  commentPrompt,
  button,
  event,
  summary,
  warning,
  sensitive = false,
  poll,
  quoted,
  at,
  tz,
  cards,
  onVideo,
}: {
  c: Chan
  tz: string
  /** Shows what a link leads to: the server reads that for those who may write drafts. */
  cards: boolean
  /** The post, then its thread posts (one joined part where the channel has no threads). */
  parts: string[]
  /** The post as the article it becomes, where the server cannot be asked for it. */
  article?: string
  firstComment: string | null
  media: PvMedia[]
  story: boolean
  /** The story shows the text too. */
  storyText?: boolean
  /** Several photos go out as pages to swipe through, where the channel has that. */
  carousel: boolean
  /** The accounts invited to share it. */
  collaborators: string[]
  /** The people tagged on its first photo or video. */
  tags: string[]
  /** The song on its video. */
  music: Music | null
  /** The topic it is listed under, as typed. */
  topic: string | null
  /** The colour the words stand on. */
  background: Background | null
  /** Telegram and Tumblr: the text goes above the files. */
  textAbove?: boolean
  commentPrompt?: boolean
  button?: Goes | null
  event?: PostEvent | null
  /** What an article says it is about. */
  summary?: string | null
  /** Shown in place of the post until it is opened. */
  warning?: string
  /** Its photos and videos are covered until they are opened. */
  sensitive?: boolean
  /** Its poll. `rest` is the text without the question, where the channel shows that on its own. */
  poll: Asked | null
  quoted?: Quote | null
  at: Date
  /** The cover or subtitles of a video were changed; not given where they cannot be. */
  onVideo?: (id: string, now: Pick<PvMedia, 'cover' | 'coverPhoto' | 'subtitlesIn'>) => void
}) {
  // Each post of a thread shows its own files, where the platform has that.
  const filesOn = (part: number) =>
    pickMedia(
      filesPerPart(c.threads) ? media.filter((m) => (m.part ?? 0) === part) : media,
      c.media,
    )
  const files = story ? media : filesOn(0)
  const video = React.useRef<HTMLVideoElement>(null)
  const bare = LINKS_BARE.includes(c.look)
  const long =
    c.longText && !files.length && !poll && !warning && parts.length < 2
      ? longWords(parts[0] ?? '')
      : null
  // A button's link gets no card.
  const words =
    FORMATS.includes(c.look) && !NO_BUTTONS.includes(c.look)
      ? buttonsOf(parts[0] ?? '').text
      : (long?.words ?? parts[0] ?? '')
  const first = firstLink(words, bare)
  // A card shows where there are no files, and also beside them on Discord, for a quoted post on
  // Bluesky, Mastodon and Misskey, and under Telegram text too long for a caption (sent as its own message). Instagram
  // links nothing in a caption.
  const host = c.account?.handle?.split('@').at(-1) ?? ''
  const own =
    c.look === 'discord' ||
    (c.look === 'bluesky' && BSKY_POST.test(first ?? '')) ||
    (c.look === 'mastodon' && mastodonPost(first, host)) ||
    (c.look === 'misskey' && misskeyNote(first, host)) ||
    (c.look === 'telegram' && (parts[0] ?? '').length > (c.media.caption ?? Infinity))
  // A rich message has none, nor has an article.
  const rich =
    pageOn(c.look) === 'article' || (c.look === 'telegram' && countFor(c.look, words) > PLAIN)
  // Nor what a content warning covers.
  const covers = !!warning && (c.threads !== 'replies' || c.look === 'threads')
  const photoFirst = c.look === 'instagram' || c.look === 'pixelfed'
  const link =
    story || poll || covers || background || rich || (files.length && !own) || c.media.needed
      ? undefined
      : first
  // A post of yours it links to shows as a quote. Beside files, only Threads, Bluesky, Mastodon and Misskey have that.
  const quote =
    !story && !poll && !covers && (!files.length || BESIDE_FILES.includes(c.look)) ? quoted : null
  // Link cards are read by the server, which needs a Draft session.
  const read = useLinkCard(quote ? undefined : link, cards)
  // LinkedIn shows a link card only with a title.
  const card = c.look === 'linkedin' && read && !read.title ? null : read
  const p: Look = {
    rest: long?.rest,
    bare,
    cards,
    id: c.look,
    name: accountName(c),
    handle: c.account?.handle ?? '',
    picture: c.picture,
    place: c.look === 'facebook' && files.some((m) => m.kind === 'video') ? null : c.place,
    topic: topic?.replace(/^[\s#]+/, ''),
    background: files.length ? undefined : (background ?? undefined),
    stamp: stamp(c.look, at, tz),
    files,
    later: filesPerPart(c.threads) ? parts.slice(1).map((_, i) => filesOn(i + 1)) : [],
    card,
    quote: QUOTES.includes(c.look) ? quote : null,
    caption: c.media.caption,
    pages: carousel && c.carousel && files.every((m) => m.kind === 'image'),
    poll: poll && { ...poll, ownEnd: c.poll?.ownEnd },
    video,
  }
  if (story) return <Story p={p} tags={tags} text={storyText ? parts[0] : ''} />
  // The post, its thread posts, then the first comment: each layout shows them its own way.
  const all = [
    poll?.rest ?? long?.words ?? parts[0] ?? '',
    ...parts.slice(1),
    ...(firstComment?.trim() ? [firstComment] : []),
  ]
  return (
    <>
      {c.look === 'tiktok' ? (
        <TikTok p={p} text={all[0]} music={music} />
      ) : (
        <div className={`pv pv-p-${c.look}${sensitive ? ' pv-blur' : ''}`}>
          {c.threads === 'replies' && <Feed p={p} parts={all} warning={warning} />}
          {c.threads === 'comments' && <CardPost p={p} parts={all} />}
          {c.threads === 'messages' && <Discord p={p} parts={all} warning={warning} />}
          {photoFirst ? (
            <Instagram
              p={p}
              parts={all}
              others={collaborators}
              tags={tags}
              music={music}
              warning={warning}
              prompt={commentPrompt}
            />
          ) : c.look === 'pinterest' ? (
            <Pin p={p} text={all[0]} />
          ) : c.look === 'google' ? (
            <Google p={p} text={all[0]} button={button} event={event} />
          ) : c.look === 'youtube' ? (
            <Tube name="YouTube" p={p} parts={all} words={youtubeWords} />
          ) : c.look === 'peertube' ? (
            <Tube name="PeerTube" p={p} parts={all} words={peertubeWords} warning={warning} />
          ) : c.look === 'tumblr' ? (
            <Tumblr p={p} text={all[0]} above={textAbove} />
          ) : pageOn(c.look) === 'article' ? (
            <Article p={p} parts={all} html={article} summary={summary} />
          ) : (
            c.threads === false && (
              <Telegram p={p} parts={all} warning={warning} above={textAbove} />
            )
          )}
        </div>
      )}
      {files.length === 1 && files[0].kind === 'video' && onVideo && (
        <React.Fragment key={`${c.id}:${files[0].id}`}>
          {c.covers && (
            <PickCover m={files[0]} video={video} onSaved={(now) => onVideo(files[0].id, now)} />
          )}
          {c.subtitles && <Subtitles m={files[0]} onSaved={(now) => onVideo(files[0].id, now)} />}
        </React.Fragment>
      )}
    </>
  )
}

type Asked = Poll & {
  question?: string
  rest?: string
  ownEnd?: boolean
  /** The post it is out in, since when, and whether the platform tells the votes. */
  out?: { id: string; channel: string; since: Date; votes: boolean }
}

/** A post of yours that this one links to. */
type Quote = { text: string; image?: string }
const QUOTES = ['x', 'threads', 'linkedin', 'bluesky', 'mastodon', 'misskey']
const BESIDE_FILES = ['threads', 'bluesky', 'mastodon', 'misskey']

type Look = {
  id: string
  /** What opens with a press, where the text is longer than a post. */
  rest: string | undefined
  /** Links typed without https:// count. */
  bare: boolean
  /** Link cards can be read (a Draft session). */
  cards: boolean
  name: string
  handle: string
  picture: string | null
  /** The place the post says it is at. */
  place: string | null
  topic: string | undefined
  background: Background | undefined
  stamp: string
  files: PvMedia[]
  /** The files of the posts of the thread after the first. */
  later: PvMedia[][]
  card: Card | null | undefined
  quote: Quote | null | undefined
  caption?: number
  /** Its photos show as pages to swipe through. */
  pages: boolean
  poll: Asked | null
  /** The post's one video, to show a moment of. */
  video: React.Ref<HTMLVideoElement>
}

/** What a link leads to, once typing pauses on it: its card, or `missing` when there is no such page. */
function useLinked(link: string | undefined, enabled: boolean) {
  const [u, setU] = React.useState(link)
  React.useEffect(() => {
    const t = setTimeout(() => setU(link), 500)
    return () => clearTimeout(t)
  }, [link])
  const q = useQuery({
    ...orpc.posts.linkCard.queryOptions({ input: { url: u ?? '' } }),
    // Not yet while only "https://" is typed.
    enabled: enabled && !!u && u === link && URL.canParse(u),
    // A missing page is looked for again when the person comes back from putting it up.
    staleTime: ({ state }) => (state.data === 'missing' ? 0 : Infinity),
  })
  return enabled && link && u === link ? q.data : null
}
function useLinkCard(link: string | undefined, enabled: boolean) {
  const at = useLinked(link, enabled)
  return at === 'missing' ? null : at
}

/** Says so when there is no page at a link: mistyped, or not up yet. */
export function NoPage({ link }: { link: string }) {
  return useLinked(link, true) === 'missing' ? (
    <p className="fhelp" role="status">
      There is no page at {link.replace(/^https?:\/\//i, '')}. Check the link. If the page is still
      to come, a scheduled post waits for it for up to 10 minutes.
    </p>
  ) : null
}

/** When the post shows as sent: "now", "5m", "3h", "Nov 28"; a clock time in chats. */
function stamp(id: string, at: Date, tz: string) {
  const s = (Date.now() - at.getTime()) / 1000
  const z = zoned(at, tz)
  const time = clock(z.time)
  if (['telegram', 'slack', 'matrix', 'line', 'viber'].includes(id)) return time
  if (id === 'discord') return z.date === today(tz) ? `Today at ${time}` : `${z.date} ${time}`
  if (s < 60) return id === 'facebook' ? 'Just now' : 'now'
  if (s < 3600) return `${Math.floor(s / 60)}m`
  if (s < 86_400) return `${Math.floor(s / 3600)}h`
  return shortDate(at, tz)
}

// Text: links, #tags and @names stand out where the platform links them, as the platform reads them.
// A tag starts a word and has a letter ("#1" is not one); on X it may follow "(" too, LinkedIn takes
// "#2026", and Bluesky tags run to the next space. A name may follow "(" and does not end with the
// sentence's full stop; on Bluesky it is a whole handle ("@jay-graber.bsky.social").
const TAG = '#(?=[\\p{N}_]*[\\p{L}\\p{M}])[\\p{L}\\p{M}\\p{N}_]+'
const TAGS: Record<string, string> = {
  // Also the wide sign of a Japanese keyboard.
  x: `(?<![\\p{L}\\p{M}\\p{N}_&])${TAG.replace('#', '[#＃]')}|${X_CASHTAG.source}`,
  linkedin: '(?:^|(?<=\\s))#[\\p{L}\\p{M}\\p{N}_]+',
  bluesky: `(?:^|(?<=[\\s${TURNS}]))[#＃](?!\\uFE0F)(?=${BSKY_TAG}*(?![\\d\\p{P}])${BSKY_TAG})${BSKY_TAG}*(?!\\p{P})${BSKY_TAG}|${CASHTAG.source}`,
}
const NAMES: Record<string, string> = {
  bluesky: '@[a-zA-Z0-9.-]+\\.[a-zA-Z]{2,}',
  nostr: '@(?:npub|nprofile)1[0-9a-z]+',
  matrix: MATRIX_NAME,
}
const tokens = new Map<string, RegExp>()
const tokenFor = (id: string) => {
  let re = tokens.get(id)
  if (!re) {
    const tag = TAGS[id] ?? `(?:^|(?<=\\s))${TAG}`
    const name = NAMES[id] ?? '@[\\w.]*\\w(?:@[\\w.-]+\\.[a-z]{2,})?'
    re = new RegExp(
      `(${LINK_RE.source})|(${BARE_LINK.source})|(${tag})|((?:^|(?<=[\\s(${TURNS}]))${name})`,
      'giu',
    )
    tokens.set(id, re)
  }
  return re
}
function Rich({ id, text }: { id: string; text: string }) {
  const companies = React.useContext(Tagged)
  if (companies.length)
    return byCompany(text, companies).map((x, i) =>
      x.company ? (
        <span key={i} className="pv-link">
          {x.text}
        </span>
      ) : (
        <Plain key={i} id={id} text={x.text} />
      ),
    )
  if (!FORMATS.includes(id)) return <Plain id={id} text={text} />
  const { text: words, styles } = styled(text)
  const quotes = styles.filter((x) => x.is === 'quote')
  if (!quotes.length) return <Inline id={id} words={words} styles={styles} />
  const out: React.ReactNode[] = []
  const add = (at: number, end: number, quote = false) => {
    if (at >= end) return
    const its = styles.map((x) => ({ ...x, at: x.at - at }))
    const said = <Inline id={id} words={words.slice(at, end)} styles={its} />
    out.push(
      <span key={at} className={quote ? 'pv-quoted' : undefined}>
        {said}
      </span>,
    )
  }
  let last = 0
  // A quote is a block: the line break after it is its own (the one before it shows as nothing).
  for (const { at, length } of quotes) {
    add(last, at)
    add(at, at + length, true)
    last = at + length + 1
  }
  add(last, words.length)
  return out
}
function Inline({ id, words, styles }: { id: string; words: string; styles: Style[] }) {
  const ends = styles.flatMap((x) => [x.at, x.at + x.length])
  const cuts = [...new Set([0, ...ends, words.length])]
    .filter((x) => x >= 0 && x <= words.length)
    .toSorted((a, b) => a - b)
  return cuts.slice(0, -1).map((at, i) => {
    const on = styles.filter((x) => x.at <= at && at < x.at + x.length).map((x) => x.is)
    const said = words.slice(at, cuts[i + 1])
    let out = on.includes('link') ? (
      <span className="pv-link">{said}</span>
    ) : (
      <Plain id={id} text={said} />
    )
    if (on.includes('code') || on.includes('pre')) out = <code className="pv-code">{said}</code>
    if (on.includes('bold')) out = <b>{out}</b>
    if (on.includes('italic')) out = <i>{out}</i>
    return <React.Fragment key={at}>{out}</React.Fragment>
  })
}
function Plain({ id, text }: { id: string; text: string }) {
  const out: React.ReactNode[] = []
  let last = 0
  const tags = !['discord', 'google', 'slack', 'matrix', 'line', 'viber'].includes(id)
  const names = !['discord', 'facebook', 'google', 'linkedin', 'slack', 'line', 'viber'].includes(
    id,
  )
  const links = !NO_LINKS.includes(id) && !['google', 'pinterest'].includes(id)
  for (const m of text.matchAll(tokenFor(id))) {
    const [all, lnk, bare, tag, at] = m
    if ((lnk && !links) || (bare && !LINKS_BARE.includes(id)) || (tag && !tags) || (at && !names))
      continue
    out.push(text.slice(last, m.index))
    out.push(
      <span key={m.index} className="pv-link">
        {/* Nostr's apps show the person's name for their key. */}
        {lnk || bare
          ? shownLink(id, all)
          : at && id === 'nostr'
            ? `${all.slice(0, 11)}…${all.slice(-4)}`
            : all}
      </span>,
    )
    last = m.index + all.length
  }
  out.push(text.slice(last))
  return <>{out}</>
}

/** Text cut after `chars` characters with a button that shows the rest (X, Instagram). */
function Short({
  id,
  text,
  chars,
  more,
}: {
  id: string
  text: string
  chars: number
  more?: string
}) {
  const [open, setOpen] = React.useState(false)
  const long = !open && graphemes(text) > chars
  return (
    <>
      <Rich id={id} text={long ? `${cutTo(text, chars).trimEnd()}…` : text} />
      {long && (
        <>
          {' '}
          <button type="button" className="pv-more-btn" onClick={() => setOpen(true)}>
            {more}
          </button>
        </>
      )}
    </>
  )
}

/** Text cut after a few lines, with the platform's "See more" to open it. */
function Clamp({
  id,
  text,
  lines,
  chars,
  more,
  className = 'pv-text',
  main,
}: {
  id: string
  text: string
  lines?: number
  /** Cut after this many characters instead of lines. */
  chars?: number
  more?: string
  className?: string
  /** The post itself: says where it will appear while there is no text yet. */
  main?: boolean
}) {
  const ref = React.useRef<HTMLDivElement>(null)
  const [open, setOpen] = React.useState(false)
  const [cut, setCut] = React.useState(false)
  React.useLayoutEffect(() => {
    const el = ref.current
    if (el && lines && !open) setCut(el.scrollHeight > el.clientHeight + 1)
  }, [text, lines, open])
  if (!text.trim())
    return main ? <div className="pv-text muted">Your post appears here.</div> : null
  if (chars)
    return (
      <div className={className}>
        <Short id={id} text={text} chars={chars} more={more} />
      </div>
    )
  return (
    <div className="pv-clamp">
      <div ref={ref} className={lines && !open ? `${className} pv-cut${lines}` : className}>
        <Rich id={id} text={text} />
      </div>
      {cut && !open && (
        <button type="button" className="pv-more-btn" onClick={() => setOpen(true)}>
          {more}
        </button>
      )}
    </div>
  )
}

/** The account's profile picture, else its first letter. */
const Av = ({ p, size }: { p: Look; size?: 32 | 48 }) => (
  <span className={size ? `pv-av pv-av-${size}` : 'pv-av'} aria-hidden="true">
    {p.picture ? <img src={url(p.picture)} alt="" /> : p.name.trim() ? initial(p.name) : 'W'}
  </span>
)

/** The photos or video, else the poll, the link card or the quoted post. */
const Attached = ({ p }: { p: Look }) => (
  <>
    <Gallery p={p} />
    {p.poll && <PollCard poll={p.poll} />}
    {p.card && <LinkCard id={p.id} card={p.card} />}
    {p.quote && (
      <div className="pvc">
        <div className="pvc-body">
          <span className="pvc-title">{p.name}</span>
          <span className="pvc-desc">{p.quote.text}</span>
        </div>
        {p.quote.image && (
          // A video may have no picture.
          <img
            key={p.quote.image}
            className="pvc-img"
            src={p.quote.image}
            alt=""
            onError={(e) => (e.currentTarget.style.display = 'none')}
          />
        )}
      </div>
    )}
  </>
)

/** The poll: before anyone has voted, or, once it is out, as it stands. */
function PollCard({ poll }: { poll: Asked }) {
  const { out, ownEnd } = poll
  const read = useQuery({
    ...orpc.posts.votes.queryOptions({ input: { id: out?.id ?? '', channel: out?.channel ?? '' } }),
    enabled: !!out?.votes,
    // X bills each read.
    staleTime: 5 * 60_000,
    retry: false,
  })
  const votes = read.data
  const left = out
    ? Math.ceil(poll.days - (Date.now() - out.since.getTime()) / 86400_000)
    : poll.days
  const ends = ownEnd ? '' : left > 0 ? ` · ${days(left)} left` : ' · ended'
  return (
    <div className="pv-poll">
      {poll.question && <b>{poll.question}</b>}
      {poll.options.map((o, i) => (
        <span key={i} className="pv-answer">
          {votes && (
            <span className="pv-share" style={{ width: `${(votes.shares[i] ?? 0) * 100}%` }} />
          )}
          <span className="grow">{o}</span>
          {votes && <b>{Math.round((votes.shares[i] ?? 0) * 100)}%</b>}
        </span>
      ))}
      <span className="muted small" role={out ? 'status' : undefined}>
        {!out || votes
          ? `${(votes?.total ?? 0).toLocaleString('en-US')} ${votes?.total === 1 ? 'vote' : 'votes'}${ends}`
          : !out.votes
            ? 'The votes show only on the platform.'
            : read.error
              ? errMsg(read.error)
              : 'Reading the votes…'}
      </span>
    </div>
  )
}

/** Thread post `i`'s own files, else its link card (Discord shows both). `covered`: no card. */
function PartAttached({
  p,
  i,
  text,
  covered,
}: {
  p: Look
  i: number
  text: string
  covered?: boolean
}) {
  const files = p.later[i - 1] ?? []
  const alone = !covered && (!files.length || p.id === 'discord')
  const card = useLinkCard(alone ? firstLink(text, p.bare) : undefined, p.cards)
  return (
    <>
      <Gallery p={{ ...p, files, pages: false, video: null }} />
      {card && <LinkCard id={p.id} card={card} />}
    </>
  )
}

// Photo grids. Rows top to bottom; `cols` lays columns side by side instead (one tall, two stacked).
/** `ratio` names the grid's shape: r169 is 16:9, r2 is 2:1, r15 is 3:2, r1 square, r075 is 3:4. */
type Grid = { cols?: boolean; groups: number[][]; ratio: string; more: number }
const range = (a: number, n: number) => Array.from({ length: n }, (_, i) => a + i)
/** Rows of three from the bottom up, the rest on top: Discord and Telegram albums. */
function threes(n: number) {
  const top = n % 3 || (n > 3 ? 0 : 3)
  const rows = top ? [range(0, top)] : []
  for (let i = top; i < n; i += 3) rows.push(range(i, 3))
  return rows
}
function grid(id: string, n: number): Grid {
  const wide = id === 'facebook' || id === 'linkedin'
  if (wide) {
    const shown = id === 'linkedin' ? Math.min(n, 4) : Math.min(n, 5)
    const rows =
      shown === 2
        ? [[0, 1]]
        : shown === 3
          ? [[0], [1, 2]]
          : shown === 4
            ? id === 'linkedin'
              ? [[0], [1, 2, 3]]
              : [
                  [0, 1],
                  [2, 3],
                ]
            : [
                [0, 1],
                [2, 3, 4],
              ]
    return { groups: rows, ratio: 'r1', more: n - shown }
  }
  if (id === 'telegram') {
    const rows =
      n === 2 ? [[0, 1]] : n === 3 ? [[0], [1, 2]] : n === 4 ? [[0], [1, 2, 3]] : threes(n)
    return { groups: rows, ratio: rows.length === 1 ? 'r2' : 'r1', more: 0 }
  }
  // The first alone when they are odd.
  if (id === 'tumblr') {
    const odd = n % 2
    const rows = Array.from({ length: (n - odd) / 2 }, (_, i) => range(odd + i * 2, 2))
    return { groups: odd ? [[0], ...rows] : rows, ratio: n === 2 ? 'r2' : 'r1', more: 0 }
  }
  if (n === 3) return { cols: true, groups: [[0], [1, 2]], ratio: 'r169', more: 0 }
  if (n <= 4)
    return {
      groups:
        n === 2
          ? [[0, 1]]
          : [
              [0, 1],
              [2, 3],
            ],
      ratio: id === 'bluesky' && n === 2 ? 'r2' : 'r169',
      more: 0,
    }
  const rows = threes(n)
  return { groups: rows, ratio: ['r15', 'r1', 'r075'][rows.length - 2], more: 0 }
}

function Pic({
  m,
  more,
  alt,
  covered = false,
  video,
}: {
  m: PvMedia
  more?: number
  alt: boolean
  covered?: boolean
  video?: React.Ref<HTMLVideoElement>
}) {
  const src = m.path ? url(m.path) : null
  return (
    <div className="pvm-t" aria-hidden={covered}>
      {!src ? (
        <span className="pvm-ph">
          <Icon n={m.kind === 'video' ? 'video' : 'image'} size={22} />
        </span>
      ) : m.kind === 'video' ? (
        // iPhones show nothing of a video before it plays, except its poster.
        <video
          ref={video}
          src={src}
          poster={url(thumbOf(m))}
          muted
          playsInline
          preload="metadata"
          aria-label={m.alt || 'Video'}
        />
      ) : (
        <img src={url(thumbOf(m))} alt={m.alt} loading="lazy" />
      )}
      {m.kind === 'video' && (
        <span className="pvm-play">
          <Icon n="play" size={18} />
        </span>
      )}
      {alt && m.alt && m.kind !== 'video' && <span className="pvm-alt">ALT</span>}
      {!!more && <span className="pvm-n">+{more}</span>}
    </div>
  )
}

function Gallery({ p: { id, files, pages, video } }: { p: Look }) {
  if (!files.length) return null
  const alt = ['x', 'bluesky', 'mastodon', 'misskey'].includes(id)
  if (files.length === 1)
    return (
      <div className="pvm pvm-one">
        <Pic m={files[0]} alt={alt} video={video} />
      </div>
    )
  // X and Bluesky show five photos or more as a row too.
  if (pages || id === 'threads' || (files.length > 4 && (id === 'x' || id === 'bluesky')))
    return (
      <div
        className={`pvm pvm-row${pages ? ' pvm-pages' : ''}`}
        aria-label="Photos, scroll sideways"
      >
        {files.map((m) => (
          <Pic key={m.id} m={m} alt={alt} />
        ))}
      </div>
    )
  const g = grid(id, files.length)
  return (
    <div className={`pvm pvm-${g.ratio}${g.cols ? ' pvm-cols' : ''}`}>
      {g.groups.map((ids, r) => (
        <div
          key={r}
          // One photo over a row of smaller ones is taller.
          className={
            !g.cols && r === 0 && g.groups.length > 1 && ids.length === 1
              ? 'pvm-g pvm-g-big'
              : 'pvm-g'
          }
        >
          {ids.map((i) => (
            <Pic
              key={files[i].id}
              m={files[i]}
              alt={alt}
              more={i === ids.at(-1) && r === g.groups.length - 1 ? g.more : 0}
            />
          ))}
        </div>
      ))}
    </div>
  )
}

/** A link card the way each platform draws it. */
function LinkCard({ id, card }: { id: string; card: Card }) {
  const img = card.image ? <img className="pvc-img" src={card.image} alt="" loading="lazy" /> : null
  if (id === 'x')
    return (
      <div className="pvc pvc-x">
        {img ? (
          <div className="pvc-media">
            {img}
            <span className="pvc-over">{card.title}</span>
          </div>
        ) : (
          <div className="pvc-body">
            <span className="pvc-host">{card.host}</span>
            <span className="pvc-title">{card.title}</span>
          </div>
        )}
        {img && <span className="pvc-from">From {card.host}</span>}
      </div>
    )
  if (['telegram', 'discord', 'slack', 'matrix'].includes(id))
    return (
      <div className={`pvc pvc-bar pvc-${id}`}>
        <span className="pvc-site">{card.host}</span>
        <span className="pvc-title">{card.title}</span>
        {card.description && <span className="pvc-desc">{card.description}</span>}
        {img}
      </div>
    )
  const hostFirst = id === 'facebook' || id === 'mastodon'
  return (
    <div className={`pvc pvc-${id}`}>
      {img}
      <div className="pvc-body">
        {hostFirst && <span className="pvc-host">{card.host}</span>}
        <span className="pvc-title">{card.title}</span>
        {card.description && id !== 'linkedin' && id !== 'threads' && (
          <span className="pvc-desc">{card.description}</span>
        )}
        {!hostFirst && <span className="pvc-host">{card.host}</span>}
      </div>
    </div>
  )
}

// What sits under a post. Icons only, no counts: the post has none yet.
function Actions({ id }: { id: string }) {
  const icons: Record<string, React.ComponentProps<typeof Icon>['n'][]> = {
    x: ['comment', 'repost', 'heart', 'bars', 'bookmark', 'share'],
    bluesky: ['comment', 'repost', 'heart', 'more'],
    mastodon: ['reply', 'repost', 'star', 'bookmark', 'more'],
    misskey: ['reply', 'repost', 'plus', 'more'],
    threads: ['heart', 'comment', 'repost', 'plane'],
    instagram: ['heart', 'comment', 'repost', 'plane'],
  }
  return (
    <div className={`pv-actions pv-actions-${id}`} aria-hidden="true">
      {(icons[id] ?? []).map((n, i) => (
        <Icon key={i} n={n} size={id === 'threads' || id === 'instagram' ? 18 : 16} />
      ))}
    </div>
  )
}

/** X, Bluesky, Mastodon, Misskey, Threads, Slack: a post, its replies under it joined by a line. */
function Feed({ p, parts, warning }: { p: Look; parts: string[]; warning?: string }) {
  return (
    <div className="pvf">
      {parts.map((t, i) => {
        const body = (
          <>
            {/* X shows the first 280 characters of a longer post, then "Show more". */}
            <Clamp
              id={p.id}
              text={t}
              main={i === 0 && !p.poll}
              chars={p.id === 'x' ? 280 : undefined}
              more="Show more"
            />
            {i === 0 && p.rest && (
              <div className="pv-rest">
                <Clamp id={p.id} text={p.rest} lines={5} more="Read more" />
              </div>
            )}
            {i === 0 ? (
              <Attached p={p} />
            ) : (
              <PartAttached p={p} i={i} text={t} covered={!!warning && p.id === 'threads'} />
            )}
          </>
        )
        // Mastodon: name and handle beside the picture, the post under them at full width.
        if (p.id === 'mastodon')
          return (
            <div key={i} className="pvf-item pvf-masto">
              <div className="pvf-mh">
                <Av p={p} />
                <div className="grow">
                  <div className="pv-name">{p.name}</div>
                  <div className="muted pv-handle">{p.handle}</div>
                </div>
                <span className="muted pv-time">{p.stamp}</span>
              </div>
              {warning && (
                <div className="pvf-cw">
                  <span>{warning}</span>
                  <span className="link">Show less</span>
                </div>
              )}
              {body}
              <Actions id={p.id} />
            </div>
          )
        return (
          <div key={i} className="pvf-item">
            <div className="pvf-side">
              <Av p={p} />
              {i < parts.length - 1 && <span className="pvf-line" />}
            </div>
            <div className="pvf-main">
              <div className="pvf-h">
                {p.id === 'threads' ? (
                  <>
                    <span className="pv-name">{p.handle.replace(/^@/, '') || p.name}</span>
                    {i === 0 && p.topic && <span className="muted pv-handle">› {p.topic}</span>}
                  </>
                ) : (
                  <>
                    <span className="pv-name">{p.name}</span>
                    <span className="muted pv-handle">{p.handle}</span>
                  </>
                )}
                <span className="muted pv-time">
                  {p.id === 'threads' ? '' : '· '}
                  {p.stamp}
                </span>
              </div>
              <Behind warning={warning}>{body}</Behind>
              <Actions id={p.id} />
            </div>
          </div>
        )
      })}
    </div>
  )
}

/** Facebook, LinkedIn: a full-width card, text cut with "See more", the thread as comments. */
function CardPost({ p, parts: [text, ...comments] }: { p: Look; parts: string[] }) {
  const fb = p.id === 'facebook'
  // Facebook shows a short post with nothing attached in large type.
  const big = fb && !p.files.length && !p.card && graphemes(text) < 86 && !text.includes('\n')
  return (
    <div className="pvk">
      <div className="pvk-h">
        <Av p={p} size={fb ? undefined : 48} />
        <div className="grow">
          <div className="pv-name">
            {p.name}
            {p.place && <span className="pvk-at"> is at {p.place}</span>}
          </div>
          <div className="muted small pvk-sub">
            {p.stamp} · <Icon n="globe" size={12} />
          </div>
        </div>
        <Icon n="more" />
      </div>
      <div
        className={p.background ? 'pvk-text pvk-bg' : 'pvk-text'}
        style={p.background && { background: BACKGROUNDS[p.background].css }}
      >
        <Clamp
          id={p.id}
          text={text}
          lines={p.background ? 0 : fb ? 5 : 3}
          more={fb ? '… See more' : '…more'}
          className={big ? 'pv-text pv-big' : 'pv-text'}
          main={!p.poll}
        />
      </div>
      <Attached p={p} />
      <div className="pvk-acts" aria-hidden="true">
        {(fb
          ? [
              ['thumb', 'Like'],
              ['comment', 'Comment'],
              ['share', 'Share'],
            ]
          : [
              ['thumb', 'Like'],
              ['comment', 'Comment'],
              ['repost', 'Repost'],
              ['plane', 'Send'],
            ]
        ).map(([n, label]) => (
          <span key={label}>
            <Icon n={n as 'thumb'} /> {label}
          </span>
        ))}
      </div>
      {comments.length > 0 && (
        <div className="pvk-comments">
          {comments.map((t, i) => (
            <div key={i} className="pvk-c">
              <Av p={p} size={32} />
              <div className="grow">
                <div className="pvk-bubble">
                  <div className="pv-name">{p.name}</div>
                  <Tagged.Provider value={NOBODY}>
                    <Clamp id={p.id} text={t} lines={fb ? 0 : 3} more="…more" />
                  </Tagged.Provider>
                </div>
                <div className="muted pvk-meta">
                  {fb ? `${p.stamp} · Like · Reply` : `Like · Reply · ${p.stamp}`}
                </div>
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  )
}

/** Behind a content warning on Threads, Telegram and Discord: its words, then what is covered until tapped. */
const Behind = ({ warning, children }: { warning?: string; children: React.ReactNode }) =>
  warning ? (
    <>
      <div className="pv-text">{warning}</div>
      <div className="pv-cover">{children}</div>
    </>
  ) : (
    children
  )

const Buttons = ({ buttons }: { buttons: Button[] }) =>
  buttons.map(({ words }, i) => (
    <span key={i} className="pv-btn">
      {words} <Icon n="ext" size={12} />
    </span>
  ))

/** Telegram: the channel's post as a message; text too long for a caption follows on its own. */
function Telegram({
  p,
  parts,
  warning,
  above,
}: {
  p: Look
  parts: string[]
  warning?: string
  above?: boolean
}) {
  const n = p.files.length
  const said = (can: boolean) => buttonsOf(parts[0], can && !warning && !p.poll, !n)
  const long = said(true).text.length + (warning ? warningLength(p.id, warning) : 0)
  // Each file is a message of its own on LINE, and so is the text. On Viber it goes with a photo.
  const apart = p.id === 'line' || p.id === 'viber'
  const withPhoto = p.id !== 'line' && (p.id !== 'viber' || p.files[0]?.kind === 'image')
  const split = n > 0 && (!withPhoto || long > (p.caption ?? Infinity))
  // None under an album.
  const { text, buttons } = said(split || n < 2)
  const meta = <span className="pvt-meta">{p.stamp}</span>
  const caption = !split && (
    <Behind warning={warning}>
      <Clamp id={p.id} text={text} />
    </Behind>
  )
  return (
    <div className="pvt-chat">
      <div className="pvt-top">
        <Av p={p} size={32} />
        <div className="grow">
          <div className="pv-name">{p.name}</div>
          <div className="muted small">{p.handle || (p.id === 'telegram' ? 'channel' : '')}</div>
        </div>
      </div>
      <div className={above && apart && text ? 'pvt-msgs pvt-turned' : 'pvt-msgs'}>
        {(apart ? p.files.map((f) => [f]) : n ? [p.files] : []).map((files, i) => (
          <div
            key={i}
            className={above && !split ? 'pvt-bubble pvt-media pvt-above' : 'pvt-bubble pvt-media'}
          >
            {above && caption}
            <div className={warning && 'pv-cover'}>
              <Gallery p={{ ...p, files }} />
            </div>
            {!above && !i && caption}
            {meta}
          </div>
        ))}
        {(!p.files.length || (split && (!apart || text))) && (
          <div className="pvt-bubble">
            <Behind warning={warning}>
              <Clamp id={p.id} text={text} main={!p.poll} />
            </Behind>
            {p.poll && <PollCard poll={p.poll} />}
            {p.card && <LinkCard id={p.id} card={p.card} />}
            {meta}
          </div>
        )}
        <Buttons buttons={buttons} />
      </div>
    </div>
  )
}

/** Tumblr: the photos or video, then the words, with the hashtags under them. */
function Tumblr({ p, text, above }: { p: Look; text: string; above?: boolean }) {
  const { words, tags } = tumblrWords(text)
  const gallery = p.files.length > 0 && <Gallery p={p} />
  return (
    <div className="pvy">
      <div className="pvy-row">
        <Av p={p} size={32} />
        <div className="grow">
          <div className="pv-name">{p.handle.replace(/^@/, '') || p.name}</div>
          <div className="muted small">{p.stamp}</div>
        </div>
        <Icon n="more" />
      </div>
      {!above && gallery}
      <Clamp id={p.id} text={words} main={!p.files.length && !tags.length} />
      {above && gallery}
      {p.card && <LinkCard id={p.id} card={p.card} />}
      {tags.length > 0 && <div className="muted small">{tags.map((t) => `#${t}`).join(' ')}</div>}
      <div className="pv-actions" aria-hidden="true">
        <Icon n="comment" />
        <Icon n="repost" />
        <Icon n="heart" />
      </div>
    </div>
  )
}

/** Discord: the webhook's message; thread parts follow as messages grouped under it. */
function Discord({
  p,
  parts: [text, ...more],
  warning,
}: {
  p: Look
  parts: string[]
  warning?: string
}) {
  const said = (t: string, files: PvMedia[]) => buttonsOf(t, !warning && !p.poll, !files.length)
  const first = said(text, p.files)
  return (
    <div className="pvd">
      <Av p={p} />
      <div className="grow pvd-main">
        <div className="pvd-h">
          <span className="pv-name">{p.name}</span>
          <span className="pvd-app">APP</span>
          <span className="muted pv-time">{p.stamp}</span>
        </div>
        <Behind warning={warning}>
          <Clamp id={p.id} text={first.text} main={!p.poll} />
          <Attached p={p} />
          <Buttons buttons={first.buttons} />
        </Behind>
        {more.map((t, i) => {
          const { text, buttons } = said(t, p.later[i] ?? [])
          return (
            <Behind key={i} warning={warning}>
              <Clamp id={p.id} text={text} />
              <PartAttached p={p} i={i + 1} text={text} covered={!!warning} />
              <Buttons buttons={buttons} />
            </Behind>
          )
        })}
      </div>
    </div>
  )
}

/** To the photo before and the next one. */
function Arrows({ at, n, go }: { at: number; n: number; go: (at: number) => void }) {
  return (
    <>
      {at > 0 && (
        <button
          type="button"
          className="pvi-go"
          aria-label="Photo before"
          onClick={() => go(at - 1)}
        >
          <Icon n="back" />
        </button>
      )}
      {at < n - 1 && (
        <button
          type="button"
          className="pvi-go pvi-next"
          aria-label="Next photo"
          onClick={() => go(at + 1)}
        >
          <Icon n="next" />
        </button>
      )}
    </>
  )
}

/** The names of tagged people, as Instagram shows them on a photo once it is tapped. */
const Tags = ({ names }: { names: string[] }) =>
  tagSpots(names).map(({ username, x, y }) => (
    <span key={username} className="pvi-tag" style={{ left: `${x * 100}%`, top: `${y * 100}%` }}>
      {username}
    </span>
  ))

/** A story: each photo or video whole, on a phone's screen. */
const Story = ({ p, tags, text }: { p: Look; tags: string[]; text?: string }) => (
  <Whole
    p={p}
    tags={tags}
    head={
      <div className="pvs-h">
        <Av p={p} size={32} />
        <span className="pv-name grow">{p.handle.replace(/^@/, '') || p.name}</span>
        <Icon n="x" />
      </div>
    }
    words={text?.trim()}
  />
)

/** Pinterest: a click on the photo or video leads to the first link in the text. */
function Pin({ p, text }: { p: Look; text: string }) {
  const { title, description, link } = pinWords(text)
  return (
    <div className="pvy">
      {p.files.length ? (
        <Gallery p={p} />
      ) : (
        <div className="pvi-none muted small">Pinterest needs a photo or video.</div>
      )}
      <div className="muted small">
        {link
          ? `A click leads to ${link.replace(/^https?:\/\//i, '')}`
          : 'A link in the text is where a click leads.'}
      </div>
      <div className={title ? 'pvy-title' : 'muted'}>{title || 'The first line is the title.'}</div>
      <Clamp id={p.id} text={description} lines={3} more="...more" />
      <div className="pvy-row">
        <Av p={p} size={32} />
        <div className="pv-name">{p.name}</div>
      </div>
    </div>
  )
}

/** "May 15, 9:00 AM to May 16, 5:00 PM", as far as given. */
function eventDays({ from, start, to, end }: PostEvent) {
  const at = (date: string, time: string) =>
    [date && dateText(date, 'UTC'), time && clock(time)].filter(Boolean).join(', ')
  const last = from === to ? end && clock(end) : at(to, end)
  return [at(from, start), last].filter(Boolean).join(' to ')
}

/** An update on a Google Business Profile, as Search and Maps show it: its link is a button. */
function Google({
  p,
  text,
  button,
  event,
}: {
  p: Look
  text: string
  button?: Goes | null
  event?: PostEvent | null
}) {
  // An offer has its own button.
  const { words, link } = linkApart(text, event?.offer ? null : button)
  const said = event?.offer ? 'View offer' : button ? BUTTON_NAMES[button] : link && 'Learn more'
  return (
    <div className="pvy">
      {p.files.length > 0 && <Gallery p={p} />}
      <div className="pvy-row">
        <Av p={p} size={32} />
        <div className="pv-name">{p.name}</div>
      </div>
      {event && (
        <div>
          <b>{event.title || (event.offer ? 'The offer’s title' : 'The event’s title')}</b>
          <div className="muted small">{eventDays(event) || 'Its days are shown here'}</div>
        </div>
      )}
      {/* A link alone is said too, as nothing else is. */}
      <Clamp id={p.id} text={words || (p.files.length ? '' : text)} lines={4} more="More" />
      {event?.offer && (event.code || event.terms) && (
        <div className="small">
          {event.code && <div>Code: {event.code}</div>}
          {event.terms && <div className="muted">{event.terms}</div>}
        </div>
      )}
      {said ? (
        <div>
          <span className="pvg-go">{said}</span>
          <div className="muted small">
            {link
              ? `Leads to ${link.replace(/^https?:\/\//i, '')}`
              : event?.offer
                ? 'Shows its code and terms. A link in the text lets people use it online.'
                : button === 'call'
                  ? 'Calls your business'
                  : 'Add a link in the text for it to lead to.'}
          </div>
        </div>
      ) : (
        <div className="muted small">A link in the text becomes a button.</div>
      )}
    </div>
  )
}

/** TikTok: its words over the photo or video. Photos can have a title. */
function TikTok({ p, text, music }: { p: Look; text: string; music: Music | null }) {
  const photos = p.files.some((m) => m.kind === 'image')
  const { title, description } = photos ? tiktokWords(text) : { title: '', description: text }
  return (
    <Whole
      p={p}
      words={
        <>
          <div className="pv-name">{p.handle.replace(/^@/, '') || p.name}</div>
          {title && <div className="pv-name">{title}</div>}
          <Short id={p.id} text={description} chars={80} more="more" />
          {music && <div className="small">♫ {songOf(music)}</div>}
        </>
      }
    />
  )
}

/** Photos or a video whole, one at a time, on a phone's screen. */
function Whole({
  p,
  tags = [],
  head,
  words,
}: {
  p: Look
  tags?: string[]
  head?: React.ReactNode
  words: React.ReactNode
}) {
  const [picked, setAt] = React.useState(0)
  const n = p.files.length
  // Files taken out meanwhile: the last one left.
  const at = Math.min(picked, n - 1)
  return (
    <div className="pv pv-story">
      {head}
      {n > 1 && (
        <div className="pvs-bars" role="img" aria-label={`Photo ${at + 1} of ${n}`}>
          {p.files.map((m, i) => (
            <span key={m.id} className={i <= at ? 'on' : ''} />
          ))}
        </div>
      )}
      {n ? (
        <>
          <Pic key={p.files[at].id} m={p.files[at]} alt={false} video={p.video} />
          {at === 0 && <Tags names={tags} />}
          <Arrows at={at} n={n} go={setAt} />
        </>
      ) : (
        <div className="small">Your photo or video appears here.</div>
      )}
      {words && <div className="pvs-text">{words}</div>}
    </div>
  )
}

/** YouTube and PeerTube: the first line is the title, and the rest the description. */
function Tube({
  name,
  p,
  parts: [text, ...comments],
  words,
  warning,
}: {
  p: Look
  parts: string[]
  name: string
  words: typeof youtubeWords
  warning?: string
}) {
  const { title, description } = text.trim() ? words(text) : { title: '', description: '' }
  return (
    <div className="pvy">
      {p.files.length ? (
        <Gallery p={p} />
      ) : (
        <div className="pvi-none muted small">{name} needs a video.</div>
      )}
      {warning && <div className="muted small">{warning}</div>}
      <div className={title ? 'pvy-title' : 'muted'}>{title || 'The first line is the title.'}</div>
      <div className="pvy-row">
        <Av p={p} size={32} />
        <div className="grow">
          <div className="pv-name">{p.name}</div>
          <div className="muted small">{p.stamp}</div>
        </div>
      </div>
      <Clamp id={p.id} text={description} lines={3} more="...more" />
      {comments.map((t, i) => (
        <div key={i} className="pvy-row">
          <Av p={p} size={32} />
          <div className="grow">
            <div className="muted small">{p.handle}</div>
            <Clamp id={p.id} text={t} lines={3} more="Read more" />
          </div>
        </div>
      ))}
    </div>
  )
}

const SIGNS: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }
const escapeHtml = (text: string) => text.replace(/[&<>"]/g, (c) => SIGNS[c])

/** A website, dev.to, X, Bluesky, Nostr or an email: the title, the first photo, the words, then the other files. */
function Article({
  p,
  parts: [text, ...comments],
  html,
  summary,
}: {
  p: Look
  parts: string[]
  html?: string
  summary?: string | null
}) {
  const [first] = p.files
  const { title, body, tags } = wordsOn(
    p.id,
    text || first?.alt || first?.name?.replace(/\.\w+$/, '') || '',
  )
  const settled = useSettled(text)
  const read = useQuery({
    ...orpc.posts.article.queryOptions({ input: { text: settled, look: p.id } }),
    enabled: html === undefined && !!body,
    placeholderData: (was) => was,
  })
  const { between, others } = placed(body, p.files)
  // Its photos where the words place them, which the server only says by their number.
  const shown = (html ?? read.data)?.replace(/<p><img src="#photo(\d+)"[^>]*><\/p>/g, (_, n) => {
    const photo = between.find((m) => m.n === Number(n))
    return photo?.path
      ? `<p><img src="${escapeHtml(url(photo.path))}" alt="${escapeHtml(photo.alt)}"></p>`
      : ''
  })
  const top = others.filter((m, i) => !i && m.kind === 'image')
  const rest = others.slice(top.length)
  return (
    <div className="pv-article">
      <div className="muted small">{p.handle}</div>
      {(title || !body) && (
        <div className={title ? 'pv-article-title' : 'muted'}>
          {title || 'The first line is the title.'}
        </div>
      )}
      {summary && <div className="muted">{summary}</div>}
      <div className="muted small">
        {p.name} · {p.stamp}
      </div>
      {top.length > 0 && <Gallery p={{ ...p, files: top }} />}
      {/* Made on the server, with every sign in the words escaped. */}
      {shown && body ? (
        <div className="pv-text pv-html" dangerouslySetInnerHTML={{ __html: shown }} />
      ) : (
        <Clamp id={p.id} text={body} />
      )}
      {rest.length > 0 && <Gallery p={{ ...p, files: rest }} />}
      {tags.length > 0 && p.id !== 'buttondown' && (
        <div className="muted small">
          {p.id.endsWith('-article')
            ? tags.map((t) => `#${t}`).join(' ')
            : `Tags: ${tags.join(', ')}`}
        </div>
      )}
      {comments.map((t, i) => (
        <div key={i} className="pvy-row">
          <Av p={p} size={32} />
          <div className="grow">
            <div className="muted small">{p.handle}</div>
            {/* On X, a post like any other. */}
            <Clamp id="x" text={t} lines={3} more="Show more" />
          </div>
        </div>
      ))}
    </div>
  )
}

/** Instagram and Pixelfed: the photo or reel first (a carousel one photo at a time), the caption after the name, the first comment under it. */
function Instagram({
  p,
  parts: [text, ...comments],
  others,
  tags,
  music,
  warning,
  prompt,
}: {
  p: Look
  parts: string[]
  /** The accounts it is shared with, once they accept. */
  others: string[]
  tags: string[]
  music: Music | null
  /** Pixelfed only. */
  warning?: string
  /** People are asked to answer it. */
  prompt?: boolean
}) {
  // Without its server, as Pixelfed shows it.
  const user = p.handle.replace(/^@/, '').split('@')[0] || p.name
  const [picked, setAt] = React.useState(0)
  const n = p.files.length
  // Photos taken out meanwhile: the last one left.
  const at = Math.min(picked, n - 1)
  // Every photo is cut to the shape of the first, and shown so.
  const shapes = p.files.map((m) => (m.width && m.height ? m.width / m.height : 0))
  const cuts =
    p.id === 'instagram' &&
    shapes[0] > 0 &&
    shapes.some((x) => x && Math.abs(x / shapes[0] - 1) > 0.02)
  return (
    <div className="pvi">
      <div className="pvi-h">
        <Av p={p} size={32} />
        <span className="pv-name grow">
          {user}
          {others.length > 0 && ` and ${others.length > 1 ? `${others.length} others` : others[0]}`}
          {music && <span className="pvi-song small">♫ {songOf(music)}</span>}
          {p.place && <span className="pvi-song small">{p.place}</span>}
        </span>
        <Icon n="more" />
      </div>
      {warning && <div className="pvi-cap pvi-cw">{warning}</div>}
      {n ? (
        <div className={`pvm pvm-one pvi-pics${warning ? ' pv-cover' : ''}`}>
          {/* It gives the shape, also while another one covers it. */}
          <Pic key={p.files[0].id} m={p.files[0]} alt={false} covered={at > 0} video={p.video} />
          {at === 0 && <Tags names={tags} />}
          {at > 0 && (
            <div className="pvi-over">
              <Pic key={p.files[at].id} m={p.files[at]} alt={false} />
            </div>
          )}
          <Arrows at={at} n={n} go={setAt} />
        </div>
      ) : (
        <div className="pvi-none muted small">
          {p.id === 'instagram' ? 'Instagram' : 'Pixelfed'} needs a photo or video.
        </div>
      )}
      {n > 1 && (
        <div className="pvi-dots" role="img" aria-label={`Photo ${at + 1} of ${n}`}>
          {p.files.map((m, i) => (
            <span key={m.id} className={i === at ? 'on' : ''} />
          ))}
        </div>
      )}
      {cuts && (
        <div className="pvi-cut muted small">
          Instagram cuts every photo to the shape of the first one.
        </div>
      )}
      <Actions id="instagram" />
      <div className="pvi-cap">
        {/* Instagram shows about two lines of a caption, then "more". */}
        <span className="pv-name">{user}</span>{' '}
        <Short id={p.id} text={text} chars={125} more="more" />
      </div>
      {p.poll && <PollCard poll={p.poll} />}
      {prompt && !p.poll && (
        <div className="pvi-cap muted">Instagram asks people to answer in the comments.</div>
      )}
      {comments.map((t, i) => (
        <div key={i} className="pvi-cap pvi-c">
          <span className="pv-name">{user}</span> <Rich id={p.id} text={t} />
        </div>
      ))}
      <div className="muted pvi-time">{p.stamp}</div>
    </div>
  )
}
