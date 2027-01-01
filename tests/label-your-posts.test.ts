// A person puts labels of their own on posts ("Tips", "Launch"), finds posts by them, and sees
// which do best. Nothing of it is sent.
import { describe, expect, test } from 'bun:test'

import type { Page } from 'playwright'

import { browser, gone, login, openBrowser, s, see, shot, track, up } from './browser'
import { type Client, connectAll, mcpClient, serverDb, signIn, waitForPost } from './harness'

openBrowser()

let c: Client
const ready = async () => {
  if (c) return c
  c = await signIn(s, 'full', 'Laptop')
  await connectAll(c)
  await c.ok('settings.finishSetup')
  return c
}
const write = async (text: string, more: object = {}) => {
  const c = await ready()
  return c.ok('posts.save', { channels: ['bluesky'], text, action: 'draft', ...more })
}
const open = async (path = '') => {
  await ready()
  const page = track(await browser.newPage({ viewport: { width: 1280, height: 900 } }))
  await login(page, 'full', 'Desk')
  await page.goto(new URL(path, s.base).toString())
  return page
}
const toast = (page: Page, text: string) => see(page.locator('.toast'), text)

describe('labels', () => {
  test('a label is put on in the composer, offered again, and shows only its posts', async () => {
    const page = await open('queue?filter=draft')
    const dialog = page.getByRole('dialog')
    const start = async (text: string) => {
      await page.getByRole('button', { name: 'New post' }).first().click()
      await dialog.getByLabel('Post text').fill(text)
    }
    await start('Three ways to brew')
    await dialog.getByRole('button', { name: 'More options' }).click()
    await dialog.getByRole('button', { name: 'Labels', exact: true }).click()
    await dialog.getByRole('textbox', { name: 'Labels' }).fill('Tips,  how to , tips')
    await dialog.getByRole('button', { name: 'Save draft' }).click()
    await gone(page.locator('.cm'))
    const row = page.locator('.qrow', { hasText: 'Three ways to brew' })
    await see(row)
    expect(await row.locator('.lb').allInnerTexts()).toEqual(['Tips', 'how to'])

    // The next one takes it from the list.
    await start('We open a second shop')
    await dialog.getByRole('button', { name: 'Labels', exact: true }).click()
    await shot(page, 'labels-composer')
    await dialog.getByRole('button', { name: 'how to', exact: true }).click()
    expect(await dialog.getByRole('textbox', { name: 'Labels' }).inputValue()).toBe('how to')
    await dialog.getByRole('textbox', { name: 'Labels' }).fill('News')
    await dialog.getByRole('button', { name: 'Save draft' }).click()
    await gone(page.locator('.cm'))

    await page.getByLabel('Show posts for').selectOption({ label: 'Tips' })
    await see(row)
    await gone(page.locator('.qrow', { hasText: 'second shop' }))
    await see(page.getByRole('button', { name: 'Drafts 1' }))
    // A post started here has the label already.
    await start('Grind it fresh')
    expect(await dialog.getByRole('textbox', { name: 'Labels' }).inputValue()).toBe('Tips')
    await dialog.getByRole('button', { name: 'Save draft' }).click()
    await gone(page.locator('.cm'))
    await see(page.getByRole('button', { name: 'Drafts 2' }))
    await shot(page, 'labels-queue')
    await page.close()
  })

  test('the calendar shows the posts of one label', async () => {
    // A day without the drafts above, as a month shows three posts a day.
    const at = new Date(Date.now() + 7 * 86_400_000)
    await write('A tip for later', { labels: ['tips'], scheduledAt: at, action: 'schedule' })
    await write('No label for later', { scheduledAt: at, action: 'schedule' })
    const page = await open(`?d=${at.toISOString().slice(0, 10)}`)
    await page.getByRole('button', { name: 'Month', exact: true }).click()
    await see(page.getByText('No label for later').first())
    // Written as "tips", it is one of "Tips".
    await page.getByLabel('Show posts for').selectOption({ label: 'Tips' })
    await see(page.getByText('A tip for later').first())
    await gone(page.getByText('No label for later'))
    await page.close()
  })

  test('the calendar says how many posts each label has, and a press shows them', async () => {
    // A month with nothing else in it.
    const at = (day: string) => new Date(`2031-03-${day}T10:00:00Z`)
    const plan = (text: string, day: string, ...labels: string[]) =>
      write(text, { labels, scheduledAt: at(day), action: 'schedule' })
    await plan('Cheap beans', '04', 'Offers')
    await plan('Cheap cups', '05', 'Offers', 'Tips')
    await plan('Just saying', '06')
    await plan('The month after', '31', 'Offers')
    const page = await open('?d=2031-03-05')
    await page.getByRole('button', { name: 'Month', exact: true }).click()
    const mix = page.locator('.cal-mix')
    await see(mix, 'By label: Offers 3 · Tips 1 · none 1')
    await shot(page, 'labels-calendar')
    await page.getByRole('button', { name: 'Week', exact: true }).click()
    await see(mix, 'By label: Offers 2 · Tips 1 · none 1')
    await mix.getByRole('button', { name: 'Tips' }).click()
    await see(page.getByText('Cheap cups').first())
    await gone(page.getByText('Just saying'))
    // One label needs no list of them.
    await gone(mix)
    await page.close()
  })

  test('a post that is out gets a label too, and nothing is sent', async () => {
    const c = await ready()
    const { id } = await write('Our oven is new', { action: 'now' })
    await waitForPost(c, id, 'published')
    const sent = up.find(() => true).length
    const page = await open(`?post=${id}`)
    const dialog = page.getByRole('dialog')
    await dialog.getByRole('button', { name: 'Labels', exact: true }).click()
    await dialog.getByRole('button', { name: 'News', exact: true }).click()
    await dialog.getByRole('button', { name: 'Save labels' }).click()
    await toast(page, 'Labels saved')
    await gone(dialog.getByRole('button', { name: 'Save labels' }))
    expect((await c.ok('posts.get', { id })).labels).toEqual(['News'])
    await dialog.getByRole('textbox', { name: 'Labels' }).fill('')
    await dialog.getByRole('button', { name: 'Save labels' }).click()
    await gone(dialog.getByRole('button', { name: 'Save labels' }))
    expect((await c.ok('posts.get', { id })).labels).toEqual([])
    expect(
      up
        .find(() => true)
        .slice(sent)
        .filter((x) => x.method === 'POST'),
    ).toEqual([])
    const audit = (await c.ok('audit.list', {})).map((x: any) => x.summary)
    expect(audit.slice(0, 2)).toEqual(['Took “News” off a post', 'Put “News” on a post'])
    await page.close()
  })

  test('labels of a post that is out: spelled as before, copied by Duplicate, ten at most', async () => {
    const c = await ready()
    await write('Spelling', { labels: ['Été'] })
    const { id } = await write('Summer is here', { action: 'now' })
    await waitForPost(c, id, 'published')
    const page = await open(`?post=${id}`)
    const dialog = page.getByRole('dialog')
    await dialog.getByRole('button', { name: 'Labels', exact: true }).click()
    const field = dialog.getByRole('textbox', { name: 'Labels' })
    const save = dialog.getByRole('button', { name: 'Save labels' })
    await field.fill('été')
    await save.click()
    await gone(save)
    expect(await field.inputValue()).toBe('Été')
    expect((await c.ok('posts.list', { label: 'été', q: 'summer' })).length).toBe(1)
    // Another window put more on it meanwhile.
    const more = Array.from({ length: 9 }, (_, i) => `L${i}`)
    await field.fill('Été, One more')
    expect((await c.ok('posts.label', { ids: [id], add: more })).done).toBe(1)
    await save.click()
    await toast(page, 'A post takes at most 10 labels.')
    expect(await field.inputValue()).toBe('Été, One more')
    await c.ok('posts.label', { ids: [id], remove: more })
    await page.goto(`${s.base}?post=${id}`)
    await dialog.getByRole('button', { name: 'Duplicate' }).click()
    await see(page.locator('.cm'), 'New post')
    expect(await field.inputValue()).toBe('Été')
    await page.close()
  })

  test('a label whose accents are typed another way, as from a Mac or a Vietnamese keyboard, is the same label', async () => {
    const c = await ready()
    const apart = 'Cà phê'.normalize('NFD')
    const one = await write('Rang mỗi sáng', { labels: ['Cà phê'] })
    const two = await write('Pha bằng phin', { labels: [apart] })
    expect((await c.ok('posts.get', { id: two.id })).labels).toEqual(['Cà phê'])
    expect((await c.ok('state')).labels.filter((l: string) => l.endsWith('phê'))).toEqual([
      'Cà phê',
    ])
    expect(await c.ok('posts.list', { label: apart })).toHaveLength(2)
    await c.ok('posts.label', { ids: [one.id, two.id], remove: [apart] })
    expect((await c.ok('posts.get', { id: one.id })).labels).toEqual([])

    // Its posting time stays when another one is added.
    const times = (now: any[]) => now.find((ch) => ch.id === 'bluesky').postingTimes
    await c.ok('channels.setPostingTimes', { id: 'bluesky', times: [`09:00 #${apart}`] })
    const before = times(await c.ok('channels.list'))
    expect(before).toHaveLength(1)
    await c.ok('channels.setPostingTimes', { id: 'bluesky', times: [...before, '10:00'] })
    expect(times(await c.ok('channels.list'))).toHaveLength(2)
    await c.ok('channels.setPostingTimes', { id: 'bluesky', times: [] })
  })

  test('changes not saved yet stay when a label is put on the post meanwhile', async () => {
    const c = await ready()
    const { id } = await write('A draft to go on with')
    const page = await open(`?post=${id}`)
    await page.locator('#cm-text').fill('A draft to go on with, longer')
    await page.keyboard.press('Escape')
    await gone(page.locator('.cm'))
    await c.ok('posts.label', { ids: [id], add: ['Later'] })
    await page.goto(`${s.base}?post=${id}`)
    await toast(page, 'Restored your unsaved changes')
    expect(await page.locator('#cm-text').inputValue()).toBe('A draft to go on with, longer')
    expect(await page.getByRole('textbox', { name: 'Labels' }).inputValue()).toBe('Later')
    await page.close()
  })

  test('a save sent again after its answer was lost does not take a new label off', async () => {
    const c = await ready()
    const input = { channels: ['bluesky'], text: 'Lost answer', labels: ['news'], action: 'now' }
    const key = 'lost-answer-key-1'
    const { id } = await c.ok('posts.save', { ...input, key })
    await waitForPost(c, id, 'published')
    // The same again: done already, though "news" is kept as "News".
    expect((await c.ok('posts.save', { ...input, key })).id).toBe(id)
    const draft = { ...input, text: 'Lost draft', action: 'draft', key: 'lost-answer-key-2' }
    const d = await c.ok('posts.save', draft)
    await c.ok('posts.label', { ids: [d.id], add: ['Later'], remove: ['News'] })
    expect(await c.err('posts.save', { ...draft, text: 'Lost draft, more' })).toContain(
      'This post changed since you opened it.',
    )
    expect((await c.ok('posts.get', { id: d.id })).labels).toEqual(['Later'])
  })

  test('posts found by their words are labelled together, and the label is taken off again', async () => {
    const c = await ready()
    for (const text of ['Sourdough at eight', 'Sourdough at nine']) {
      const { id } = await write(text, { action: 'now' })
      await waitForPost(c, id, 'published')
    }
    const page = await open('queue?filter=published')
    await page.getByRole('searchbox').fill('sourdough')
    await page.getByText('Change these 2', { exact: true }).click()
    const label = page.getByLabel('Label for the posts found')
    await label.fill('Bread')
    await page.getByRole('button', { name: 'Label these 2' }).click()
    await toast(page, 'Labelled 2 posts.')
    const labels = page.locator('.qrow .lb')
    await see(labels.nth(1))
    expect(await labels.allInnerTexts()).toEqual(['Bread', 'Bread'])
    await shot(page, 'labels-found')
    await page.getByRole('button', { name: 'Take it off these 2' }).click()
    await toast(page, 'Took it off 2 posts.')
    await gone(labels)
    await page.close()
  })

  test('Analytics says which label does best', async () => {
    const c = await ready()
    const db = serverDb(s)
    const out = async (label: string, likes: number) => {
      const { id } = await write(`About ${label} ${likes}`, { action: 'now', labels: [label] })
      await waitForPost(c, id, 'published')
      db.run(
        'INSERT OR REPLACE INTO metrics (post_id, channel_id, likes, fetched_at) VALUES (?, ?, ?, ?)',
        [id, 'bluesky', likes, Date.now()],
      )
    }
    for (const likes of [28, 30, 32]) await out('Recipes', likes)
    for (const likes of [9, 10, 11]) await out('Offers', likes)
    // Two are too few to say.
    for (const likes of [500, 510]) await out('Luck', likes)
    db.close()
    const page = await open('analytics')
    const rows = page.getByRole('region', { name: 'Your labels' }).locator('li')
    await see(rows.nth(1))
    const text = (await rows.allInnerTexts()).map((t) => t.replace(/\s+/g, ' ').split(' posts')[0])
    expect(text).toEqual(['Recipes 3', 'Offers 3'])
    await shot(page, 'labels-analytics')
    await page.close()
  })

  test('Analytics says which hashtag does best, however it is written', async () => {
    const c = await ready()
    const db = serverDb(s)
    const out = async (likes: number, text: string, more = {}) => {
      const { id } = await write(text, { action: 'now', ...more })
      await waitForPost(c, id, 'published')
      db.run(
        'INSERT OR REPLACE INTO metrics (post_id, channel_id, likes, fetched_at) VALUES (?, ?, ?, ?)',
        [id, 'bluesky', likes, Date.now()],
      )
    }
    // A number and a part of a page are none.
    await out(40, 'Rye day one #Rye, place #1 https://shop.example/menu_(new)#Rolls')
    await out(41, 'Rye day two #rye #Rye, place #1 https://shop.example/menu_(new)#Rolls')
    await out(42, 'Rye day three, place #1 https://shop.example/menu_(new)#Rolls', {
      firstComment: '#RYE #Crust',
      thread: ['More of it #crust'],
    })
    for (const likes of [4, 5, 6])
      await out(likes, `Cake ${likes}`, { thread: ['It is a #Bánh_mì2'] })
    db.close()
    const page = await open('analytics')
    const rows = page.getByRole('region', { name: 'Your hashtags' }).locator('li')
    await see(rows.nth(1))
    const text = (await rows.allInnerTexts()).map((t) => t.replace(/\s+/g, ' ').split(' posts')[0])
    expect(text.map((t) => t.toLowerCase())).toEqual(['#rye 3', '#bánh_mì2 3'])
    await shot(page, 'hashtags-analytics')
    await page.close()
  })

  test('a spreadsheet brings labels along', async () => {
    const c = await ready()
    const page = await open('queue?filter=draft')
    await page.getByRole('button', { name: 'Add from a spreadsheet' }).click()
    await page.getByLabel('Rows').fill('Text\tTags\nSoup of the day\tMenu, tips\nPlain soup\t')
    await page.getByRole('button', { name: /^Add 2/ }).click()
    await see(page.locator('.qrow', { hasText: 'Soup of the day' }))
    const [soup] = await c.ok('posts.list', { q: 'soup day' })
    expect(soup.labels).toEqual(['Menu', 'Tips'])
    // A label is never taken for the words, the day or a channel.
    await page.getByRole('button', { name: 'Add from a spreadsheet' }).click()
    await page
      .getByLabel('Rows')
      .fill(
        'Idea\tLabels\tWhen\nPie\tLaunch week, 2031-04-20\t2031-05-10 09:00\nTea\t2031-04-20\t2031-05-11 09:00',
      )
    await page.getByRole('button', { name: /^Add 2/ }).click()
    await see(page.locator('.qrow', { hasText: 'Pie' }))
    const [pie] = await c.ok('posts.list', { q: 'pie' })
    expect(pie).toMatchObject({ text: 'Pie', labels: ['Launch week', '2031-04-20'] })
    const [tea] = await c.ok('posts.list', { q: 'tea' })
    expect(tea.labels).toEqual(['2031-04-20'])
    expect(tea.scheduledAt.toISOString()).toStartWith('2031-05-1')
    await page.close()
  })

  test('an AI agent labels posts, reads one label, and leaves labels as they were', async () => {
    const c = await ready()
    const { token } = await c.ok('tokens.create', { name: 'Agent', scope: 'write' })
    const agent = mcpClient(s.base, token)
    const tool = async (name: string, args: object) =>
      JSON.parse((await agent('tools/call', { name, arguments: args })).body.result.content[0].text)
    const { id } = await write('Agents read this', { labels: ['Launch'] })
    await tool('label_posts', { ids: [id], add: ['agents'], remove: ['launch'] })
    const { items } = await tool('list_posts', { label: 'AGENTS' })
    expect(items).toMatchObject([{ id, labels: ['agents'] }])
    await tool('update_post', { id, text: 'Agents read this now' })
    const after = await c.ok('posts.get', { id })
    expect(after).toMatchObject({ text: 'Agents read this now', labels: ['agents'] })
    const many = Array.from({ length: 11 }, (_, i) => `l${i}`)
    const save = { id, channels: ['bluesky'], text: 'Too many', action: 'draft', labels: many }
    expect(await c.err('posts.save', save)).toContain('A post takes at most 10 labels.')
  })

  test('a post that repeats keeps its labels', async () => {
    const c = await ready()
    const { id } = await write('Every Monday', { action: 'now', repeat: 'week', labels: ['Menu'] })
    await waitForPost(c, id, 'published')
    const next = await c.ok('posts.list', { status: ['scheduled'], q: 'Every Monday' })
    expect(next.map((p: any) => p.labels)).toEqual([['Menu']])
  })
})
