import { createORPCClient } from '@orpc/client'
import { RPCLink } from '@orpc/client/fetch'
import type { RouterClient } from '@orpc/server'
import { createTanstackQueryUtils } from '@orpc/tanstack-query'
import { QueryClient } from '@tanstack/react-query'

import { addDays, fromZoned, zoned } from '../app/time'
import type { AppRouter } from '../main'

export { addDays, fromZoned, zoned }

/** The app's base path, from the <base href> the server injects ("/" or "/wp/"). */
export const BASE = new URL(document.baseURI).pathname
export const url = (p: string) => new URL(p, document.baseURI).toString()

const link = new RPCLink({ origin: location.origin, url: BASE + 'api/rpc' } as any)
export const api: RouterClient<AppRouter> = createORPCClient(link)
export const orpc = createTanstackQueryUtils(api)
export const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      staleTime: 10_000,
      refetchOnWindowFocus: true,
      retry: (n, e: any) => n < 2 && e?.status !== 401 && e?.status !== 403,
    },
  },
})
/** After any change, refetch what is on screen. The app is small, so this is cheap and always right. */
export const refresh = () => queryClient.invalidateQueries()

export type State = Awaited<ReturnType<typeof api.state>>
export type Post = Awaited<ReturnType<typeof api.posts.get>>
export type Channel = Awaited<ReturnType<typeof api.channels.list>>[number]
export type Scope = 'read' | 'draft' | 'write' | 'full'
export const SCOPES: Scope[] = ['read', 'draft', 'write', 'full']

/** Commands are shown for Docker or Podman (same image, same names as the README). */
export const RUNTIMES = ['docker', 'podman'] as const
export type Runtime = (typeof RUNTIMES)[number]
export const RUNTIME_LABEL: Record<Runtime, string> = { docker: 'Docker', podman: 'Podman' }
export const IMAGE = 'ghcr.io/dinwwwh/wingpost:latest'
export const codeCmd = (rt: Runtime) => `${rt} exec -it wingpost wingpost access-code`
/** Docker or Podman, as last picked on this browser. */
export function runtime(): Runtime {
  try {
    return localStorage.getItem(`${BASE}runtime`) === 'podman' ? 'podman' : 'docker'
  } catch {
    return 'docker'
  }
}
export function setRuntime(rt: Runtime) {
  try {
    localStorage.setItem(`${BASE}runtime`, rt)
  } catch {}
}

const RANK: Record<Scope, number> = { read: 0, draft: 1, write: 2, full: 3 }
/** True when `have` covers `need`. */
export const allows = (have: Scope, need: Scope) => RANK[have] >= RANK[need]

export const SCOPE_LABEL: Record<Scope, string> = {
  read: 'Read',
  draft: 'Draft',
  write: 'Write',
  full: 'Full',
}
export const SCOPE_HELP: Record<Scope, string> = {
  read: 'Can look at the calendar, queue, inbox and analytics. Cannot change anything.',
  draft: 'Can also write drafts. Cannot publish, schedule, reply or change settings.',
  write: 'Can also schedule, publish and reply. Cannot change settings.',
  full: 'Can do everything, including channels, access, backups and MCP tokens.',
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
}

export const errMsg = (e: unknown) => (e as any)?.message ?? String(e)

export function t12(t: string) {
  const [h, m = '00'] = t.split(':')
  const n = Number(h)
  return `${n % 12 || 12}:${m} ${n < 12 ? 'AM' : 'PM'}`
}
export const hourLabel = (h: number) => `${h % 12 || 12} ${h < 12 ? 'AM' : 'PM'}`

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
export function today(tz: string) {
  return zoned(new Date(), tz).date
}
export function dayLabel(iso: string, tz: string) {
  const t = today(tz)
  if (iso === t) return 'Today'
  if (iso === addDays(t, 1)) return 'Tomorrow'
  if (iso === addDays(t, -1)) return 'Yesterday'
  const p = parts(iso)
  return `${p.dow}, ${p.mon} ${p.num}`
}
export function when(d: Date, tz: string) {
  const z = zoned(d, tz)
  return `${dayLabel(z.date, tz)}, ${t12(z.time)}`
}
export function shortDate(d: Date, tz: string) {
  const p = parts(zoned(d, tz).date)
  return `${p.mon} ${p.num}`
}
export function ago(d: Date | null | undefined) {
  if (!d) return 'Never'
  const s = Math.round((Date.now() - d.getTime()) / 1000)
  if (s < 60) return 'Just now'
  if (s < 3600) return `${Math.round(s / 60)} min ago`
  if (s < 86400) return `${Math.round(s / 3600)} hours ago`
  return `${Math.round(s / 86400)} days ago`
}
export function bytes(n: number) {
  if (n < 1024) return `${n} B`
  if (n < 1024 ** 2) return `${Math.round(n / 1024)} KB`
  if (n < 1024 ** 3) return `${(n / 1024 ** 2).toFixed(1)} MB`
  return `${(n / 1024 ** 3).toFixed(1)} GB`
}
export const fmtN = (n: number) =>
  n >= 1e6
    ? (n / 1e6).toFixed(1) + 'M'
    : n >= 1e4
      ? Math.round(n / 1e3) + 'K'
      : n >= 1e3
        ? (n / 1e3).toFixed(1) + 'K'
        : String(n)

/** Post time: scheduled or published, else last edit (drafts). */
export const postAt = (p: Post) => p.publishedAt ?? p.scheduledAt ?? p.updatedAt

export { countFor, shownFor } from '../app/platforms/count'
