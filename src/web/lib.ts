import { createORPCClient } from '@orpc/client'
import { RPCLink } from '@orpc/client/fetch'
import type { RouterClient } from '@orpc/server'
import { createTanstackQueryUtils } from '@orpc/tanstack-query'
import { QueryCache, QueryClient } from '@tanstack/react-query'

import { HEARS, type Hears } from '../app/hears'
import { withoutMarkdown } from '../app/markdown'
import { WILL_NOT } from '../app/platforms/types'
import { ownWords, says } from '../app/quotes'
import type { AppRouter } from '../app/router'
import {
  addDays,
  fromZoned,
  isDate,
  nextRepeat,
  type Repeat,
  REPEATS,
  repeatText,
  wrongDates,
  zoned,
} from '../app/time'
import { BRAND } from '../brand'
import { errMsg as coreErrMsg } from '../core/errors'
import { allows, type Scope } from '../core/scopes'

export {
  addDays,
  fromZoned,
  isDate,
  nextRepeat,
  type Repeat,
  REPEATS,
  repeatText,
  wrongDates,
  zoned,
}

/** An iPhone or iPad. Safari on an iPad says it is a Mac: a Mac with a touch screen is an iPad. */
const IOS =
  /iPhone|iPad/.test(navigator.userAgent) ||
  (/Macintosh/.test(navigator.userAgent) && navigator.maxTouchPoints > 1)
/** A browser there, not Wingpost opened from its Home Screen (which signs in by itself). */
export const inIosBrowser = () =>
  IOS && !matchMedia('(display-mode: standalone)').matches && !(navigator as any).standalone

/**
 * Opened by an AI app to show a post in the chat: where Wingpost is, as the page then has an
 * address of that app's.
 */
const home = document.querySelector<HTMLMetaElement>('meta[name=home]')?.content ?? document.baseURI
/** The app's base path, from the <base href> the server injects ("/" or "/wp/"). */
export const BASE = new URL(home).pathname
/** The page this is, in the app. */
export const pathNow = () =>
  location.pathname.startsWith(BASE) ? location.pathname.slice(BASE.length) : ''
/** Which channels the Calendar shows, kept on this device. */
export const SHOW = `${BASE}show`
/** Opens New post with the words after it. After a "#", so they are never sent to the server or logged. */
export const NEW_POST = `${location.origin}${BASE}#new=`
/** The words such an address brings. An iPhone shortcut may add them as they are, not encoded. */
export function wordsFrom(hash: string) {
  if (!hash.startsWith('#new=')) return ''
  const raw = hash.slice(5)
  try {
    return raw.includes('://') ? raw : decodeURIComponent(raw)
  } catch {
    return raw
  }
}
/** A link that opens the sign-in page with a code filled in. After a "#", as above. */
export const signInLink = (base: string, code: string) => `${base}#code=${code}`
export const codeFrom = (hash: string) => (hash.startsWith('#code=') ? hash.slice(6) : '')
export const url = (p: string) => new URL(p, home).toString()
/** Opens a calendar by its link: in the app of this device, or in Google Calendar. */
export function asCalendar(link: string) {
  const device = link.replace(/^https?/, 'webcal')
  return {
    device,
    google: `https://calendar.google.com/calendar/r?cid=${encodeURIComponent(device)}`,
  }
}

/** An address that opens nothing on another device. */
export const onlyHere = (address: string) =>
  /^(localhost|127\.|\[::1\])/.test(new URL(address).hostname)

/**
 * Where this page is open, if that is a better public URL than the saved one: for other devices, or
 * over https. Of two plain http ones it is the one that works: a home network gives new addresses.
 */
export const betterUrl = (saved: string) => {
  const here = url('./')
  const rank = (u: string) => (onlyHere(u) ? 0 : u.startsWith('https:') ? 2 : 1)
  const moved = here !== saved && rank(here) === 1
  return rank(here) > rank(saved) || (moved && rank(saved) === 1) ? here : null
}

