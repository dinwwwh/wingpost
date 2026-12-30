// A newer Wingpost is out: Settings says so, and a notification, once.
import { describe, expect, test } from 'bun:test'

import { version } from '../package.json'
import { browser, errors, login, openBrowser, s, see, shot, track, up } from './browser'
import { signIn, startServer, until } from './harness'

openBrowser()

const toNtfy = () =>
  up.find((x) => x.path === '/versions').map((x) => new TextDecoder().decode(x.body))
const asked = () => up.find((x) => x.host === 'api.github.com').length

describe('hearing of a new version', () => {
  test('Settings links to the source of the one you run, and to the licences of what it is built with', async () => {
    await (await signIn(s, 'full', 'Laptop')).ok('settings.finishSetup')
    const page = track(await browser.newPage({ viewport: { width: 1280, height: 900 } }))
    await login(page, 'full', 'Desk')
    await page.goto(`${s.base}settings/backup`)
    const source = page.getByRole('link', { name: 'its source' })
    expect(await source.getAttribute('href')).toBe(
      `https://github.com/dinwwwh/wingpost/tree/v${version}`,
    )
    const list = await page.getByRole('link', { name: /^the licences/ }).getAttribute('href')
    const answer = await fetch(list!)
    expect(answer.headers.get('content-type')).toStartWith('text/plain')
    const text = await answer.text()
    for (const [name, licence] of Object.entries({
      'react': 'MIT',
      'pdfjs-dist': 'Apache-2.0',
      'libheif-js': 'LGPL-3.0',
      'mediabunny': 'MPL-2.0',
    }))
      expect(text).toMatch(new RegExp(`^${name} [\\d.]+ \\(${licence}\\)$`, 'm'))
    expect(text).toContain('SIL OPEN FONT LICENSE')
    await page.close()
  })

  test('Settings says which one is out and how to get it, and a message comes once', async () => {
    const c = await signIn(s, 'full', 'Laptop')
    await c.ok('settings.finishSetup')
    await c.ok('push.saveHook', { url: 'https://ntfy.push.example/versions\u200E' })
    await c.ok('push.changeHook', { hears: 'news' })
    const page = track(await browser.newPage({ viewport: { width: 1280, height: 900 } }))
    await login(page, 'full', 'Desk')
    await page.goto(`${s.base}settings/backup`)
    const card = page
      .locator('.card')
      .filter({ has: page.getByRole('heading', { name: 'Version' }) })
    await see(card, `You run Wingpost ${version}. It asks GitHub once a day`)
    const look = page.getByRole('switch', { name: 'Look for new versions' })
    await look.click()
    await see(page.locator('.toast'), 'You will not hear of new versions')
    await until(async () => !(await card.innerText()).includes('GitHub'))
    expect(asked()).toBe(0)

    up.state.release = 'v99.1.0'
    await look.click()
    // Asked in the background: the page shows it at its next look.
    await until(async () => (await c.ok('state')).updates.newer)
    await page.reload()
    await see(card, 'Wingpost 99.1.0 is out.')
    await see(card, 'command with the new tag (99.1.0).')
    // Windows PowerShell does not know `&&`.
    expect(await card.locator('.cmdline').allInnerTexts()).toEqual([
      expect.stringContaining('docker compose pull; docker compose up -d'),
      expect.stringContaining('docker stop wingpost; docker rm wingpost'),
    ])
    await see(page.getByRole('navigation', { name: 'Settings' }), 'New version')
    expect(await card.getByRole('link', { name: 'See what is new' }).getAttribute('href')).toBe(
      'https://github.com/dinwwwh/wingpost/releases/tag/v99.1.0',
    )
    await card.scrollIntoViewIfNeeded()
    await shot(page, 'new-version')
    await until(async () => toNtfy().length === 2)
    expect(toNtfy()[1]).toStartWith(`Wingpost 99.1.0 is out\nYou run ${version}.`)
    // GitHub is told nothing of this server.
    const [req] = up.find((x) => x.host === 'api.github.com')
    expect(req.headers['user-agent']).toBe('wingpost')

    // Only who can upgrade it sees it.
    expect((await (await signIn(s, 'write', 'Phone')).ok('state')).updates).toBeNull()
    await page.close()
  })

  test('it looks by itself, and an older or odd answer changes nothing', async () => {
    const at = async (release: string) => {
      up.state.release = release
      up.clear()
      const s2 = await startServer({ upstream: up.url, env: { WINGPOST_FIRST_RUN_MS: '500' } })
      const c = await signIn(s2, 'full', 'Laptop')
      await until(async () => asked() === 1)
      await Bun.sleep(300)
      const { newer } = (await c.ok('state')).updates
      await s2.stop()
      return newer
    }
    expect(await at('v99.2.0')).toBe('99.2.0')
    expect(await at('v0.0.1')).toBeNull()
    expect(await at('<b>v99</b>')).toBeNull()
  })

  test('no errors in the browser console', () => {
    expect(errors).toEqual([])
  })
})
