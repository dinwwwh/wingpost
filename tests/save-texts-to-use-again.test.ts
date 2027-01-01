// Saved texts: words used again and again, put into a post or a reply with one click.
import { describe, expect, test } from 'bun:test'

import { devices } from 'playwright'

import { browser, gone, login, openBrowser, s, see, shot, track } from './browser'
import { connectAll, mcpClient, serverDb, signIn, until } from './harness'

openBrowser()

test('a hashtag of your other posts is offered as you type it, those used most first', async () => {
  const c = await signIn(s, 'full', 'API')
  await connectAll(c)
  await c.ok('settings.finishSetup')
  const save = (text: string, more = {}) =>
    c.ok('posts.save', { channels: ['bluesky'], text, action: 'draft', ...more })
  await save('One #Sourdough')
  await save('Two #Saigon #sourdough')
  await save('Three', { firstComment: '#Sourdough', overrides: { bluesky: 'Three #sổtay' } })
  // Of another client, on a channel this post does not go to.
  await save('Four #Salon', { channels: ['x'] })
  const page = track(await browser.newPage({ viewport: { width: 1280, height: 900 } }))
  await login(page, 'draft', 'Hashtags')
  await page.getByRole('button', { name: 'New post', exact: true }).click()
  const dialog = page.getByRole('dialog')
  for (const name of ['X', 'Facebook'])
    await dialog.getByRole('button', { name, exact: true }).click()
  const words = dialog.getByLabel('Post text')
  const offered = dialog.getByRole('group', { name: 'Your hashtags' })
  await words.pressSequentially('Fresh bread #')
  await see(offered.getByRole('button').nth(2))
  expect(await offered.getByRole('button').first().innerText()).toBe('#Sourdough')
  await page.keyboard.type('s')
  await shot(page, 'hashtags-offered')
  await page.keyboard.type('a')
  expect(await offered.getByRole('button').allInnerTexts()).toEqual(['#Saigon'])
  await offered.getByRole('button').click()
  await gone(offered)
  // Typing goes on after it, and it is not offered twice.
  await page.keyboard.type('#')
  expect(await words.inputValue()).toBe('Fresh bread #Saigon #')
  await see(offered.getByRole('button').nth(1))
  expect(await offered.innerText()).not.toContain('#Saigon')
  await page.keyboard.type('1 in town')
  await gone(offered)

  // The first comment too.
  await dialog.getByRole('button', { name: 'First comment' }).click()
  const comment = dialog.getByLabel('First comment text')
  await comment.pressSequentially('#SOU')
  await offered.getByRole('button', { name: '#Sourdough' }).click()
  expect(await comment.inputValue()).toBe('#Sourdough ')
  await page.close()
})

