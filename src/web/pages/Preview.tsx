// The composer's preview: the post the way each platform shows it, close enough to judge how it
// reads (wrapping, "See more", photo grids, link cards, replies and comments), in Wingpost's look.
import { useQuery } from '@tanstack/react-query'
import * as React from 'react'

import { graphemes, LINK_RE, shortLink } from '../../app/platforms/count'
import { orpc, type State, t12, url, zoned } from '../lib'
import { Icon } from '../ui'

type Chan = State['channels'][number]
export type PvMedia = { id: string; kind: string; alt: string; path?: string }
type Card = { url: string; host: string; title: string; description: string; image: string | null }

/** How each platform lays a post out. */
const LOOK: Record<string, 'feed' | 'card' | 'telegram' | 'discord'> = {
  x: 'feed',
  bluesky: 'feed',
  mastodon: 'feed',
  threads: 'feed',
  facebook: 'card',
  linkedin: 'card',
  telegram: 'telegram',
  discord: 'discord',
}

export function Preview({
  c,
  parts,
  firstComment,
  media,
  at,
  tz,
  canFetch,
}: {
  c: Chan
  /** The post, then its thread posts (one joined part where the channel has no threads). */
  parts: string[]
  firstComment: string | null
  media: PvMedia[]
  at: Date
  tz: string
  /** Link cards are read by the server, which needs a Draft session. */
  canFetch: boolean
}) {
  const name = c.account?.name ?? c.name
  const handle = c.account?.handle ?? ''
  // As publishing does: a video goes alone, else the first images the platform takes.
  const videos = media.filter((m) => m.kind === 'video')
  const files = videos.length ? videos.slice(0, 1) : media.slice(0, c.media.maxImages)
  const link = files.length ? undefined : parts[0]?.match(LINK_RE)?.[0]
  const card = useLinkCard(link, canFetch)
  const p: Look = {
    id: c.platform,
    name,
    handle,
    stamp: stamp(c.platform, at, tz),
    files,
    card,
  }
  const rest = [...parts.slice(1), ...(firstComment?.trim() ? [firstComment] : [])]
  const look = LOOK[c.platform] ?? 'feed'
  return (
    <div className={`pv pv-${look} pv-p-${c.platform}`} data-platform={c.platform}>
      {look === 'feed' && <Feed p={p} parts={[parts[0] ?? '', ...rest]} />}
      {look === 'card' && <CardPost p={p} text={parts[0] ?? ''} comments={rest} />}
      {look === 'telegram' && <Telegram p={p} text={parts[0] ?? ''} />}
      {look === 'discord' && <Discord p={p} parts={[parts[0] ?? '', ...rest]} />}
    </div>
  )
}

type Look = {
  id: string
  name: string
  handle: string
  stamp: string
  files: PvMedia[]
  card: Card | null | undefined
}

/** What a link card says, once typing pauses on a link. */
function useLinkCard(link: string | undefined, enabled: boolean) {
  const [u, setU] = React.useState(link)
  React.useEffect(() => {
    const t = setTimeout(() => setU(link), 500)
    return () => clearTimeout(t)
  }, [link])
  const q = useQuery({
    ...orpc.posts.linkCard.queryOptions({ input: { url: u ?? '' } }),
    enabled: enabled && !!u && u === link,
    staleTime: Infinity,
  })
  return link && u === link ? q.data : null
}

/** When the post shows as sent: "now", "5m", "3h", "Nov 28"; a clock time in chats. */
function stamp(id: string, at: Date, tz: string) {
  const s = (Date.now() - at.getTime()) / 1000
  const z = zoned(at, tz)
  const clock = t12(z.time)
  const [, m, d] = z.date.split('-').map(Number)
  const day = `${'Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec'.split(' ')[m - 1]} ${d}`
  if (id === 'telegram') return clock
  if (id === 'discord')
    return s < 86_400 && z.date === zoned(new Date(), tz).date
      ? `Today at ${clock}`
      : `${z.date} ${clock}`
  if (s < 60) return id === 'facebook' ? 'Just now' : 'now'
  if (s < 3600) return `${Math.floor(s / 60)}m`
  if (s < 86_400) return `${Math.floor(s / 3600)}h`
  return day
}

