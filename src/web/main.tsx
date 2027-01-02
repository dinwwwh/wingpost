import './older-browsers'

import { QueryClientProvider } from '@tanstack/react-query'
import { createRoot } from 'react-dom/client'

import { BASE, orpc, pathNow, queryClient, SHOW } from './lib'
import { Broken, dropOldSteps } from './ui'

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

/** Each page for others, behind a link, is loaded by itself: it opens in half the time of the app. */
async function page() {
  const on = pathNow()
  const link = on.slice(2)
  if (on.startsWith('p/report-')) {
    const { SharedReport } = await import('./pages/SharedReport')
    return <SharedReport link={link} />
  }
  if (on.startsWith('p/')) {
    const { Shared } = await import('./pages/Shared')
    return <Shared link={link} />
  }
  if (on.startsWith('c/')) {
    const { SignInFor, SignInForAll } = await import('./pages/SignInFor')
    return on.startsWith('c/g-') ? <SignInForAll link={link} /> : <SignInFor link={link} />
  }
  if (on.startsWith('u/')) {
    const { AddFiles } = await import('./pages/AddFiles')
    return <AddFiles pass={link} />
  }
  // Signed in here before, so likely still: asked for beside who you are, not after it, which opens
  // the app one round trip sooner on a slow line.
  try {
    if (localStorage.getItem(SHOW)) void queryClient.prefetchQuery(orpc.state.queryOptions())
  } catch {}
  const { App } = await import('./App')
  return <App />
}

const shown = await page()
await dropOldSteps()
createRoot(document.getElementById('root')!).render(
  <Broken>
    <QueryClientProvider client={queryClient}>{shown}</QueryClientProvider>
  </Broken>,
)
