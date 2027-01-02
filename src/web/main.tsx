import './older-browsers'

import { QueryClientProvider, useQuery } from '@tanstack/react-query'
import * as React from 'react'
import { createRoot } from 'react-dom/client'

import {
  type AppCtx,
  channelsFor,
  Ctx,
  labelFor,
  OfflineBar,
  PageLink,
  RouteCtx,
  useApp,
  useRoute,
} from './ctx'
import {
  allows,
  BASE,
  codeFrom,
  errMsg,
  orpc,
  pollPosts,
  pushAgain,
  queryClient,
  refresh,
  SCOPE_LABEL,
  wordsFrom,
} from './lib'
import { AddFiles } from './pages/AddFiles'
import { Analytics } from './pages/Analytics'
import { Calendar } from './pages/Calendar'
import { type ComposeInit, Composer } from './pages/Composer'
import { Connect } from './pages/Connect'
import { Inbox } from './pages/Inbox'
import { Media } from './pages/Media'
import { Queue } from './pages/Queue'
import { Settings } from './pages/Settings'
import { Setup } from './pages/Setup'
import { Shared } from './pages/Shared'
import { SharedReport } from './pages/SharedReport'
import { Sheet } from './pages/Sheet'
import { SignInFor, SignInForAll } from './pages/SignInFor'
import { Unlock, Unreachable } from './pages/Unlock'
import { afterStep, Brand, dropOldSteps, Icon, Toasts, WaitBar, Waiting } from './ui'
import { dropUnsent, leftWriting } from './unsent'
import { droppedIn, planIn } from './uploads'

const SHOW = `${BASE}show`
/**
 * The server this page came from: once it restarts (an upgrade, a restore), the next move loads the
 * page again. A page kept for offline use came from the server that served it then.
 */
let firstBoot = document.querySelector<HTMLMetaElement>('meta[name=boot]')?.content
let restarted = false

const pathNow = () =>
  location.pathname.startsWith(BASE) ? location.pathname.slice(BASE.length) : ''

function Root() {
  const [path, setPath] = React.useState(pathNow)
  const [visit, setVisit] = React.useState(0)
  React.useEffect(() => {
    const f = () => setPath(pathNow())
    addEventListener('popstate', f)
    return () => removeEventListener('popstate', f)
  }, [])
  const go = React.useCallback(
    (p: string) =>
      // After a dialog just closed has stepped back off its step (see Modal).
      afterStep(() => {
        if (restarted) return location.assign(BASE + p)
        // Of a conversation or file open in place of its list, or a dialog that closes: its step is the
        // one that goes.
        const over = !!(history.state?.over || history.state?.dialog)
        // The page already open (a tab tapped again) stays as it is, on its week or tab, with no
        // step for Back.
        if (!p.includes('?') && BASE + p === location.pathname)
          return over ? history.back() : scrollTo(0, 0)
        if (over || BASE + p === location.pathname + location.search)
          history.replaceState(null, '', BASE + p)
        else history.pushState(null, '', BASE + p)
        setPath(p.split('?')[0])
        setVisit((n) => n + 1)
        scrollTo(0, 0)
      }),
    [],
  )
  // Changes only on sign-in and sign-out, which refetch it; a revoked session fails `state`, which does too.
  // No answer at all (offline, server down) is not signed out: it asks again until there is one.
  const me = useQuery({
    ...orpc.auth.me.queryOptions(),
    staleTime: Infinity,
    // The sign-in screen asks again on coming back: a sign-in in another tab opens the app.
    refetchOnWindowFocus: (q) => (q.state.data?.signedIn ? false : 'always'),
    refetchInterval: (q) => (q.state.status === 'error' ? 5000 : false),
  })
  // Opened with a sign-in code from a QR code: asked about also where someone is signed in already.
  const [code, setCode] = React.useState(() => !!codeFrom(location.hash))
  if (me.isLoading && !unanswered(me)) return <Waiting />
  return (
    <RouteCtx.Provider value={{ path, go, visit }}>
      {me.data?.signedIn && !code ? (
        <Signed />
      ) : me.data ? (
        <Unlock signedIn={me.data.signedIn} close={() => setCode(false)} />
      ) : (
        <Unreachable retry={() => me.refetch()} />
      )}
      <Toasts />
      <WaitBar />
    </RouteCtx.Provider>
  )
}

