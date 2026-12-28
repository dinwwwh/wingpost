// TEMPORARY: taken out before the merge.
import { test } from 'bun:test'

import { browser, login, openBrowser, see, track } from './browser'

openBrowser()
for (let turn = 0; turn < 50; turn++)
  test(`trial ${turn}`, async () => {
    const page = track(await browser.newPage())
    const seen: string[] = []
    const at = () => Math.round(performance.now()) % 1e6
    page.context().on('request', (r) => seen.push(`${at()} ask ${r.url().slice(-40)}`))
    page.context().on('response', (r) => seen.push(`${at()} got ${r.url().slice(-40)}`))
    await page.addInitScript(() => {
      const w = window as any
      w.ev = []
      for (const t of ['pointerdown', 'mousedown', 'mouseup', 'click', 'auxclick', 'visibilitychange'])
        addEventListener(
          t,
          (e: any) =>
            w.ev.push([t, e.ctrlKey, e.target?.outerHTML?.slice(0, 50), e.clientX, e.clientY, Math.round(performance.now())]),
          true,
        )
    })
    await login(page, 'read', 'Two tabs')
    for (const name of ['Queue', 'Settings']) {
      const tab = page
        .context()
        .waitForEvent('page', { timeout: 12_000 })
        .catch(() => null)
      const pressed = await page
        .getByRole('navigation', { name: 'Main' })
        .getByRole('link', { name })
        .click({ modifiers: ['ControlOrMeta'], timeout: 9000 })
        .then(() => 'pressed', String)
      seen.push(`${at()} ${pressed} ${name}`)
      const o = await tab
      if (!o) {
        const cdp = await browser.newBrowserCDPSession()
        const all = await cdp.send('Target.getTargets')
        const inPage = await page.evaluate(() => [
          (window as any).ev,
          document.visibilityState,
          performance.now(),
        ])
        console.log('MISSED', name, JSON.stringify(inPage))
        console.log('MISSED', JSON.stringify(all.targetInfos.map((t) => [t.type, t.url, t.attached])))
        for (const x of seen.slice(-50)) console.log('MISSED', x)
        throw new Error('missed ' + name)
      }
      await see(track(o).locator('.e-pt', { hasText: name }))
      await see(page.locator('.e-pt', { hasText: 'Calendar' }))
    }
    await page.context().close()
  })
