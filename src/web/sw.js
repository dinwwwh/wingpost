// Wingpost service worker. Scope is the server's base path (the folder this file is served from).
const VERSION = '__VERSION__'
const BASE = new URL('./', self.location).pathname
// Its own cache: another Wingpost on this domain (at another path) keeps its own. A path never has
// a bare space, so one path's name never starts another's.
const SHELL = `shell ${BASE} ${VERSION}`
// This app's own page, not the one at the new path after a move (a redirect).
// The page writes its path escaped for HTML: of what a path can hold, only & and ' change.
const mine = (html) =>
  html.includes(`<base href="${BASE.replaceAll('&', '&amp;').replaceAll("'", '&#x27;')}">`)

// Cache the page and the scripts and styles it loads, so the app opens offline from the first visit.
self.addEventListener('install', (e) => {
  e.waitUntil(
    (async () => {
      const c = await caches.open(SHELL)
      const page = await fetch(BASE, { cache: 'no-store' })
      const html = await page.clone().text()
      const assets = [...html.matchAll(/(?:src|href)="\.?\/?(assets\/[^"]+)"/g)].map(
        (m) => BASE + m[1],
      )
      if (mine(html)) await c.put(BASE, page)
      await c.addAll([...new Set(assets), `${BASE}manifest.webmanifest`, `${BASE}favicon.svg`])
      await self.skipWaiting()
    })(),
  )
})

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys
            // Older copies of this one, and those named before caches had the path.
            .filter(
              (k) => k !== SHELL && (k.startsWith(`shell ${BASE} `) || k.startsWith('shell-')),
            )
            .map((k) => caches.delete(k)),
        ),
      )
      .then(() => self.clients.claim()),
  )
})

self.addEventListener('fetch', (e) => {
  const req = e.request
  if (req.method !== 'GET') return
  const url = new URL(req.url)
  if (url.origin !== self.location.origin || !url.pathname.startsWith(BASE)) return
  const path = url.pathname.slice(BASE.length)
  // API, media, MCP and OAuth always go to the network.
  if (/^(api\/|media\/|mcp|oauth\/)/.test(path)) return
  // Hashed assets: cache first.
  if (path.startsWith('assets/')) {
    e.respondWith(
      caches.open(SHELL).then(
        async (c) =>
          (await c.match(req)) ??
          fetch(req).then((r) => {
            if (r.ok) void c.put(req, r.clone())
            return r
          }),
      ),
    )
    return
  }
  // Pages: network first, fall back to the cached shell when offline, or when a proxy in front
  // answers for a server that is down (502-504, Cloudflare 520-530): the app then says so and comes back by itself.
  if (req.mode === 'navigate') {
    const shell = async (r) =>
      (await (await caches.open(SHELL)).match(BASE)) ?? r ?? Response.error()
    e.respondWith(
      fetch(req)
        .then((r) => {
          if ((r.status >= 502 && r.status <= 504) || (r.status >= 520 && r.status <= 530))
            return shell(r)
          // Clone now: the browser starts reading the body as soon as this returns.
          if (r.ok && r.headers.get('content-type')?.includes('text/html')) {
            const copy = r.clone()
            void (async () => {
              const html = await copy.text()
              if (mine(html)) await (await caches.open(SHELL)).put(BASE, new Response(html, copy))
            })()
          }
          return r
        })
        .catch(() => shell()),
    )
  }
})

// Times of day as this device shows them, as `ownClock` in lib.ts does. Quoted words stay.
const { hourCycle } = new Intl.DateTimeFormat(undefined, { hour: 'numeric' }).resolvedOptions()
const H24 = hourCycle?.startsWith('h2')
const ownClock = (words) =>
  words.replace(/“[^”]*”|\b(\d{1,2}):(\d\d) ([AP])M\b/g, (all, h, m, half) =>
    H24 && h ? `${`${(h % 12) + (half === 'P' ? 12 : 0)}`.padStart(2, '0')}:${m}` : all,
  )

self.addEventListener('push', (e) => {
  // Safari reads the message itself (`declared` in push.ts) and hands over the notification.
  const { notification: n, app_badge: badge } = e.notification
    ? { notification: e.notification, app_badge: e.appBadge }
    : e.data.json()
  const show = async () => {
    // A newer one takes the place of the one before it under the same tag (more replies). iPhones
    // keep both (webkit.org/b/258922), so the older one is closed here.
    const old = n.tag
      ? await self.registration.getNotifications({ tag: n.tag }).catch(() => [])
      : []
    for (const o of old) o.close()
    await self.registration.showNotification(n.title, {
      body: ownClock(n.body || ''),
      tag: n.tag,
      // It alerts again.
      renotify: !!n.tag,
      data: { url: n.navigate },
      icon: `${BASE}icon-192.png`,
      badge: `${BASE}icon-192.png`,
    })
  }
  const tasks = [show()]
  if (typeof badge === 'number' && self.navigator.setAppBadge)
    tasks.push(badge > 0 ? self.navigator.setAppBadge(badge) : self.navigator.clearAppBadge())
  e.waitUntil(Promise.all(tasks))
})

// The browser replaced this device's subscription (a new key, an expired one): the server is told,
// or its notifications stop. Safari never sends this; opening the app sends the subscription again.
self.addEventListener('pushsubscriptionchange', (e) => {
  const rpc = (p, json) =>
    fetch(`${BASE}api/rpc/push/${p}`, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ json }),
    })
  e.waitUntil(
    (async () => {
      const old = e.oldSubscription
      const sub =
        e.newSubscription ?? (old && (await self.registration.pushManager.subscribe(old.options)))
      if (old) await rpc('unsubscribe', { endpoint: old.endpoint })
      if (sub) {
        const j = sub.toJSON()
        await rpc('subscribe', { endpoint: j.endpoint, keys: j.keys })
      }
    })().catch(() => {}),
  )
})

self.addEventListener('notificationclick', (e) => {
  e.notification.close()
  const target = (e.notification.data && e.notification.data.url) || BASE
  e.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((list) => {
      for (const c of list)
        if (c.url.startsWith(self.location.origin + BASE)) {
          // A window this worker does not control (after a hard reload) moves itself.
          c.navigate(target).catch(() => c.postMessage({ open: target }, []))
          return c.focus()
        }
      return self.clients.openWindow(target)
    }),
  )
})