/** Failed at least once: said from the first failure, and kept while it asks again. */
const unanswered = (q: { failureCount: number; errorUpdateCount: number }) =>
  q.failureCount > 0 || q.errorUpdateCount > 0

function Signed() {
  // Coming back to the tab always asks again, so a restarted server (an upgrade, a restore) is seen.
  const st = useQuery({
    ...orpc.state.queryOptions(),
    // As often as the post lists, so counts, badges and the failed bar match them.
    // Not loaded yet because it failed: ask again soon, as for `me`.
    refetchInterval: (q) =>
      q.state.data ? pollPosts(q.state.data) : q.state.status === 'error' ? 5000 : 30_000,
    refetchOnWindowFocus: 'always',
  })
  // The counts changed (a post went out or failed, or another device changed one): the lists
  // look again now, not at their next poll, which may already be the slow one.
  const counts = JSON.stringify(st.data?.counts)
  const seenCounts = React.useRef(counts)
  React.useEffect(() => {
    if (seenCounts.current === counts) return
    const first = seenCounts.current === undefined
    seenCounts.current = counts
    if (!first) void refresh(orpc.posts.key())
  }, [counts])
  // A reply the badge counts is in the Inbox list too, not only at its next poll.
  const unread = st.data?.unread
  const seenUnread = React.useRef(unread)
  React.useEffect(() => {
    if (seenUnread.current === unread) return
    seenUnread.current = unread
    void refresh(orpc.inbox.threads.key())
  }, [unread])
  const boot = st.data?.boot
  React.useEffect(() => {
    firstBoot ??= boot
    restarted = !!boot && boot !== firstBoot
  }, [boot])
  const [comp, setComp] = React.useState<ComposeInit | null>(null)
  const who = st.data?.actor.id
  React.useEffect(() => void (who && pushAgain(who)), [who])
  const [show, setShowState] = React.useState(() => {
    try {
      return localStorage.getItem(SHOW) ?? 'all'
    } catch {
      return 'all'
    }
  })
  React.useEffect(() => {
    try {
      localStorage.setItem(SHOW, show)
    } catch {}
  }, [show])
  // A group, channel or label deleted is forgotten: a new channel may get the same id later.
  if (st.data && show !== 'all' && !channelsFor(st.data, show) && !labelFor(st.data, show))
    setShowState('all')
  const { path, go } = useRoute()
  const tab = path.split('/')[0]
  const s = st.data
  // The same value while nothing in it changed: opening the composer does not draw the page
  // behind it again, which takes seconds on a slow phone with a full calendar.
  const ctx = React.useMemo((): AppCtx | null => {
    if (!s) return null
    const scope = s.actor.scope
    const showChannels = channelsFor(s, show)
    const showLabel = labelFor(s, show)
    const alike = {
      ...(showChannels && { channels: showChannels }),
      ...(showLabel && { label: showLabel }),
    }
    return {
      state: s,
      scope,
      canDraft: allows(scope, 'draft'),
      canWrite: allows(scope, 'write'),
      canFull: scope === 'full',
      tz: s.general.timezone,
      // Calendar and Queue show a group, a channel or a label: a new post made there is one of them.
      compose: (init = {}) => {
        const file = planIn(init.files)
        if (file) return setComp({ plan: { file, channels: alike.channels } })
        setComp(['', 'queue'].includes(tab) ? { ...alike, ...init } : init)
      },
      // A deleted one shows every channel again.
      show: showChannels || showLabel ? show : 'all',
      showChannels,
      showLabel,
      setShow: setShowState,
    }
  }, [s, show, tab])
  // The first load failed (a bad connection, a restarting server): say so, not a blank page.
  if (!s || !ctx)
    return unanswered(st) || st.isPaused ? <Unreachable retry={() => st.refetch()} /> : <Waiting />
  return (
    <Ctx.Provider value={ctx}>
      {path === 'oauth/authorize' ? (
        <Connect />
      ) : !s.setupDone && ctx.canFull ? (
        <Setup />
      ) : (
        <>
          <Shell />
          {comp &&
            (comp.plan === undefined ? (
              <Composer init={comp} onClose={() => setComp(null)} />
            ) : (
              <Sheet
                rows={comp.plan.text}
                from={comp.plan.file}
                channels={comp.plan.channels}
                onAdded={(isOpen) => {
                  dropUnsent(comp.plan!.unsent ?? null)
                  if (isOpen) go('queue?filter=draft')
                }}
                onClose={() => setComp(null)}
              />
            ))}
        </>
      )}
    </Ctx.Provider>
  )
}