// Text: links, #tags and @names stand out where the platform links them.
const TOKEN = new RegExp(
  `(${LINK_RE.source})|((?:^|(?<=\\s))#[\\p{L}\\p{N}_]+)|((?:^|(?<=\\s))@[\\w.]+(?:@[\\w.-]+\\.[a-z]{2,})?)`,
  'giu',
)
/** How a link is written in the post: X, Mastodon and Threads drop the scheme and cut it, Bluesky shortens it, the rest show it as typed. */
function shownLink(id: string, u: string) {
  if (id === 'bluesky') return shortLink(u)
  const max = { x: 25, mastodon: 30, threads: 30 }[id]
  if (!max) return u
  const bare = u.replace(/^https?:\/\/(www\.)?/, '')
  return bare.length > max ? bare.slice(0, max) + '…' : bare
}
function Rich({ id, text }: { id: string; text: string }) {
  const out: React.ReactNode[] = []
  let last = 0
  const tags = id !== 'discord'
  const names = !['discord', 'facebook', 'linkedin'].includes(id)
  for (const m of text.matchAll(TOKEN)) {
    const [all, lnk, tag, at] = m
    if ((tag && !tags) || (at && !names)) continue
    out.push(text.slice(last, m.index))
    out.push(
      <span key={m.index} className="pv-link">
        {lnk ? shownLink(id, all) : all}
      </span>,
    )
    last = m.index + all.length
  }
  out.push(text.slice(last))
  return <>{out}</>
}

