// What the browser tests share: the real server and the built web app, driven in Chromium.
// Set SHOTS=<dir> to save screenshots of each screen (desktop and phone).
import { afterAll, beforeAll } from 'bun:test'

import { type Browser, chromium, type LaunchOptions, type Locator, type Page } from 'playwright'

import { type Scope, SCOPE_LABEL } from '../src/core/scopes'
import { type Server, startServer } from './harness'
import { startUpstream } from './upstream'

export let s: Server, up: ReturnType<typeof startUpstream>, browser: Browser
/** Errors the pages under `track` logged: a file's last test expects none. */
export const errors: string[] = []
export const shot = async (page: Page, name: string) => {
  if (process.env.SHOTS)
    await page.screenshot({ path: `${process.env.SHOTS}/${name}.png`, fullPage: true })
}
export const track = (page: Page) => {
  page.on('pageerror', (e) => errors.push(String(e)))
  page.on('console', (m) => {
    if (m.type() === 'error' && !/Failed to load resource/.test(m.text())) errors.push(m.text())
  })
  return page
}

// bun:test has no web-first assertions, so wait explicitly.
export const T = 20_000
/** Says what the person saw instead, for a failure that cannot be repeated. */
const sawInstead = async (l: Locator, e: unknown) => {
  const saw = await l.page().locator('body').innerText({ timeout: 2000 }).catch(String)
  throw new Error(`${String(e)}\nOn ${l.page().url()}:\n${saw}`, { cause: e })
}
export const see = (l: Locator, text?: string | RegExp) =>
  (text ? l.filter({ hasText: text }) : l)
    .first()
    .waitFor({ timeout: T })
    .catch((e) => sawInstead(l, e))
/**
 * What the page's next look at the server, a minute on, shows. A look while an older answer is
 * still on its way shares that one, so there may be a second.
 */
export const nextLook = async (l: Locator, text: string) => {
  const it = l.filter({ hasText: text }).first()
  for (let i = 0; i < 5 && !(await it.isVisible()); i++) {
    await l.page().clock.fastForward(61_000)
    await it.waitFor({ timeout: 3000 }).catch(() => {})
  }
  await see(l, text)
}
// Hidden, and a closed dialog's Back step done (a page load during it is cut off).
export const gone = async (l: Locator) => {
  await l
    .first()
    .waitFor({ state: 'hidden', timeout: T })
    .catch((e) => sawInstead(l, e))
  await l
    .page()
    .waitForFunction(
      () => !history.state?.dialog || document.querySelector('dialog[open], [role=dialog]'),
      null,
      { timeout: T },
    )
}

export async function login(page: Page, scope: Scope, name: string, at = s.base) {
  await page.goto(at)
  await page
    .getByRole('button', {
      name: SCOPE_LABEL[scope],
      exact: true,
    })
    .click()
  // As copied from the terminal: the whole line the CLI prints, spaces and all.
  const code = await s.code(scope, name)
  await page.locator('#code-in').fill(`  ${code.slice(0, 3)} ${code.slice(3)}  `)
  await page.getByRole('button', { name: 'Unlock workspace' }).click()
  // Signed in once the code screen is gone; a page.goto before then would land signed out.
  await gone(page.locator('#code-in'))
}

/** Opens the server at another address too, as a tunnel or the home network gives it one. */
export const alsoAt = (page: Page, address: string, base = s.base) =>
  page.route(`${address}**`, async (route) => {
    const url = route.request().url().replace(address, base)
    const headers = { ...route.request().headers(), 'sec-fetch-site': 'same-origin' }
    try {
      await route.fulfill({ response: await route.fetch({ url, headers }) })
    } catch (e) {
      // The page was closed, or went on to another one, with this still on its way.
      if (!/disposed|closed/.test(String(e))) throw e
    }
  })

type Workers = 'allow' | 'block'
/**
 * Chromium, its pages without the service worker: as that takes over a page just opened, a request
 * can slip past `page.route`. Tests about it ask for it ('allow').
 */
export async function launch(serviceWorkers: Workers = 'block', options?: LaunchOptions) {
  const b = await chromium.launch(options)
  const [newPage, newContext] = [b.newPage.bind(b), b.newContext.bind(b)]
  b.newPage = (o) => newPage({ serviceWorkers, ...o })
  b.newContext = (o) => newContext({ serviceWorkers, ...o })
  return b
}

/** Starts the server `s`, its mocked platforms `up` and Chromium for a test file, and stops them after. */
export function openBrowser(serviceWorkers?: Workers) {
  beforeAll(async () => {
    up = startUpstream()
    s = await startServer({ upstream: up.url })
    browser = await launch(serviceWorkers)
  })
  afterAll(async () => {
    await browser?.close()
    await s.stop()
    void up.stop()
  })
}

/** Copies words as another program does: plain, and as HTML. The page needs the clipboard's permission. */
export const copied = (page: Page, html: string, text: string) =>
  page.evaluate(
    ([html, text]) =>
      navigator.clipboard.write([
        new ClipboardItem({
          'text/html': new Blob([html], { type: 'text/html' }),
          'text/plain': new Blob([text], { type: 'text/plain' }),
        }),
      ]),
    [html, text],
  )

/** As Chrome translates a page: each text makes way for a <font> with "~" and the words, now and later. */
export const translatePage = (page: Page) =>
  page.evaluate(() => {
    const translate = () => {
      const all = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT)
      const texts: Text[] = []
      while (all.nextNode()) texts.push(all.currentNode as Text)
      for (const t of texts) {
        const own = t.parentElement!
        if (!t.data.trim() || own.closest('[translate=no], font, textarea, script')) continue
        const font = document.createElement('font')
        font.textContent = `~${t.data}`
        t.replaceWith(font)
      }
    }
    translate()
    new MutationObserver(translate).observe(document.body, { childList: true, subtree: true })
  })