const TABS = [
  ['', 'Calendar', 'cal', Calendar],
  ['queue', 'Queue', 'list', Queue],
  ['media', 'Media', 'image', Media],
  ['inbox', 'Inbox', 'inbox', Inbox],
  ['analytics', 'Analytics', 'chart', Analytics],
  ['settings', 'Settings', 'gear', Settings],
] as const

const Shell = React.memo(() => {
  const { path, visit } = useRoute()
  const { state, scope, canDraft, compose } = useApp()
  const tab = path.split('/')[0]
  const cur = TABS.find((t) => t[0] === tab) ?? TABS[0]
  const Page = cur[3]
  React.useEffect(() => {
    document.title = `${cur[1]} · ${state.general.workspaceName}`
  }, [cur, state.general.workspaceName])
  // What waits for the person shows on the app icon too (Safari and installed PWAs): unread replies,
  // and posts to post by hand.
  const byHand = state.waiting.map((w) => `by-hand-${w.id}-${w.channelId}`)
  React.useEffect(() => {
    const nav = navigator as any
    const n = state.unread + byHand.length
    ;(n ? nav.setAppBadge?.(n) : nav.clearAppBadge?.())?.catch?.(() => {})
    // Done: the notification about it goes too.
    const over = (tag: string) =>
      tag === 'inbox' ? !state.unread : tag.startsWith('by-hand-') && !byHand.includes(tag)
    navigator.serviceWorker
      ?.getRegistration()
      .then((r) => r?.getNotifications())
      .then((list) => list?.forEach((n) => over(n.tag) && n.close()))
      .catch(() => {})
  }, [state.unread, byHand.join()])
  // Opened from a notification or a deep link: ?post=<id>. Opened once: a reload keeps the page.
  React.useEffect(() => {
    const words = wordsFrom(location.hash)
    if (words) {
      if (canDraft) compose({ text: words })
      return history.replaceState(history.state, '', location.pathname + location.search)
    }
    const q = new URLSearchParams(location.search)
    const id = q.get('post')
    if (!id) {
      // Loaded again while a post was being written: on with it.
      const left = canDraft && leftWriting()
      if (left) compose(left)
      return
    }
    compose({ id })
    q.delete('post')
    history.replaceState(
      history.state,
      '',
      location.pathname + (String(q) && `?${q}`) + location.hash,
    )
  }, [])
  const failed = state.counts.failed
  /** Files dropped on the Calendar or the Queue, while no window is open, are for a new post. */
  const isForNew = (e: React.DragEvent) =>
    canDraft &&
    (Page === Calendar || Page === Queue) &&
    !e.defaultPrevented &&
    e.dataTransfer.types.includes('Files') &&
    !document.querySelector('.cm-backdrop')
  return (
    <div
      className="e-page"
      onDragOver={(e) => isForNew(e) && e.preventDefault()}
      onDrop={(e) => {
        if (!isForNew(e)) return
        e.preventDefault()
        const { files } = droppedIn(e.dataTransfer)
        if (files.length) compose({ files })
      }}
    >
      <header className="e-top">
        <div className="e-top-in">
          <Brand />
          <nav className="e-nav" aria-label="Main">
            {TABS.map(([id, label, icon]) => (
              <PageLink
                key={id}
                to={id}
                on={cur[0] === id}
                className={cur[0] === id ? 'nav nav-on' : 'nav'}
              >
                <Icon n={icon} />
                <span>{label}</span>
                {id === 'queue' && (
                  <span className="nav-n">{state.counts.scheduled + state.counts.publishing}</span>
                )}
                {id === 'queue' && failed > 0 && (
                  <span className="nav-f" aria-label={`${failed} failed`}>
                    {failed}
                  </span>
                )}
                {id === 'inbox' && state.unread > 0 && (
                  <span className="nav-b" aria-label={`${state.unread} unread`}>
                    {state.unread}
                  </span>
                )}
              </PageLink>
            ))}
          </nav>
          <span className="grow"></span>
          {scope !== 'full' && (
            <span className="scope-chip" title="This session was signed in with limited access">
              {SCOPE_LABEL[scope]}
            </span>
          )}
          <span className="e-host mono">{new URL(state.baseUrl).host}</span>
          {canDraft && (
            <button type="button" className="btn primary sm" onClick={() => compose()}>
              <Icon n="plus" /> New post
            </button>
          )}
        </div>
      </header>
      <main className="e-wrap">
        <h1 id="page-title" className="serif e-pt" tabIndex={-1}>
          {cur[1]}
        </h1>
        <OfflineBar />
        <Broken path={path}>
          {/* "queue?filter=draft" opens the drafts on the Queue too. */}
          <Page key={Page === Queue ? visit : undefined} />
        </Broken>
      </main>
    </div>
  )
})