/**
 * `fetch` for the app's own calls, which the server always answers with JSON, or a form where files
 * come along (so a procedure never returns nothing). A Wi-Fi sign-in page, or a proxy's, answers any
 * address with a web page or an empty one: that is no answer from the server, so it fails as the
 * network does (`unreachable`).
 */
async function ask(to: string, init: RequestInit) {
  return fromServer(await fetch(to, init))
}
function fromServer(r: Response) {
  if (r.ok && !/json|^multipart\/form-data/.test(r.headers.get('content-type') ?? ''))
    throw new TypeError('Failed to fetch: something else answered')
  return r
}

/** `ask` for sending a file: `sent` hears how much of it is up (0 to 1), which fetch cannot say. */
export async function sendFile(
  to: string,
  file: Blob,
  signal: AbortSignal,
  sent: (part: number) => void,
) {
  const x = new XMLHttpRequest()
  await new Promise((ok, fail) => {
    x.open('POST', to)
    // An empty file is all up from the start.
    x.upload.addEventListener('progress', (e) => sent(e.total ? e.loaded / e.total : 1))
    x.addEventListener('load', ok)
    x.addEventListener('abort', fail)
    x.addEventListener('error', () => fail(new TypeError('Failed to fetch: the upload was cut')))
    signal.addEventListener('abort', () => x.abort())
    x.send(file)
  })
  return fromServer(
    new Response(x.responseText, {
      status: x.status,
      headers: { 'content-type': x.getResponseHeader('content-type') ?? '' },
    }),
  )
}

/**
 * Who you are and the app's state are small, and nothing shows before them. A connection that
 * hangs (a phone changing networks) gives no error for a minute or more: no answer in 15 seconds
 * is none, so the page says so and asks again.
 */
function inTime(to: string, init: RequestInit): RequestInit {
  if (!/\/api\/rpc\/(auth\/me|state)$/.test(to)) return init
  const late = new AbortController()
  setTimeout(() => late.abort(new TypeError('Failed to fetch: no answer')), 15_000)
  return {
    ...init,
    signal: init.signal ? AbortSignal.any([init.signal, late.signal]) : late.signal,
  }
}

/** Work that can take minutes answers `{ wait }` meanwhile: asks again until it is done. */
export async function whole<T extends object>(
  ask: (wait?: string) => Promise<T | { wait: string }>,
) {
  for (let wait: string | undefined; ;) {
    const r = await ask(wait)
    if (!('wait' in r)) return r
    wait = r.wait
  }
}

let moving = false
const link = new RPCLink({
  origin: location.origin,
  url: BASE + 'api/rpc',
  // The public URL moved to another path since this page opened: open the app there.
  fetch: async (to: string, init: RequestInit) => {
    const r = await ask(to, inTime(to, init))
    if (r.status === 404) {
      const e = (await r
        .clone()
        .json()
        .catch(() => null)) as { json?: { code?: string; data?: { home?: string } } } | null
      // Once: several calls fail together, and a second assign would cancel the first.
      if (e?.json?.code === 'MOVED' && e.json.data?.home && !moving) {
        moving = true
        location.assign(e.json.data.home)
        // Stopped (the person pressed Stop): a later call may send it again.
        setTimeout(() => (moving = false), 5000)
      }
    }
    return r
  },
} as any)
export const api: RouterClient<AppRouter> = createORPCClient(link)
export const orpc = createTanstackQueryUtils(api)
export const queryClient = new QueryClient({
  // "Sign in first" means this device was signed out (say, from another device): ask again who we are,
  // so the sign-in screen shows instead of empty pages.
  queryCache: new QueryCache({
    onError: (e: any) => {
      if (e?.code === 'UNAUTHORIZED')
        void queryClient.invalidateQueries({ queryKey: orpc.auth.me.key() })
    },
  }),
  defaultOptions: {
    queries: {
      staleTime: 10_000,
      refetchOnWindowFocus: true,
      // Asking again only helps when the server could not be reached or failed, and not offline.
      retry: (n, e: any) =>
        navigator.onLine &&
        n < 2 &&
        !['BAD_REQUEST', 'UNAUTHORIZED', 'FORBIDDEN', 'NOT_FOUND'].includes(e?.code),
    },
  },
})
/**
 * After any change, refetch what is on screen, or only the queries under `queryKey`. The app is
 * small, so this is cheap and always right.
 */
