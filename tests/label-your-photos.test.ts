// Labels for the photos and videos in Media: to find them, and to do something with many at once.
import { beforeAll, describe, expect, test } from 'bun:test'

import type { Page } from 'playwright'

import { browser, login, openBrowser, s, see, shot, track } from './browser'
import { type Client, connectAll, mcpClient, photo, signIn, until, upload } from './harness'

openBrowser()

let c: Client
let page: Page
const ids: Record<string, string> = {}
beforeAll(async () => {
  c = await signIn(s, 'full', 'API')
  await c.ok('settings.finishSetup')
  await connectAll(c)
  for (const name of ['beach', 'boat', 'baker'])
    ids[name] = (await upload(c, photo(40, 30), `${name}.png`, 'A photo')).id
  page = track(await browser.newPage({ viewport: { width: 1280, height: 1000 } }))
  await login(page, 'write', 'Laptop')
  await page.goto(`${s.base}media`)
})
const labels = async () => {
  const { items } = await c.ok('media.list')
  return Object.fromEntries(items.map((m: any) => [m.name.split('.')[0], m.labels]))
}
const tile = (name: string) => page.locator('.mtile', { hasText: `${name}.png` })
const names = () => page.locator('.mtile-name').allInnerTexts()

describe('labels of photos and videos', () => {
  test('go on many at once, and show only the files that have one', async () => {
    await page.getByRole('button', { name: 'Select', exact: true }).click()
    const many = page.getByRole('group', { name: 'Selected files' })
    await tile('beach').click()
    await tile('baker').click()
    await tile('baker').click()
    await tile('boat').click()
    await see(many, '2 selected')
    await many.getByRole('textbox').fill('Summer')
    await many.getByRole('button', { name: 'Label these 2' }).click()
    await until(async () => (await labels()).boat.length === 1)
    expect(await labels()).toEqual({ beach: ['Summer'], boat: ['Summer'], baker: [] })
    await shot(page, 'media-select')
    await page.setViewportSize({ width: 390, height: 844 })
    await shot(page, 'media-select-phone')
    await page.setViewportSize({ width: 1280, height: 1000 })
    await many.getByRole('button', { name: 'Done' }).click()

    const pick = page.getByRole('combobox', { name: 'Only files with the label' })
    await pick.selectOption('Summer')
    await until(async () => (await names()).length === 2)
    expect(await names()).toEqual(['boat.png', 'beach.png'])
    // What comes in now gets it too.
    await page
      .locator('input[type=file]')
      .first()
      .setInputFiles({ name: 'sand.png', mimeType: 'image/png', buffer: photo(40, 30) })
    await until(async () => (await labels()).sand?.[0] === 'Summer')
    await see(tile('sand'), 'sand.png')
    await pick.selectOption('')
    await until(async () => (await names()).length === 4)
  })

  test('are typed on one file, and found by', async () => {
    await tile('baker').click()
    const side = page.getByRole('complementary', { name: 'File details' })
    await side.getByRole('textbox', { name: 'Labels' }).fill('Team, summer')
    await side.getByRole('textbox', { name: 'Alt text' }).focus()
    // As the others have it.
    await until(async () => (await labels()).baker.length === 2)
    expect((await labels()).baker).toEqual(['Team', 'Summer'])
    await side.getByRole('textbox', { name: 'Labels' }).fill('Team')
    // Leaving the file keeps them, too.
    await tile('boat').click()
    await until(async () => (await labels()).baker.length === 1)
    await shot(page, 'media-labels')
    // A crop of it keeps them.
    await side.getByRole('button', { name: 'Crop' }).click()
    const crop = page.getByRole('dialog')
    await crop.getByRole('button', { name: 'Crop', exact: true }).click()
    await see(side, 'boat cropped')
    await until(
      async () => (await side.getByRole('textbox', { name: 'Labels' }).inputValue()) === 'Summer',
    )
    await page.getByRole('searchbox', { name: 'Find files' }).fill('team')
    await until(async () => (await names()).join() === 'baker.png')
    await page.getByRole('searchbox', { name: 'Find files' }).fill('')
  })

  test('help you pick a photo for a post', async () => {
    await page.getByRole('button', { name: 'New post' }).first().click()
    await page.getByRole('button', { name: 'Library' }).click()
    const items = page.locator('.lib-item')
    await until(async () => (await items.count()) === 5)
    await page
      .getByRole('combobox', { name: 'Only files with the label' })
      .last()
      .selectOption('Team')
    await until(async () => (await items.count()) === 1)
    await see(items, 'baker.png')
  })

  test('many files go in one new post, or are deleted unless a post needs them', async () => {
    await c.ok('posts.save', {
      channels: ['bluesky'],
      text: 'Later',
      media: [{ id: ids.beach }],
      action: 'draft',
    })
    await page.goto(`${s.base}media`)
    await page.getByRole('button', { name: 'Select', exact: true }).click()
    const many = page.getByRole('group', { name: 'Selected files' })
    await many.getByRole('button', { name: 'All 5' }).click()
    await see(many, '5 selected')
    await page.getByRole('combobox', { name: 'Only files with the label' }).selectOption('Team')
    await see(many, '5 selected, 4 not shown here')
    await many.getByRole('button', { name: 'Delete' }).click()
    await page.waitForTimeout(600)
    await many.getByRole('button', { name: 'Click again to delete 5 files' }).click()
    await see(page.locator('.toast').first(), 'Deleted 4 files. 1 file stays: a post needs it.')
    expect(Object.keys(await labels())).toEqual(['beach'])
  })

  test('an AI agent sorts photos by them, and finds the right one for a post', async () => {
    const { token } = await c.ok('tokens.create', { name: 'Agent', scope: 'draft' })
    const agent = mcpClient(s.base, token)
    const tool = async (name: string, args: object) =>
      JSON.parse((await agent('tools/call', { name, arguments: args })).body.result.content[0].text)
    await tool('label_media', { media_ids: [ids.beach], add: ['Sea'], remove: ['summer'] })
    const { items } = await tool('list_media', { q: 'sea' })
    expect(items).toMatchObject([{ id: ids.beach, labels: ['Sea'] }])
    const [log] = await c.ok<any[]>('audit.list', { action: 'media.labels' })
    expect(log.summary).toBe('Put “Sea” on and took “summer” off a file')
  })
})
