// Meta, LinkedIn and Google send people back only to an https address. A server without one asks for the
// address the browser ended at.
import { expect, test } from 'bun:test'

import { alsoAt, browser, gone, login, openBrowser, s, see, shot } from './browser'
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

test('X connects on localhost: it sends you back to 127.0.0.1, which leads you home', async () => {
  const c = await signIn(s, 'full', 'Owner')
  const home = s.base.replace('127.0.0.1', 'localhost')
  await c.ok('settings.savePublicUrl', { url: home })
  await c.ok('channels.add', { platform: 'x' })
  await c.ok('channels.saveKeys', { id: 'x', keys: { clientId: 'x-id', clientSecret: 'x-secret' } })
  const page = await browser.newPage()
  await login(page, 'full', 'Laptop', home)
  // X, once the person allowed it.
  await page.route('https://x.com/**', async (route) => {
    const asked = new URL(route.request().url()).searchParams
    expect(asked.get('redirect_uri')).toBe(`${s.base}oauth/x/callback`)
    const location = `${s.base}oauth/x/callback?code=good-code&state=${asked.get('state')}`
    await route.fulfill({ status: 302, headers: { location } })
  })
  await page.goto(`${home}settings/channels?ch=x`)
  await page.getByRole('button', { name: 'Save and connect X' }).click()
  await see(page.getByText('X connected'))
  expect(page.url()).toStartWith(home)
  expect((await c.ok('channels.list')).find((ch: any) => ch.id === 'x').status).toBe('ok')
  await page.close()
})

test('opened at an https address later, Wingpost offers it as the public URL', async () => {
  const c = await signIn(s, 'full', 'Owner')
  await c.ok('settings.finishSetup')
  await c.ok('settings.savePublicUrl', { url: s.base })
  await c.ok('channels.add', { platform: 'facebook' })
  const page = await browser.newPage()
  const https = 'https://post.example.com/'
  await alsoAt(page, https)
  await login(page, 'full', 'Laptop', https)
  await page.goto(`${https}settings/channels?ch=facebook`)
  await page.getByRole('button', { name: 'Change it first' }).click()
  await see(page.getByText(`You opened this page at ${https}.`))
  await shot(page, 'https-here')
  await page.getByRole('button', { name: 'Use that' }).click()
  await page.getByRole('button', { name: 'Save', exact: true }).click()
  await see(page.getByText('Public URL saved'))
  await gone(page.getByText('You opened this page at'))
  const facebook = (await c.ok('channels.list')).find((ch: any) => ch.id === 'facebook')
  expect(facebook.callbackUrl).toBe(`${https}oauth/facebook/callback`)
  await page.close()
})

test('an AI assistant that needs https says so, and the page opens on one that does not', async () => {
  const c = await signIn(s, 'full', 'Owner')
  await c.ok('settings.finishSetup')
  await c.ok('settings.savePublicUrl', { url: s.base })
  const page = await browser.newPage()
  await login(page, 'full', 'Laptop')
  await page.goto(`${s.base}settings/mcp`)
  await see(page.getByText('claude_desktop_config.json'))
  await shot(page, 'mcp-at-home')
  await page.getByRole('button', { name: 'Claude', exact: true }).click()
  await see(page.getByText('it needs an https address open to the internet, which this server'))

  await c.ok('settings.savePublicUrl', { url: 'https://post.example.com' })
  await page.goto(`${s.base}settings/mcp`)
  await see(page.getByText('Customize › Connectors › Add custom connector'))
  await page.close()
})