export async function refresh(queryKey?: readonly unknown[]) {
  // A first load on its way may have been read before the change, and is not asked again by itself.
  await queryClient.cancelQueries({ queryKey, predicate: (q) => q.state.data === undefined })
  await queryClient.invalidateQueries({ queryKey })
}

export type State = Awaited<ReturnType<typeof api.state>>
export type Post = Awaited<ReturnType<typeof api.posts.get>>
export type Channel = Awaited<ReturnType<typeof api.channels.list>>[number]
/** The small copy of a file; a video's changes with its cover, so browsers never show an older one. */
export const thumbOf = (m: { path?: string; cover?: number | null; coverPhoto?: Date | null }) => {
  // Kept with unsent words, the time is text.
  const v = m.coverPhoto ? +new Date(m.coverPhoto) : m.cover
  return `${m.path}${m.path?.includes('?') ? '&' : '?'}thumb${v == null ? '' : `&v=${v}`}`
}
export type MediaItem = Awaited<ReturnType<typeof api.media.list>>['items'][number]
export { allows, type Scope, SCOPE_LABEL, SCOPES } from '../core/scopes'

/** What this device hears of. Kept here, so it holds after signing in again. */
const HEARS_KEY = 'push:hears'
export function hears(): Hears {
  try {
    const h = localStorage.getItem(HEARS_KEY) as Hears
    if (HEARS.includes(h)) return h
    // How it was kept before Dec 2026.
    if (localStorage.getItem('push:problems-only')) return 'problems'
  } catch {}
  return 'news'
}
export function setHears(h: Hears) {
  try {
    localStorage.setItem(HEARS_KEY, h)
  } catch {}
}

// That they were turned on here: some browsers, Safari above all, end a subscription after a while
// without a word.
const ON_KEY = 'push:on'
export function setPushOn(on: boolean) {
  try {
    if (on) localStorage.setItem(ON_KEY, '1')
    else localStorage.removeItem(ON_KEY)
  } catch {}
}
function pushOn() {
  try {
    return !!localStorage.getItem(ON_KEY)
  } catch {
    return false
  }
}

/**
 * Subscribes this device for the server's current key, and tells the server where to send its
 * notifications, for this session. A subscription made for another key (before a restore, or for
 * another server) gets nothing, so it is made again.
 */
export async function subscribe(reg: ServiceWorkerRegistration, what = hears()) {
  const { key } = await api.push.publicKey()
  const raw = Uint8Array.from(atob(key.replace(/-/g, '+').replace(/_/g, '/')), (c) =>
    c.charCodeAt(0),
  )
  let sub = await reg.pushManager.getSubscription()
  const had = sub?.options.applicationServerKey
  if (sub && !(had && new Uint8Array(had).every((b, i) => b === raw[i]))) {
    await sub.unsubscribe()
    sub = null
  }
  sub ??= await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: raw })
  const j = sub.toJSON() as any
  await api.push.subscribe({ endpoint: j.endpoint, keys: j.keys, hears: what })
  setPushOn(true)
}

type PushStatus = 'insecure' | 'unsupported' | 'needs-install' | 'off' | 'on' | 'denied'

