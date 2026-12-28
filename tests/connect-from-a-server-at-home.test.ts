// Meta, LinkedIn and Google send people back only to an https address. A server without one asks for the
// address the browser ended at.
import { expect, test } from 'bun:test'

import { browser, gone, login, openBrowser, s, see, shot } from './browser'
import { signIn } from './harness'

openBrowser()

test('Threads connects on a server without https, by the address of the page that does not open', async () => {
  const c = await signIn(s, 'full', 'Owner')
  await c.ok('channels.add', { platform: 'threads' })
  await c.ok('channels.saveKeys', { id: 'threads', keys: { appId: '55', appSecret: 'th-secret' } })
  const page = await browser.newPage()
  await login(page, 'full', 'Laptop')
  await page.goto(`${s.base}settings/channels?ch=threads`)
  // The address to give Threads is one it takes, and no other site can have.
  const callback = 'https://wingpost.test/oauth/threads/callback'
  await see(page.getByText(callback, { exact: true }))

  await page.getByRole('button', { name: 'Save and connect Threads' }).click()
  const dialog = page.getByRole('dialog', { name: 'Connect Threads' })
  const href = await dialog.getByRole('link', { name: 'Sign in on Threads' }).getAttribute('href')
  const asked = new URL(href!).searchParams
  expect(asked.get('redirect_uri')).toBe(callback)
  await shot(page, 'paste-back')

  const address = dialog.getByLabel('Address of the page that does not open')
  const connect = dialog.getByRole('button', { name: 'Connect', exact: true })
  await address.fill('https://www.threads.net/@me')
  await connect.click()
  await see(page.getByText(`This is not where Threads sent you.`))
  // As Threads sends it, with its own mark at the end.
  await address.fill(`${callback}?code=good-code&state=${asked.get('state')}#_`)
  await connect.click()
  await gone(dialog)
  await see(page.getByText('Threads connected'))
  expect((await c.ok('channels.list'))[0]).toMatchObject({ status: 'ok', pastesBack: true })
  expect((await c.ok('audit.list'))[0].summary).toBe('Connected Threads as Me on Threads')
  await page.close()

  // With an https address, Threads sends people back to it.
  await c.ok('settings.savePublicUrl', { url: 'https://post.example.com' })
  expect((await c.ok('channels.list'))[0]).toMatchObject({
    callbackUrl: 'https://post.example.com/oauth/threads/callback',
    pastesBack: false,
  })
})

test('LinkedIn and YouTube send you back to localhost, but not to a home network address', async () => {
  const c = await signIn(s, 'full', 'Owner')
  const ids = ['linkedin', 'youtube']
  for (const platform of ids) await c.ok('channels.add', { platform })
  const at = async (url: string) => {
    await c.ok('settings.savePublicUrl', { url })
    const list = (await c.ok('channels.list')).filter((ch: any) => ids.includes(ch.id))
    return list.map((ch: any) => [ch.callbackUrl, ch.pastesBack])
  }
  expect(await at('http://localhost:8080')).toEqual([
    ['http://localhost:8080/oauth/linkedin/callback', false],
    ['http://localhost:8080/oauth/youtube/callback', false],
  ])
  expect(await at('http://192.168.1.5:8080')).toEqual([
    ['http://localhost/oauth/linkedin/callback', true],
    ['http://localhost/oauth/youtube/callback', true],
  ])
})
