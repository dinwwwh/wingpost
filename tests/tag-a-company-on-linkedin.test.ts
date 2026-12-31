// A company named in a post on LinkedIn is tagged: its name leads to its page.
import { beforeAll, expect, test } from 'bun:test'

import { browser, errors, gone, login, openBrowser, s, see, shot, track, up } from './browser'
import { type Client, connectLinkedIn, connectZernio, signIn, waitForPost } from './harness'

openBrowser()
let c: Client
beforeAll(async () => {
  c = await signIn(s, 'full', 'Laptop')
  await connectLinkedIn(c)
  up.state.zAccounts.push({ ...up.state.zAccounts[0], id: 'zli', platform: 'linkedin' })
  await connectZernio(c, 'zernio-linkedin')
  await c.ok('settings.finishSetup')
})
const send = async (text: string, channels = ['linkedin', 'zernio-linkedin']) => {
  up.clear()
  const { id } = await c.ok('posts.save', { text, channels, action: 'now' })
  await waitForPost(c, id, 'published')
  const sent = (path: string) =>
    up.find((x) => x.method === 'POST' && x.path === path).at(-1)?.body ?? {}
  return { id, own: sent('/rest/posts').commentary, zernio: sent('/v2/posts').content }
}

test('say once which company a short @name is, and posts tag it', async () => {
  const page = track(await browser.newPage({ viewport: { width: 1280, height: 1000 } }))
  await login(page, 'write', 'Desk')
  await page.goto(s.base)
  await page.getByRole('button', { name: 'New post' }).first().click()
  const dlg = page.getByRole('dialog', { name: 'New post' })
  const text = dlg.getByLabel('Post text')
  await text.pressSequentially('Baked with @mill')
  await dlg.getByRole('button', { name: 'Who is @mill on each platform?' }).click()
  const who = page.getByRole('dialog', { name: 'Who is @mill?' })
  const address = who.getByLabel('Page of a company on LinkedIn')
  await address.fill('https://www.linkedin.com/company/old-mill/')
  await who.getByLabel('Its name, exactly as on that page').fill('Old Mill (Hanoi)')
  await see(who, 'LinkedIn needs the number of the page.')
  await shot(page, 'who-company')
  // The address of the list of people who work there has it.
  await address.fill(
    'https://www.linkedin.com/search/results/people/?currentCompany=%5B%221035%22%5D&origin=COMPANY_PAGE',
  )
  await gone(who.getByText('LinkedIn needs the number of the page.'))
  await who.getByRole('button', { name: 'Save' }).click()
  await gone(who)
  await see(dlg.locator('.cm-prev .pv-link').first(), 'Old Mill (Hanoi)')
  await shot(page, 'company-preview')
  await page.close()
  expect(errors).toEqual([])

  const { id, own, zernio } = await send('Baked with @Mill. #bread')
  expect(own).toBe(
    'Baked with @[Old Mill \\(Hanoi\\)](urn:li:organization:1035). {hashtag|\\#|bread}',
  )
  expect(zernio).toBe('Baked with @[Old Mill (Hanoi)](urn:li:organization:1035). #bread')

  // New words of a post that is out tag it too.
  await c.ok('posts.reword', { id, channels: ['linkedin'], text: 'Thanks, @mill' })
  const edit = up.find((x) => x.body?.patch).at(-1)!
  expect(edit.body.patch.$set.commentary).toBe(
    'Thanks, @[Old Mill \\(Hanoi\\)](urn:li:organization:1035)',
  )
})

test('without the number of its page, only Zernio can tag it: LinkedIn gets its name', async () => {
  const save = (linkedin: string) => c.call('mentions.save', { name: 'mill', on: { linkedin } })
  expect((await save('Old Mill')).error.message).toContain('the address of its page')
  expect((await save('Old Mill https://mill.example/company/1035')).status).toBe(400)
  await save('Old Mill https://www.linkedin.com/company/old-mill/about/')
  const { own, zernio } = await send('Flour of @mill, from the Old Millers')
  expect(own).toBe('Flour of Old Mill, from the Old Millers')
  expect(zernio).toBe('Flour of @[https://www.linkedin.com/company/old-mill], from the Old Millers')
})

test('of two companies whose names start alike, each is tagged with its own page', async () => {
  const page = (n: number) => `https://www.linkedin.com/company/${n}`
  await c.ok('mentions.save', { name: 'mill', on: { linkedin: `Old Mill ${page(1035)}` } })
  await c.ok('mentions.save', { name: 'shop', on: { linkedin: `Old Mill Shop ${page(77)}` } })
  const { own } = await send('Flour of @mill, at @shop')
  expect(own).toBe(
    'Flour of @[Old Mill](urn:li:organization:1035), at @[Old Mill Shop](urn:li:organization:77)',
  )
})