/** Text cut after a few lines, with the platform's "See more" to open it. */
function Clamp({
  id,
  text,
  lines,
  more,
  className = 'pv-text',
}: {
  id: string
  text: string
  lines?: number
  more?: string
  className?: string
}) {
  const ref = React.useRef<HTMLDivElement>(null)
  const [open, setOpen] = React.useState(false)
  const [cut, setCut] = React.useState(false)
  React.useLayoutEffect(() => {
    const el = ref.current
    if (el && lines && !open) setCut(el.scrollHeight > el.clientHeight + 1)
  }, [text, lines, open])
  if (!text.trim()) return null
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

const Av = ({ name, size }: { name: string; size?: 32 | 48 }) => (
  <span className={size ? `pv-av pv-av-${size}` : 'pv-av'}>
    {new Intl.Segmenter().segment(name.trim()).containing(0)?.segment.toUpperCase() ?? 'W'}
  </span>
)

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

function Pic({ m, more, alt }: { m: PvMedia; more?: number; alt: boolean }) {
  const src = m.path ? url(m.path) : null
  return (
    <div className="pvm-t">
      {!src ? (
        <span className="pvm-ph">
          <Icon n={m.kind === 'video' ? 'video' : 'image'} size={22} />
        </span>
      ) : m.kind === 'video' ? (
        <video src={src} muted playsInline preload="metadata" aria-label={m.alt || 'Video'} />
      ) : (
        <img src={src} alt={m.alt} loading="lazy" />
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

function Gallery({ id, files }: { id: string; files: PvMedia[] }) {
  if (!files.length) return null
  const alt = id === 'x' || id === 'bluesky' || id === 'mastodon'
  if (files.length === 1)
    return (
      <div className="pvm pvm-one">
        <Pic m={files[0]} alt={alt} />
      </div>
    )
  if (id === 'threads')
    return (
      <div className="pvm pvm-row" aria-label="Photos, scroll sideways">
        {files.map((m) => (
          <Pic key={m.id} m={m} alt={false} />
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
  if (id === 'telegram' || id === 'discord')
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
    threads: ['heart', 'comment', 'repost', 'plane'],
  }
  return (
    <div className={`pv-actions pv-actions-${id}`} aria-hidden="true">
      {(icons[id] ?? []).map((n, i) => (
        <Icon key={i} n={n} size={id === 'threads' ? 18 : 16} />
      ))}
    </div>
  )
}

/** X, Bluesky, Mastodon, Threads: a post, its replies under it joined by a line. */
function Feed({ p, parts }: { p: Look; parts: string[] }) {
  const items = parts.filter((t, i) => i === 0 || t.trim())
  return (
    <div className="pvf">
      {items.map((t, i) => {
        const body = (
          <>
            {t.trim() ? (
              <Clamp id={p.id} text={t} />
            ) : (
              <div className="pv-text muted">Your post appears here.</div>
            )}
            {i === 0 && <Gallery id={p.id} files={p.files} />}
            {i === 0 && p.card && <LinkCard id={p.id} card={p.card} />}
            <Actions id={p.id} />
          </>
        )
        // Mastodon: name and handle beside the picture, the post under them at full width.
        if (p.id === 'mastodon')
          return (
            <div key={i} className="pvf-item pvf-masto">
              <div className="pvf-mh">
                <Av name={p.name} />
                <div className="grow">
                  <div className="pv-name">{p.name}</div>
                  <div className="muted pv-handle">{p.handle}</div>
                </div>
                <span className="muted pv-time">{p.stamp}</span>
              </div>
              {body}
            </div>
          )
        return (
          <div key={i} className="pvf-item">
            <div className="pvf-side">
              <Av name={p.name} />
              {i < items.length - 1 && <span className="pvf-line" />}
            </div>
            <div className="pvf-main">
              <div className="pvf-h">
                {p.id === 'threads' ? (
                  <span className="pv-name">{p.handle.replace(/^@/, '') || p.name}</span>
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
              {body}
            </div>
          </div>
        )
      })}
    </div>
  )
}

/** Facebook, LinkedIn: a full-width card, text cut with "See more", the thread as comments. */
function CardPost({ p, text, comments }: { p: Look; text: string; comments: string[] }) {
  const fb = p.id === 'facebook'
  // Facebook shows a short post with nothing attached in large type.
  const big = fb && !p.files.length && !p.card && graphemes(text) < 86 && !text.includes('\n')
  return (
    <div className="pvk">
      <div className="pvk-h">
        <Av name={p.name} size={fb ? undefined : 48} />
        <div className="grow">
          <div className="pv-name">{p.name}</div>
          <div className="muted small pvk-sub">
            {p.stamp} · <Icon n="globe" size={12} />
          </div>
        </div>
        <Icon n="more" />
      </div>
      <div className="pvk-text">
        {text.trim() ? (
          <Clamp
            id={p.id}
            text={text}
            lines={fb ? 5 : 3}
            more={fb ? '… See more' : '…more'}
            className={big ? 'pv-text pv-big' : 'pv-text'}
          />
        ) : (
          <div className="pv-text muted">Your post appears here.</div>
        )}
      </div>
      <Gallery id={p.id} files={p.files} />
      {p.card && <LinkCard id={p.id} card={p.card} />}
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
      {comments.some((t) => t.trim()) && (
        <div className="pvk-comments">
          {comments
            .filter((t) => t.trim())
            .map((t, i) => (
              <div key={i} className="pvk-c">
                <Av name={p.name} size={32} />
                <div className="grow">
                  <div className="pvk-bubble">
                    <div className="pv-name">{p.name}</div>
                    <Clamp id={p.id} text={t} lines={fb ? 0 : 3} more="…more" />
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

/** Telegram: the channel's post as a message; text too long for a caption follows on its own. */
function Telegram({ p, text }: { p: Look; text: string }) {
  const split = p.files.length > 0 && text.length > 1024
  const meta = <span className="pvt-meta">{p.stamp}</span>
  return (
    <div className="pvt-chat">
      <div className="pvt-top">
        <Av name={p.name} size={32} />
        <div className="grow">
          <div className="pv-name">{p.name}</div>
          <div className="muted small">{p.handle || 'channel'}</div>
        </div>
      </div>
      <div className="pvt-msgs">
        {p.files.length > 0 && (
          <div className="pvt-bubble pvt-media">
            <Gallery id="telegram" files={p.files} />
            {!split && text.trim() && <Clamp id="telegram" text={text} />}
            {meta}
          </div>
        )}
        {(!p.files.length || split) && (
          <div className="pvt-bubble">
            {text.trim() ? (
              <Clamp id="telegram" text={text} />
            ) : (
              <div className="pv-text muted">Your post appears here.</div>
            )}
            {p.card && <LinkCard id="telegram" card={p.card} />}
            {meta}
          </div>
        )}
      </div>
    </div>
  )
}

/** Discord: the webhook's message; thread parts follow as messages grouped under it. */
function Discord({ p, parts }: { p: Look; parts: string[] }) {
  const more = parts.slice(1).filter((t) => t.trim())
  return (
    <div className="pvd">
      <Av name={p.name} />
      <div className="grow pvd-main">
        <div className="pvd-h">
          <span className="pv-name">{p.name}</span>
          <span className="pvd-app">APP</span>
          <span className="muted pv-time">{p.stamp}</span>
        </div>
        {parts[0]?.trim() ? (
          <Clamp id="discord" text={parts[0]} />
        ) : (
          <div className="pv-text muted">Your post appears here.</div>
        )}
        <Gallery id="discord" files={p.files} />
        {p.card && <LinkCard id="discord" card={p.card} />}
        {more.map((t, i) => (
          <Clamp key={i} id="discord" text={t} />
        ))}
      </div>
    </div>
  )
}
