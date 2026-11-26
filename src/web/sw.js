// Wingpost service worker. Scope is the server's base path (the folder this file is served from).
const VERSION = '__VERSION__'
const SHELL = `shell-${VERSION}`
const BASE = new URL('./', self.location).pathname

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
      await c.put(BASE, page)
      await c.addAll([...new Set(assets), `${BASE}manifest.webmanifest`, `${BASE}favicon.svg`])
      await self.skipWaiting()
    })(),
  )
})

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== SHELL).map((k) => caches.delete(k))))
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
  // Pages: network first, fall back to the cached shell when offline.
  if (req.mode === 'navigate') {
    e.respondWith(
      fetch(req)
        .then((r) => {
          // Clone now: the browser starts reading the body as soon as this returns.
          if (r.ok && r.headers.get('content-type')?.includes('text/html')) {
            const copy = r.clone()
            void caches.open(SHELL).then((c) => c.put(BASE, copy))
          }
          return r
        })
        .catch(async () => (await caches.match(BASE)) ?? Response.error()),
    )
  }
})

self.addEventListener('push', (e) => {
  let d = {}
  try {
    d = e.data ? e.data.json() : {}
  } catch {
    d = { title: 'Wingpost', body: e.data ? e.data.text() : '' }
  }
  const tasks = [
    self.registration.showNotification(d.title || 'Wingpost', {
      body: d.body || '',
      tag: d.tag,
      data: { url: d.url || BASE },
      icon: `${BASE}icon-192.png`,
      badge: `${BASE}icon-192.png`,
    }),
  ]
  if (typeof d.badge === 'number' && self.navigator.setAppBadge)
    tasks.push(d.badge > 0 ? self.navigator.setAppBadge(d.badge) : self.navigator.clearAppBadge())
  e.waitUntil(Promise.all(tasks))
})

self.addEventListener('notificationclick', (e) => {
  e.notification.close()
  const target = (e.notification.data && e.notification.data.url) || BASE
  e.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((list) => {
      for (const c of list)
        if (c.url.startsWith(self.location.origin + BASE)) {
          c.navigate(target).catch(() => {})
          return c.focus()
        }
      return self.clients.openWindow(target)
    }),
  )
})