describe('saved texts', () => {
  test('saved hashtags go into a post where the cursor was, and into its first comment', async () => {
    const api = await signIn(s, 'full', 'API')
    await connectAll(api)
    await api.ok('settings.finishSetup')
    const page = track(await browser.newPage({ viewport: { width: 1280, height: 900 } }))
    await login(page, 'draft', 'Notebook')
    await page.getByRole('button', { name: 'New post', exact: true }).click()
    const dialog = page.getByRole('dialog')
    const words = dialog.getByLabel('Post text')
    await words.fill('Fresh bread today. Come by!')
    const open = dialog.getByRole('button', { name: 'Saved texts' })
    await open.click()
    const add = dialog.getByLabel('New saved text')
    await add.fill('#bakery #sourdough\n#hanoi')
    // The next one is typed while the list still loads: it stays.
    const typed = Promise.withResolvers<void>()
    await page.route('**/api/rpc/texts/list', async (r) => (await typed.promise, r.continue()))
    await dialog.getByRole('button', { name: 'Save', exact: true }).click()
    await see(page.locator('.toast'), 'Text saved')
    await add.fill('https://bakery.example/menu')
    typed.resolve()
    await dialog.getByRole('button', { name: 'Save', exact: true }).click()
    const tags = dialog.getByRole('button', { name: '#bakery #sourdough #hanoi', exact: true })
    await see(tags)
    await see(dialog.getByRole('button', { name: 'https://bakery.example/menu', exact: true }))
    await shot(page, '06f-saved-texts')
    // At the end, after a space.
    await tags.click()
    await until(async () =>
      (await words.inputValue()).endsWith('Come by! #bakery #sourdough\n#hanoi'),
    )
    await gone(add)
    // In the middle, over the words picked there.
    await words.evaluate((el: HTMLTextAreaElement) => el.setSelectionRange(6, 11))
    await open.click()
    await dialog.getByRole('button', { name: 'https://bakery.example/menu', exact: true }).click()
    expect(await words.inputValue()).toStartWith('Fresh https://bakery.example/menu today.')
    // The keyboard's undo takes it back, as with typed words.
    await page.keyboard.press('ControlOrMeta+z')
    expect(await words.inputValue()).toStartWith('Fresh bread today.')
    // The box last typed in takes it: here the first comment.
    await dialog
      .getByRole('button', { name: /^Facebook/ })
      .first()
      .click()
    await dialog.getByRole('button', { name: 'First comment' }).click()
    await dialog.getByLabel('First comment text').fill('Menu:')
    await open.click()
    await dialog.getByRole('button', { name: 'https://bakery.example/menu', exact: true }).click()
    expect(await dialog.getByLabel('First comment text').inputValue()).toBe(
      'Menu: https://bakery.example/menu',
    )
    await page.close()
    const log = (await api.ok<any[]>('audit.list', { q: 'text' })).map((e) => e.summary)
    expect(log).toContain('Saved the text “#bakery #sourdough #hanoi” to use again')
  })

  test('one of many saved texts is found by its words', async () => {
    const api = await signIn(s, 'full', 'API')
    for (const w of [
      'Opening hours',
      'Parking',
      'Gluten free',
      'Orders',
      'Jobs',
      'Delivery',
      'Gift cards',
    ])
      await api.ok('texts.save', { text: `${w}: thank you for asking!` })
    const page = track(await browser.newPage({ viewport: { width: 1280, height: 900 } }))
    await login(page, 'draft', 'Finder')
    await page.getByRole('button', { name: 'New post', exact: true }).click()
    const dialog = page.getByRole('dialog')
    await dialog.getByRole('button', { name: 'Saved texts' }).click()
    const find = dialog.getByLabel('Find saved texts')
    await find.fill('asking free')
    await gone(dialog.getByRole('button', { name: /^Parking/ }))
    await shot(page, '06g-saved-texts-found')
    await dialog.getByRole('button', { name: /^Gluten free/ }).click()
    expect(await dialog.getByLabel('Post text').inputValue()).toBe(
      'Gluten free: thank you for asking!',
    )
    await dialog.getByRole('button', { name: 'Saved texts' }).click()
    await find.fill('nothing like it')
    await see(dialog, 'No text has these words.')
    await page.close()
  })

  test('a post opened again gets a saved text at its end, not before its words', async () => {
    const api = await signIn(s, 'full', 'API')
    await api.ok('texts.save', { text: '#weekend' })
    await api.ok('posts.save', { channels: ['bluesky'], text: 'Open on Sunday', action: 'draft' })
    const page = track(await browser.newPage(devices['iPhone 13']))
    await login(page, 'full', 'Phone')
    await page.goto(s.base + 'queue')
    await page.getByRole('button', { name: /^Drafts/ }).click()
    await page.locator('.qrow', { hasText: 'Open on Sunday' }).click()
    const dialog = page.getByRole('dialog')
    await dialog.getByRole('button', { name: 'Saved texts' }).click()
    await see(dialog.getByRole('button', { name: '#weekend', exact: true }))
    // What it opened is on the screen, not above it.
    const box = (await dialog.getByRole('group', { name: 'Saved texts' }).boundingBox())!
    expect(box.y).toBeGreaterThan(-1)
    expect(box.y + box.height).toBeLessThan(page.viewportSize()!.height)
    await shot(page, '06g-saved-texts-phone')
    expect(await page.evaluate(() => document.documentElement.scrollWidth - screen.width)).toBe(0)
    // Escape closes them alone, not the post.
    await page.keyboard.press('Escape')
    await dialog.getByRole('group', { name: 'Saved texts' }).waitFor({ state: 'hidden' })
    expect(await dialog.getByLabel('Post text').inputValue()).toBe('Open on Sunday')
    await dialog.getByRole('button', { name: 'Saved texts' }).click()
    await dialog.getByRole('button', { name: '#weekend', exact: true }).click()
    expect(await dialog.getByLabel('Post text').inputValue()).toBe('Open on Sunday #weekend')
    await page.close()
  })

  test('a usual answer goes into a reply, and a saved text can be deleted', async () => {
    const api = await signIn(s, 'full', 'API')
    await api.ok('texts.save', { text: 'Thank you! We open at 7.' })
    const db = serverDb(s)
    db.run(
      `INSERT INTO inbox (id, channel_id, remote_id, thread_key, post_text, author_name, text, reply_ref, created_at)
       VALUES ('i1', 'bluesky', 'r1', 't1', 'Fresh bread', 'Linh', 'When do you open?', '{}', ?)`,
      [Date.now()],
    )
    db.close()
    const page = track(await browser.newPage(devices['iPhone 13']))
    await login(page, 'write', 'Phone')
    await page.goto(s.base + 'inbox')
    await page.locator('.th', { hasText: 'Linh' }).click()
    await page.getByRole('button', { name: 'Saved texts' }).click()
    const answer = page.getByRole('button', { name: 'Thank you! We open at 7.', exact: true })
    await see(answer)
    await shot(page, '06h-saved-texts-reply')
    await answer.click()
    expect(await page.locator('#reply-in').inputValue()).toBe('Thank you! We open at 7.')
    // Asks once before it is gone.
    await page.getByRole('button', { name: 'Saved texts' }).click()
    await page
      .getByRole('button', { name: 'Delete the saved text Thank you! We open at 7.' })
      .click()
    await Bun.sleep(600)
    await page.getByRole('button', { name: 'Delete?' }).click()
    await gone(answer)
    expect(await api.ok<string[]>('texts.list')).not.toContain('Thank you! We open at 7.')
    await page.close()
  })

  test('an AI assistant sees them, so its drafts can have your usual hashtags', async () => {
    const c = await signIn(s, 'full', 'API')
    await c.ok('texts.save', { text: '#bread #hanoi\n#openearly' })
    const { token } = await c.ok('tokens.create', { name: 'Claude', scope: 'read' })
    const list = await mcpClient(s.base, token)('tools/call', { name: 'list_saved_texts' })
    expect(list.body.result.structuredContent.items[0]).toBe('#bread #hanoi\n#openearly')
    await c.ok('texts.remove', { text: '#bread #hanoi\n#openearly' })
  })

  test('the same text is kept once, and a full list says so', async () => {
    const api = await signIn(s, 'full', 'API')
    // A Mac can send the accents of a file or a page apart from their letters.
    for (const text of ['#cà-phê', '  #cà-phê ', '#cà-phê'.normalize('NFD')])
      await api.ok('texts.save', { text })
    const all = await api.ok<string[]>('texts.list')
    expect(all.filter((t) => t.normalize() === '#cà-phê')).toHaveLength(1)
    for (let i = all.length; i < 100; i++) await api.ok('texts.save', { text: `#tag${i}` })
    const r = await api.call('texts.save', { text: 'One too many' })
    expect(JSON.stringify(r.data ?? r)).toContain('You have 100 saved texts. Delete one')
    expect((await api.call('texts.save', { text: ' ' })).status).toBe(400)
  })
})