/** What the browser allows, known before asking it about a subscription. */
export function pushStart(): PushStatus {
  // Browsers hide notifications from a plain-http address (localhost aside).
  if (!isSecureContext) return 'insecure'
  if (!('serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window)) {
    return inIosBrowser() ? 'needs-install' : 'unsupported'
  }
  return Notification.permission === 'denied' ? 'denied' : 'off'
}

/** Asks for the browser's permission, and with it subscribes this device. */
export async function turnOnPush() {
  const p = await Notification.requestPermission()
  if (p === 'granted') await subscribe(await navigator.serviceWorker.ready)
  return p
}

let again: { who: string; done: Promise<void> } | undefined
/**
 * Sends this device's notifications to the server again, once per sign-in (`who`, the session):
 * a session signed out elsewhere (or one that expired) took them with it, and the browser's
 * subscription is still there. One the browser ended is made again.
 */
export function pushAgain(who: string) {
  if (again?.who === who) return again.done
  const done = (async () => {
    if (!('serviceWorker' in navigator) || Notification.permission !== 'granted') return
    const reg = await navigator.serviceWorker.getRegistration()
    if (reg && (pushOn() || (await reg.pushManager.getSubscription()))) await subscribe(reg)
  })().catch(() => {})
  again = { who, done }
  return done
}

/** Signs this browser out and reloads, so nothing from the session stays in memory. */
export async function signOut() {
  // With no answer the device would stay signed in: say so instead.
  await api.auth.signOut().catch((e) => {
    if (unreachable(e)) throw e
  })
  // This device stops getting notifications too, so they show as off after signing in again.
  setPushOn(false)
  try {
    const reg = await navigator.serviceWorker?.getRegistration()
    await (await reg?.pushManager?.getSubscription())?.unsubscribe()
  } catch {}
  location.href = url('./')
}

export const codeCmd = `docker exec -it ${BRAND.bin} ${BRAND.bin} access-code`

export const SCOPE_HELP: Record<Scope, string> = {
  read: 'Can look at the calendar, queue, inbox and analytics. Cannot change anything.',
  draft:
    'Can also write posts and replies for someone else to send, and manage MCP tokens and tools up to Draft. Cannot publish, schedule, send a reply or change other settings.',
  write:
    'Can also schedule, publish and reply, and manage MCP tokens and tools up to Write. Cannot change other settings.',
  full: 'Can do everything, including channels, access, backups and every MCP token.',
}
export const SCOPE_CLS: Record<Scope, string> = {
  read: 'ps ps-draft',
  draft: 'ps ps-scheduled',
  write: 'ps ps-published',
  full: 'ps ps-full',
}
export const PST: Record<string, string> = {
  scheduled: 'Scheduled',
  draft: 'Draft',
  published: 'Published',
  failed: 'Failed',
  publishing: 'Publishing',
  deleting: 'Deleting',
}
/** Known beforehand: it cannot go out as it is. */
export const willNot = (p: Pick<Post, 'status' | 'failReason'>) =>
  p.status === 'scheduled' && !!p.failReason?.startsWith(WILL_NOT)
/** The channels where the person still has to post it. */
export const forYou = (p: Post) =>
  p.targets.filter((t) => t.remoteId === '' && p.status !== 'deleting')
/** Out on this channel, not only waiting for the person to post it. */
export const isOut = (t: Post['targets'][number]) =>
  t.remoteId !== '' && (t.status === 'published' || !!t.remoteId)
/** Out where it could go by itself: the rest is the person's to do. */
export const yourTurn = (p: Post) => p.status === 'published' && forYou(p).length > 0
export const stateOf = (p: Post) =>
  willNot(p) ? WILL_NOT : yourTurn(p) ? 'For you to post' : PST[p.status]

/** What a proxy answers for a server that is down: 502 to 504, and Cloudflare's 520 to 530. */
export const downStatus = (s: number) => (s >= 502 && s <= 504) || (s >= 520 && s <= 530)
/** No answer: offline, or the server down behind a proxy that answers for it. */
export const unreachable = (e: unknown) =>
  (e instanceof TypeError && /fetch|load failed|network/i.test(e.message)) ||
  downStatus((e as any)?.response?.status)
/**
 * What went wrong, in words. A request that never reached the server is a TypeError whose
 * message each browser words its own way ("Failed to fetch", "Load failed"), so say it plainly.
 */
export const errMsg = (e: unknown) =>
  unreachable(e)
    ? `Can't reach ${BRAND.name}. Check your connection, then try again.`
    : coreErrMsg(e)

/** This browser shows a 24-hour clock (most of the world), not AM and PM (the US and a few more). */
const H24 = (() => {
  try {
    const { hourCycle } = new Intl.DateTimeFormat(undefined, { hour: 'numeric' }).resolvedOptions()
    return hourCycle === 'h23' || hourCycle === 'h24'
  } catch {
    return false
  }
})()
const pad = (n: number) => String(n).padStart(2, '0')
/** A time of day ("15:47") as this browser shows one: "3:47 PM", or "15:47" with a 24-hour clock. */
export function clock(t: string) {
  const [h, m = '00'] = t.split(':')
  const n = Number(h)
  return H24 ? `${pad(n)}:${m}` : `${n % 12 || 12}:${m} ${n < 12 ? 'AM' : 'PM'}`
}
/** "18–21" as "from 6:00 PM to 9:00 PM". */
export function hoursText(hours: string) {
  const [from, to] = hours.split('–').map((h) => clock(h === '24' ? '00' : h))
  return `from ${from} to ${to}`
}
/** When such hours start, as a time field takes it: "18:00". */
export function startOf(hours: string) {
  const [h, m = '00'] = hours.split('–')[0].split(':')
  return `${h.padStart(2, '0')}:${m}`
}
/** Such hours on the clock of another place. */
export function hoursThere(hours: string, there: string, tz: string) {
  const day = zoned(new Date(), tz).date
  const at = (t: string) => {
    const [h, m = '00'] = t.split(':')
    return zoned(fromZoned(day, `${pad(Number(h) % 24)}:${m}`, tz), there).time
  }
  return hours.split('–').map(at).join('–')
}
/** Words the server wrote, with their times of day as this browser shows them. Quoted ones stay. */
export const ownClock = (words: string) =>
  words.replace(/“[^”]*”|\b(\d{1,2}):(\d\d) ([AP])M\b/g, (all, h, m, half) =>
    h ? clock(`${(Number(h) % 12) + (half === 'P' ? 12 : 0)}:${m}`) : all,
  )
export const hourLabel = (h: number) =>
  H24 ? `${pad(h)}:00` : `${h % 12 || 12} ${h < 12 ? 'AM' : 'PM'}`

const DOW = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']
const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
export function parts(iso: string) {
  const d = new Date(iso + 'T00:00:00Z')
  return {
    dow: DOW[d.getUTCDay()],
    num: d.getUTCDate(),
    mon: MON[d.getUTCMonth()],
    dowIdx: d.getUTCDay(),
    month: d.getUTCMonth(),
    year: d.getUTCFullYear(),
  }
}
const MONTH = new Intl.DateTimeFormat('en-US', { month: 'long', year: 'numeric', timeZone: 'UTC' })
/** "November 2026", the month `iso` is in. */
export const monthName = (iso: string) => MONTH.format(new Date(iso))
export function today(tz: string) {
  return zoned(new Date(), tz).date
}
export function dayLabel(iso: string, tz: string) {
  const t = today(tz)
  if (iso === t) return 'Today'
  if (iso === addDays(t, 1)) return 'Tomorrow'
  if (iso === addDays(t, -1)) return 'Yesterday'
  const p = parts(iso)
  return `${p.dow}, ${p.mon} ${p.num}${otherYear(p.year, tz)}`
}
/** ", 2027" for a date outside this year, so last December never reads as this one. */
const otherYear = (year: number, tz: string) =>
  String(year) === today(tz).slice(0, 4) ? '' : `, ${year}`
export function when(d: Date, tz: string) {
  const z = zoned(d, tz)
  return `${dayLabel(z.date, tz)}, ${clock(z.time)}`
}
const inText = (day: string) => day.replace(/^(Today|Tomorrow|Yesterday)/, (w) => w.toLowerCase())
/** when(), inside a sentence: "Moved to today, 2 PM". */
export const whenInText = (d: Date, tz: string) => inText(when(d, tz))
export const dayInText = (iso: string, tz: string) => inText(dayLabel(iso, tz))
export function shortDate(d: Date, tz: string) {
  return dateText(zoned(d, tz).date, tz)
}
/** "Nov 26", or "Nov 26, 2027" in another year. */
export function dateText(iso: string, tz: string) {
  const p = parts(iso)
  return `${p.mon} ${p.num}${otherYear(p.year, tz)}`
}
export function ago(d: Date | null | undefined) {
  if (!d) return 'Never'
  // Whole units, rounded down: 59 minutes is "59 min ago", never "60 min" or "1 hours".
  const min = Math.floor((Date.now() - d.getTime()) / 60_000)
  if (min < 1) return 'Just now'
  if (min < 60) return `${min} min ago`
  if (min < 1440) return `${plural(Math.floor(min / 60), 'hour')} ago`
  return `${plural(Math.floor(min / 1440), 'day')} ago`
}
/** Comments can be hidden, or posts found, by words on one of these. */
export const hasInboxRules = (cs: { hide?: boolean; watch?: boolean }[]) =>
  cs.some((c) => c.hide || c.watch)

/** Next to a platform tile, which already says the platform: the account's own name once connected. */
export const accountName = (c: { name: string; account: { name: string } | null }) =>
  c.account?.name ?? c.name

export function names(cs: { name: string }[]) {
  const all = cs.map((c) => c.name)
  return andList(all.length > 6 ? [...all.slice(0, 4), `${all.length - 4} others`] : all)
}

/**
 * What could not be read, by its reason: the same one often stops several channels. Several places
 * out of reach at once is this server without internet, not one of them.
 */
export function byReason(failed: { name: string; error: string }[]) {
  const away = failed.filter((f) => f.error.startsWith('Could not reach '))
  const why = (f: (typeof failed)[number]) =>
    new Set(away.map((x) => x.error)).size > 1 && away.includes(f)
      ? 'The server could not reach them. Check its internet connection.'
      : f.error
  return [...new Set(failed.map(why))].map((error) => ({
    names: names(failed.filter((f) => why(f) === error)),
    error,
  }))
}

const letters = new Intl.Segmenter()
/** The first letter for an avatar, whole even when it is an emoji or an accented letter: "😀 Bob" gives "😀", "#news" "N". */
export const initial = (name: string) =>
  letters
    .segment(name.trim().replace(/^#(?=.)/, ''))
    .containing(0)
    ?.segment.toUpperCase() ?? '?'

/** The file types the media library keeps (see src/app/services/media.ts). */
export const IMAGE_TYPES = 'image/jpeg,image/png,image/gif,image/webp'
/** What the photo picker offers: an AVIF, as many web pages use, and an iPhone photo (HEIC) become a
 * JPEG, a drawing (SVG) a PNG. An iPhone makes that JPEG itself, as long as HEIC is not in this list. */
export const PHOTO_TYPES = `${IMAGE_TYPES},image/avif,image/svg+xml${IOS ? '' : ',image/heic,.heic'}`
/** Beside photos and videos: each page of a PDF goes up as a photo. */
export const PDF_TYPE = 'application/pdf'
/** A recording as MKV or TS goes up as an MP4, and so does a sound. */
export const VIDEO_TYPES =
  'video/mp4,video/quicktime,video/webm,.mkv,.ts,.mp3,.m4a,.wav,.ogg,.opus,.aac,.flac'

/**
 * Where words not sent yet are kept: with the tab on a computer, where each may write its own post.
 * A phone or an installed app ends when the system likes, and what was kept with the tab ends with
 * it, so there they are kept for good.
 */
export const wordsStore = () =>
  matchMedia('(pointer: coarse), (display-mode: standalone)').matches
    ? localStorage
    : sessionStorage

/** Phone width, where a conversation or file takes the place of its list, instead of beside it. */
export const isPhone = () => matchMedia('(max-width: 640px)').matches

/**
 * Brings a list's detail (an opened conversation, file or account) into view: always on a phone;
 * elsewhere only when it is out of view or low in the window, as when it wraps under the list.
 */
export function showDetail(el: HTMLElement | null) {
  const top = el?.getBoundingClientRect().top ?? 0
  if (el && (isPhone() || top < 0 || top > innerHeight / 2)) el.scrollIntoView({ block: 'start' })
}

/** As a `ref`: what a press brings up or picks comes into view, if it is beyond the edge. */
export const inView = (el: HTMLElement | null) => el?.scrollIntoView({ block: 'nearest' })

/** "1 post", "3 posts". */
export const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`
/** In the units channel limits use (1 MB = 1,000,000 bytes), so a file over one never looks under. */
export function bytes(n: number) {
  if (n < 1000) return `${n} B`
  if (n < 1e6) return `${Math.round(n / 1000)} KB`
  if (n < 1e9) return `${(Math.ceil(n / 1e5) / 10).toFixed(1)} MB`
  return `${(Math.ceil(n / 1e8) / 10).toFixed(1)} GB`
}
/** 1234 -> 1.2K, 9960 -> 10K (not 10.0K), 56789 -> 57K, 999600 -> 1.0M (not 1000K). */
export const fmtN = (n: number) =>
  n >= 999_500
    ? (n / 1e6).toFixed(1) + 'M'
    : n >= 9950
      ? Math.round(n / 1e3) + 'K'
      : n >= 1e3
        ? (n / 1e3).toFixed(1) + 'K'
        : String(n)

/** Channels a post can go to: connected, or about to be. */
export const canPost = (c: Pick<Channel, 'status'>) =>
  c.status === 'ok' || c.status === 'ready' || c.status === 'expired'

/** A save key: a save sent again with it makes nothing twice. */
export const newKey = () =>
  Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) =>
    b.toString(16).padStart(2, '0'),
  ).join('')

/** The server's rule: a post that went out is fixed; Write changes any other post, Draft only drafts. */
export const canChangePost = (scope: Scope, status: Post['status']) =>
  status !== 'published' &&
  status !== 'publishing' &&
  status !== 'deleting' &&
  (allows(scope, 'write') || (allows(scope, 'draft') && status === 'draft'))

/** Posts change by themselves only around publish time: lists look every 2 s then, else every 30 s. */
export const pollPosts = (s: State) => (s.publishingSoon ? 2000 : 30_000)

/** Post time: scheduled or published, else last edit (drafts). */
export const postAt = (p: Post) => p.publishedAt ?? p.scheduledAt ?? p.updatedAt
/** Posts by the day they sit on, each with its zoned date and time as `at`. '': no time yet. */
export const postsByDay = <P extends Post>(ps: P[], tz: string) =>
  Map.groupBy(
    ps.map((p) => ({ ...p, at: zoned(postAt(p), tz) })),
    (p) => (p.status === 'draft' && !p.scheduledAt ? '' : p.at.date),
  )
/** What a post says, for a card or a row: without words, the name of its first photo or video. */
export const postText = (p: Post) => {
  const text = withoutMarkdown(says(p.text, ownWords(p), p.thread))
  return p.story ? `Story${text ? `: ${text}` : ''}` : text || p.media[0]?.name || '(no text)'
}
/** What this device's own clock says then ("4:00 AM"), when that is another time: someone away. */
export function timeHere(d: Date, tz: string) {
  const here = zoned(d, new Intl.DateTimeFormat().resolvedOptions().timeZone)
  const there = zoned(d, tz)
  if (here.date === there.date) return here.time === there.time ? null : clock(here.time)
  return `${parts(here.date).dow} ${clock(here.time)}`
}
export const tzLabel = (tz: string) => tz.replace(/_/g, ' ')
/** "New York" of America/New_York. */
export const placeOf = (tz: string) => tzLabel(tz).split('/').at(-1)!
/** What the clock says then in another place: "9:00 AM", with the day where that is another. */
export function timeThere(d: Date, there: string, tz: string) {
  const at = zoned(d, there)
  return `${at.date === zoned(d, tz).date ? '' : `${parts(at.date).dow} `}${clock(at.time)}`
}
/** The first day of the month `n` months from the one `iso` is in. */
export function addMonths(iso: string, n: number) {
  const p = parts(iso)
  return new Date(Date.UTC(p.year, p.month + n, 1)).toISOString().slice(0, 10)
}

export {
  countFor,
  filesPerPart,
  onChannel,
  tidyThread,
  warningLength,
  linksOnX,
  MAX_ALT,
  MAX_FILES,
  MAX_THREAD,
  MAX_UPLOAD,
  PIECE,
  PLAIN,
  askFor,
  textFor,
  toThread,
  withMention,
} from '../app/platforms/count'
import { andList } from '../core/words'