// A file dropped beside its place would open in this tab, in place of the app.
for (const kind of ['dragover', 'drop'] as const)
  document.addEventListener(kind, (e) => {
    if (e.defaultPrevented || !e.dataTransfer?.types.includes('Files')) return
    e.preventDefault()
    e.dataTransfer.dropEffect = 'none'
  })

// ---- PWA: service worker scoped to the base path ----
// Where the browser allows one: https, or this computer (localhost, *.localhost, 127.x, [::1]).
if ('serviceWorker' in navigator && isSecureContext) {
  navigator.serviceWorker?.register(BASE + 'sw.js', { scope: BASE }).catch(() => {})
  // A tapped notification, in a window its worker cannot move (after a hard reload).
  navigator.serviceWorker.addEventListener('message', (e) => {
    const url = e.data?.open
    if (typeof url === 'string' && url.startsWith(location.origin + BASE)) location.assign(url)
  })
}

/**
 * A screen that fails to draw says so, instead of leaving a blank page. On a page of the app (`path`)
 * the others still open.
 */
class Broken extends React.Component<
  { path?: string; children: React.ReactNode },
  { path?: string; err?: unknown }
> {
  override state: { path?: string; err?: unknown } = {}
  static getDerivedStateFromError(err: unknown) {
    return { err }
  }
  static getDerivedStateFromProps({ path }: { path?: string }, was: { path?: string }) {
    return path === was.path ? null : { path, err: undefined }
  }
  override render() {
    const { path, children } = this.props
    if (!this.state.err) return children
    const why = errMsg(this.state.err)
    const reload = (
      <button type="button" className="btn primary" onClick={() => location.reload()}>
        Reload
      </button>
    )
    if (path !== undefined)
      return (
        <div className="empty">
          <p>This page cannot be shown: {why}</p>
          {reload}
        </div>
      )
    return (
      <div className="e-login">
        <main className="e-lmain">
          <h1 className="serif e-h1">Something went wrong</h1>
          <p className="muted e-lead">{why}</p>
          {reload}
        </main>
      </div>
    )
  }
}

// Signed in here before, so likely still: asked for beside who you are, not after it, which opens
// the app one round trip sooner on a slow line.
try {
  if (localStorage.getItem(SHOW)) void queryClient.prefetchQuery(orpc.state.queryOptions())
} catch {}
await dropOldSteps()
createRoot(document.getElementById('root')!).render(
  <Broken>
    <QueryClientProvider client={queryClient}>
      {pathNow().startsWith('p/report-') ? (
        <SharedReport link={pathNow().slice(2)} />
      ) : pathNow().startsWith('p/') ? (
        <Shared link={pathNow().slice(2)} />
      ) : pathNow().startsWith('c/g-') ? (
        <SignInForAll link={pathNow().slice(2)} />
      ) : pathNow().startsWith('c/') ? (
        <SignInFor link={pathNow().slice(2)} />
      ) : pathNow().startsWith('u/') ? (
        <AddFiles pass={pathNow().slice(2)} />
      ) : (
        <Root />
      )}
    </QueryClientProvider>
  </Broken>,
)
