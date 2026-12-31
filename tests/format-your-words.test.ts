// Bold, italics, buttons and links in words: shown on Telegram and Discord, left out everywhere else.
import { describe, expect, test } from 'bun:test'

import {
  browser,
  copied,
  errors,
  gone,
  login,
  openBrowser,
  s,
  see,
  shot,
  track,
  up,
} from './browser'
import {
  type Client,
  connectAll,
  connectDiscord,
  connectTelegram,
  mcpClient,
  signIn,
  uploadPng,
  waitForPost,
} from './harness'

openBrowser()

let c: Client
const ready = async () => {
  if (c) return c
  c = await signIn(s, 'full', 'Laptop')
  await connectAll(c)
  await connectTelegram(c)
  await connectDiscord(c)
  await c.ok('settings.finishSetup')
  return c
}
const send = async (post: object) => {
  const c = await ready()
  up.clear()
  const p = await c.ok('posts.save', { action: 'now', ...post })
  await waitForPost(c, p.id, 'published')
  return p.id as string
}
const telegram = (method = 'sendMessage') =>
  up.find((x) => x.path.endsWith(`/${method}`)).map((x) => x.body)
const discord = () =>
  up
    .find((x) => x.host === 'discord.com' && x.method === 'POST')
    .map((x) => JSON.parse(x.body.payload_json).content)

describe('words with formatting', () => {
  test('bold, italics and links show on Telegram and Discord, and the others get plain words', async () => {
    await send({
      channels: ['telegram', 'discord', 'x', 'bluesky'],
      text: '# News\n**Open** _late_: [see the menu](https://files.example/a_b) 2*3*4',
    })
    const [{ text, entities }] = telegram()
    expect(text).toBe('News\nOpen late: see the menu 2*3*4')
    expect(entities).toEqual([
      { type: 'bold', offset: 0, length: 4 },
      { type: 'bold', offset: 5, length: 4 },
      { type: 'italic', offset: 10, length: 4 },
      { type: 'text_link', offset: 16, length: 12, url: 'https://files.example/a_b' },
    ])
    // What is not meant as a mark shows as it was typed.
    expect(discord()).toEqual([
      '**News**\n**Open** *late*: [see the menu](https://files.example/a_b) 2\\*3\\*4',
    ])
    const plain = 'News\nOpen late: see the menu https://files.example/a_b 2*3*4'
    expect(up.find((x) => x.path === '/2/tweets').map((x) => x.body.text)).toEqual([plain])
    const [post] = up.find((x) => x.path.endsWith('createRecord'))
    // Bluesky shows a link without its https://.
    expect(post.body.record.text).toBe(plain.replace('https://', ''))
  })

  test('a picture written as in Markdown is a link where only articles show it', async () => {
    await send({
      channels: ['discord', 'x'],
      text: '![The shop](https://files.example/a.png)\nHurry![Buy](https://files.example/b)',
    })
    expect(discord()).toEqual([
      '[The shop](https://files.example/a.png)\nHurry![Buy](https://files.example/b)',
    ])
    expect(up.find((x) => x.path === '/2/tweets').map((x) => x.body.text)).toEqual([
      'The shop https://files.example/a.png\nHurry!Buy https://files.example/b',
    ])
  })

  test('marks can be inside one another, and a list with stars shows dashes', async () => {
    await send({
      channels: ['telegram', 'discord'],
      text: '**Open _late_ at [the pier](https://files.example/a) again**\n*Free* bread\n* Soup\n* Rye',
    })
    const [{ text, entities }] = telegram()
    expect(text).toBe('Open late at the pier again\nFree bread\n- Soup\n- Rye')
    expect(entities).toEqual([
      { type: 'bold', offset: 0, length: 27 },
      { type: 'italic', offset: 5, length: 4 },
      { type: 'text_link', offset: 13, length: 8, url: 'https://files.example/a' },
      { type: 'italic', offset: 28, length: 4 },
    ])
    expect(discord()).toEqual([
      '**Open *late* at [the pier](https://files.example/a) again**\n*Free* bread\n\\- Soup\n\\- Rye',
    ])
  })

  test('lines that start with > are a quote on Telegram and Discord, and stay as typed elsewhere', async () => {
    const text = 'She said:\n> **Good** bread\n>\n> is _slow_ bread.\nWe agree.\n>be me\n-> or not'
    await send({ channels: ['telegram', 'discord', 'x'], text })
    const [{ text: words, entities }] = telegram()
    expect(words).toBe('She said:\nGood bread\n\nis slow bread.\nWe agree.\n>be me\n-> or not')
    expect(entities).toEqual([
      { type: 'blockquote', offset: 10, length: 26 },
      { type: 'bold', offset: 10, length: 4 },
      { type: 'italic', offset: 25, length: 4 },
    ])
    expect(discord()).toEqual([
      'She said:\n> **Good** bread\n> \n> is *slow* bread.\nWe agree.\n\\>be me\n\\-> or not',
    ])
    expect(up.find((x) => x.path === '/2/tweets').map((x) => x.body.text)).toEqual([
      'She said:\n> Good bread\n>\n> is slow bread.\nWe agree.\n>be me\n-> or not',
    ])
  })

  test('words between ` are code on Telegram and Discord, and nothing in them is a mark', async () => {
    const lines = '```sh\ndocker pull wing_post\ndocker run **it** `x`\n```'
    const text = `**Update** with \`docker _pull_ x\` today\n${lines}\nLike the \`90s and \`80s.`
    await send({ channels: ['telegram', 'discord', 'x'], text })
    const [{ text: words, entities }] = telegram()
    expect(words).toBe(
      'Update with docker _pull_ x today\ndocker pull wing_post\ndocker run **it** `x`\nLike the `90s and `80s.',
    )
    expect(entities).toEqual([
      { type: 'bold', offset: 0, length: 6 },
      { type: 'code', offset: 12, length: 15 },
      { type: 'pre', offset: 34, length: 43 },
    ])
    expect(discord()).toEqual([
      `**Update** with \`docker _pull_ x\` today\n${lines}\nLike the \\\`90s and \\\`80s.`,
    ])
    expect(up.find((x) => x.path === '/2/tweets').map((x) => x.body.text)).toEqual([
      text.replace('**Update**', 'Update'),
    ])
    // In a link's address they are part of it.
    await send({ channels: ['telegram'], text: '[Docs](https://ann.example/`id`) or `echo hi`' })
    expect(telegram()[0]).toMatchObject({
      text: 'Docs or echo hi',
      entities: [
        { type: 'text_link', url: 'https://ann.example/`id`' },
        { type: 'code', offset: 8, length: 7 },
      ],
    })
  })

  test('a link whose address has brackets in it is a link too', async () => {
    const to = 'https://en.wikipedia.org/wiki/Rye_(grain)'
    await send({
      channels: ['telegram', 'discord', 'x'],
      text: `Baked with ([rye](${to})) today\n[[Read more]](${to})`,
    })
    const [{ text, entities, reply_markup }] = telegram()
    expect(text).toBe('Baked with (rye) today')
    expect(entities).toEqual([{ type: 'text_link', offset: 12, length: 3, url: to }])
    expect(JSON.stringify(reply_markup)).toContain(to)
    expect(discord()).toEqual([`Baked with ([rye](${to})) today`])
    expect(up.find((x) => x.path === '/2/tweets').map((x) => x.body.text)).toEqual([
      `Baked with (rye ${to}) today\nRead more ${to}`,
    ])
  })

  test('bold and italics work where words have no space around them', async () => {
    for (const [typed, shown] of [
      ['日本語の**太字**と_斜体_です', '日本語の太字と斜体です'],
      ['**단어**는 좋다', '단어는 좋다'],
      ['**N**ever ***ever***', 'Never ever'],
    ]) {
      await send({ channels: ['telegram', 'x'], text: typed })
      const [{ text, entities }] = telegram()
      expect(text).toBe(shown)
      expect(entities.some((x: any) => x.type === 'bold')).toBe(true)
      expect(up.find((x) => x.path === '/2/tweets').map((x) => x.body.text)).toEqual([shown])
    }
  })

  test('under a photo, behind a warning, and once the words are changed', async () => {
    const c = await ready()
    const photo = await uploadPng(c, 'pier.png')
    await send({ channels: ['telegram'], text: 'The **pier**', media: [{ id: photo.id }] })
    const [sent] = telegram('sendPhoto')
    expect(sent.caption).toBe('The pier')
    expect(JSON.parse(sent.caption_entities)).toEqual([{ type: 'bold', offset: 4, length: 4 }])
    await send({ channels: ['telegram'], text: 'He **dies**', warning: 'Spoiler' })
    expect(telegram()[0]).toMatchObject({
      text: 'Spoiler\n\nHe dies',
      entities: [
        { type: 'spoiler', offset: 9, length: 7 },
        { type: 'bold', offset: 12, length: 4 },
      ],
    })
    const id = await send({ channels: ['telegram'], text: 'Open' })
    await c.ok('posts.reword', { id, channels: ['telegram'], text: '_Closed_' })
    expect(telegram('editMessageText')[0]).toMatchObject({
      text: 'Closed',
      entities: [{ type: 'italic', offset: 0, length: 6 }],
    })
  })

  test('marks and hidden addresses do not count toward the limit of Telegram', async () => {
    const c = await ready()
    const check = async (text: string) =>
      (await c.ok('posts.check', { channels: ['telegram'], text, action: 'now' })).problems
    expect(await check(`**${'a'.repeat(32_768)}**`)).toEqual([])
    expect(await check(`**${'a'.repeat(32_769)}**`)).toEqual([
      'The Telegram version is 1 character too long.',
    ])
  })

  test('the question of a poll has no marks', async () => {
    await send({
      channels: ['telegram', 'discord'],
      text: 'A **big** day\n**Tea** or coffee?',
      poll: { options: ['Tea', 'Coffee'], days: 1 },
    })
    expect(telegram('sendPoll')[0]).toMatchObject({
      question: 'Tea or coffee?',
      description: 'A big day',
    })
    expect(discord()).toEqual(['A **big** day'])
  })

  test('a button with a link goes under the post, and other channels get its words and link', async () => {
    const c = await ready()
    const text =
      'New **shoes**.\n[[Shop now]](https://shop.example/a_b)\n[[Call us]](https://shop.example/call)'
    const id = await send({ channels: ['telegram', 'discord', 'x'], text })
    const link = (words: string, url: string) => ({ type: 2, style: 5, label: words, url })
    expect(telegram()[0]).toMatchObject({
      text: 'New shoes.',
      reply_markup: {
        inline_keyboard: [
          [{ text: 'Shop now', url: 'https://shop.example/a_b' }],
          [{ text: 'Call us', url: 'https://shop.example/call' }],
        ],
      },
    })
    const [sent] = up.find((x) => x.host === 'discord.com' && x.method === 'POST')
    // Discord leaves buttons out where this is not said.
    expect(sent.query.with_components).toBe('true')
    expect(JSON.parse(sent.body.payload_json)).toMatchObject({
      content: 'New **shoes**.',
      components: [
        { type: 1, components: [link('Shop now', 'https://shop.example/a_b')] },
        { type: 1, components: [link('Call us', 'https://shop.example/call')] },
      ],
    })
    expect(up.find((x) => x.path === '/2/tweets')[0].body.text).toBe(
      'New shoes.\nShop now https://shop.example/a_b\nCall us https://shop.example/call',
    )

    // Changed later, the buttons are those of the new words.
    up.clear()
    const change = (text: string) =>
      c.ok('posts.reword', { id, channels: ['telegram', 'discord'], text })
    await change('Last pairs.\n[[Shop now]](https://shop.example/last)')
    expect(telegram('editMessageText')[0]).toMatchObject({
      text: 'Last pairs.',
      reply_markup: { inline_keyboard: [[{ text: 'Shop now', url: 'https://shop.example/last' }]] },
    })
    up.clear()
    await change('Sold out.')
    expect(telegram('editMessageText')[0].reply_markup).toBeUndefined()
    const [edit] = up.find((x) => x.host === 'discord.com' && x.method === 'PATCH')
    expect(edit.query.with_components).toBe('true')
    expect(edit.body).toMatchObject({ content: 'Sold out.', components: [] })
  })

  test('a sixth button, or one with a very long address, is a link in the words', async () => {
    const long = `https://shop.example/${'a'.repeat(490)}`
    const one = (n: number) => `[[Size ${n}]](https://shop.example/${n})`
    await send({
      channels: ['telegram'],
      text: ['Pick', `[[Long]](${long})`, ...[1, 2, 3, 4, 5, 6].map(one)].join('\n'),
    })
    const [{ text, reply_markup }] = telegram()
    expect(text).toBe('Pick\nLong\nSize 6')
    expect(reply_markup.inline_keyboard.flat().map((b: any) => b.text)).toEqual(
      [1, 2, 3, 4, 5].map((n) => `Size ${n}`),
    )
  })

  test('where a message can have no button, it is a link in the words', async () => {
    const c = await ready()
    const [a, b] = [await uploadPng(c, 'a.png'), await uploadPng(c, 'b.png')]
    const text = 'Shoes\n[[Shop]](https://shop.example)'
    const shop = { type: 'text_link', offset: 6, length: 4, url: 'https://shop.example' }
    await send({ channels: ['telegram'], text, media: [{ id: a.id }] })
    const [one] = telegram('sendPhoto')
    expect(one.caption).toBe('Shoes')
    expect(JSON.parse(one.reply_markup).inline_keyboard[0][0].text).toBe('Shop')
    // Several photos.
    const id = await send({
      channels: ['telegram', 'discord'],
      text,
      media: [{ id: a.id }, { id: b.id }],
    })
    const [album] = telegram('sendMediaGroup')
    expect(JSON.parse(album.media)[0]).toMatchObject({
      caption: 'Shoes\nShop',
      caption_entities: [shop],
    })
    expect(discord()).toEqual(['Shoes'])
    await c.ok('posts.reword', { id, channels: ['telegram'], text: `More ${text}` })
    expect(telegram('editMessageCaption')[0]).toMatchObject({ caption: 'More Shoes\nShop' })
    // Words too long to go under them are a message of their own.
    await send({
      channels: ['telegram'],
      text: `${'a'.repeat(1025)}\n[[Shop]](https://shop.example)`,
      media: [{ id: a.id }, { id: b.id }],
    })
    expect(telegram()[0].reply_markup.inline_keyboard[0][0].text).toBe('Shop')
    // What a warning covers, and a post that is nothing but a button.
    await send({ channels: ['telegram', 'discord'], text, warning: 'Shopping' })
    expect(telegram()[0].reply_markup).toBeUndefined()
    expect(discord()).toEqual(['Shopping\n\n||Shoes\n[Shop](https://shop.example)||'])
    await send({ channels: ['telegram'], text: '[[Shop]](https://shop.example)' })
    expect(telegram()[0]).toMatchObject({ text: 'Shop', entities: [{ ...shop, offset: 0 }] })
  })

  test('a link or button whose address was forgotten does not go out', async () => {
    const c = await ready()
    const post = { channels: ['telegram'], action: 'now' }
    for (const [text, says] of [
      ['Open\n[[Read more]](https://)', 'The link “Read more” has no address yet.'],
      ['[](https://)', 'A link has no address yet.'],
      ['[](https://files.example/)', 'The link to files.example has no words yet.'],
    ])
      expect(await c.err('posts.save', { ...post, text })).toContain(says)
    // A draft may well be half written, and code is no link.
    await c.ok('posts.save', { ...post, text: '[Menu](https://)', action: 'draft' })
    await send({ channels: ['telegram'], text: 'list[0]() and [x] (https://files.example)' })
  })

  test('names, faces and stars that are no marks stay as typed', async () => {
    const text = '@_anna_ -_- ¯\\_(ツ)_/¯ *sighs* f**k a_b_c __init__ #_x'
    await send({ channels: ['x', 'telegram'], text })
    expect(up.find((x) => x.path === '/2/tweets')[0].body.text).toBe(text)
    expect(telegram()[0].text).toBe(text)
    expect(telegram()[0].entities).toBeUndefined()
  })

  test('the composer has buttons and keys for it, and its preview shows it', async () => {
    await ready()
    const page = track(await browser.newPage({ viewport: { width: 1280, height: 900 } }))
    await login(page, 'write', 'Bold')
    await page.getByRole('button', { name: 'New post', exact: true }).click()
    const dialog = page.getByRole('dialog')
    const words = dialog.locator('#cm-text')
    const format = dialog.getByRole('group', { name: 'Formatting' })
    const pick = (what: string) =>
      words.evaluate((box: HTMLTextAreaElement, what) => {
        box.focus()
        box.setSelectionRange(box.value.indexOf(what), box.value.indexOf(what) + what.length)
      }, what)
    await words.fill('Open late: see the menu')
    // A space picked along with the word stays outside.
    await pick('Open ')
    await format.getByRole('button', { name: 'Bold' }).click()
    expect(await words.inputValue()).toBe('**Open** late: see the menu')
    // Pressed again, it is taken off.
    await format.getByRole('button', { name: 'Bold' }).click()
    expect(await words.inputValue()).toBe('Open late: see the menu')
    await page.keyboard.press('ControlOrMeta+b')
    await pick('late')
    await page.keyboard.press('ControlOrMeta+i')
    await pick('see the menu')
    await format.getByRole('button', { name: 'Link' }).click()
    await page.keyboard.type('https://files.example/menu')
    expect(await words.inputValue()).toBe(
      '**Open** _late_: [see the menu](https://files.example/menu)',
    )
    await see(
      dialog,
      'Bold, italics, quotes, buttons and links in words show on Telegram and Discord.',
    )
    await see(dialog, 'get the words without the marks.')
    await dialog.getByRole('button', { name: 'Preview on Telegram' }).click()
    const preview = dialog.locator('.cm-prev')
    await see(preview, 'Open late: see the menu')
    await see(preview.locator('b', { hasText: 'Open' }))
    await see(preview.locator('i', { hasText: 'late' }))
    await shot(page, 'formatting')
    await dialog.getByRole('button', { name: 'Preview on X' }).click()
    await see(preview, 'Open late: see the menu files.example/menu')
    // A button goes under the words, its link still to type.
    await format.getByRole('button', { name: 'Button' }).click()
    await page.keyboard.type('https://files.example/book')
    expect(await words.inputValue()).toBe(
      '**Open** _late_: [see the menu](https://files.example/menu)\n[[Read more]](https://files.example/book)',
    )
    await see(preview, 'Read more files.example/book')
    for (const name of ['Discord', 'Telegram']) {
      await dialog.getByRole('button', { name: `Preview on ${name}` }).click()
      await see(preview.locator('.pv-btn', { hasText: 'Read more' }))
      expect(await preview.locator('.pv-text').innerText()).toBe('Open late: see the menu')
      await shot(page, `button-${name}`)
    }
    // A quote: each line the picked words are on, and pressed again, none.
    await words.fill('She said:\n\n**Good** bread\nis slow bread.\nWe agree.')
    await pick('bread\nis')
    await format.getByRole('button', { name: 'Quote' }).click()
    const quoted = 'She said:\n\n> **Good** bread\n> is slow bread.\nWe agree.'
    expect(await words.inputValue()).toBe(quoted)
    await see(preview.locator('.pv-quoted', { hasText: /^Good bread\nis slow bread\.$/ }))
    await see(preview.locator('.pv-quoted b', { hasText: 'Good' }))
    await see(dialog, 'get the words without the marks, a quote with its >.')
    // The empty line before it stays.
    const [box, said] = await Promise.all([
      preview.locator('.pv-quoted').boundingBox(),
      preview.getByText('She said:').boundingBox(),
    ])
    expect(box!.y - said!.y).toBeGreaterThan(35)
    await shot(page, 'quote')
    await page.setViewportSize({ width: 390, height: 844 })
    await shot(page, 'quote-phone')
    await page.setViewportSize({ width: 1280, height: 900 })
    await pick('**Good** bread\n> is')
    await format.getByRole('button', { name: 'Quote' }).click()
    expect(await words.inputValue()).toBe(quoted.replaceAll('> ', ''))
    // Only where a channel shows it.
    for (const name of ['Telegram', 'Discord'])
      await dialog.getByRole('button', { name, exact: true }).click()
    await gone(format)
    await see(dialog, 'get the words without the marks.')
    await page.close()
    expect(errors).toEqual([])
  })

  test('letters drawn bold, which a screen reader leaves out, become plain in one press', async () => {
    await ready()
    const page = track(await browser.newPage({ viewport: { width: 390, height: 844 } }))
    await login(page, 'write', 'Phone')
    await page.getByRole('button', { name: 'New post' }).first().click()
    const dialog = page.getByRole('dialog')
    const words = dialog.locator('#cm-text')
    const hint = dialog.getByText('Screen readers leave out letters')
    await words.fill('Bread for 5 € at noon')
    expect(await hint.count()).toBe(0)
    const drawn = '𝗙𝗿𝗲𝘀𝗵 𝑇ℎ𝑒 𝗰𝗮̀ 𝗽𝗵𝗲̂ 𝟮𝟰 😀 for **you**'
    await words.fill(drawn)
    await see(hint)
    await shot(page, 'drawn-letters')
    await dialog.getByRole('button', { name: 'Use plain letters' }).click()
    expect(await words.inputValue()).toBe('Fresh The cà phê 24 😀 for **you**')
    await gone(hint)
    await page.getByRole('button', { name: 'Undo' }).click()
    expect(await words.inputValue()).toBe(drawn)
    await page.close()
    expect(errors).toEqual([])
  })

  test("with a channel's own words, its tab and the count of characters are in view", async () => {
    await ready()
    const page = track(await browser.newPage({ viewport: { width: 1280, height: 800 } }))
    await login(page, 'write', 'Own words')
    await page.getByRole('button', { name: 'New post', exact: true }).click()
    const dialog = page.getByRole('dialog')
    const tab = dialog.locator('.ctab', { hasText: 'My channel' })
    await tab.click()
    await dialog.getByLabel('Post text').fill('Only for the channel')
    await see(dialog.getByRole('button', { name: 'Use main text' }))
    const editor = (await dialog.locator('.editor').boundingBox())!
    for (const part of [tab, dialog.locator('.ed-count')]) {
      const box = (await part.boundingBox())!
      expect(box.x).toBeGreaterThanOrEqual(editor.x)
      expect(box.x + box.width).toBeLessThanOrEqual(editor.x + editor.width)
    }
    await page.close()
  })

  test('text pasted from Google Docs or a web page keeps its bold, italics and links', async () => {
    await ready()
    const page = track(await browser.newPage())
    await page.context().grantPermissions(['clipboard-read', 'clipboard-write'])
    await login(page, 'write', 'Paste')
    await page.getByRole('button', { name: 'New post', exact: true }).click()
    const dialog = page.getByRole('dialog')
    const words = dialog.locator('#cm-text')
    const paste = async (html: string, text: string, key = 'ControlOrMeta+v') => {
      await copied(page, html, text)
      await words.fill('')
      await words.press(key)
      return words.inputValue()
    }
    // As Google Docs writes it: all in a <b> that is not bold.
    const doc = `<b style="font-weight:normal"><h2><span style="font-weight:400">Autumn</span></h2>
      <p><span style="font-weight:700">Fresh bread</span><span style="font-weight:400"> at </span>
      <a href="https://files.example/menu"><span style="font-style:italic">our bakery</span></a>.</p>
      <ol><li><span style="font-weight:700">N</span><span>ever late</span></li></ol>
      <ul><li><span>Closed on Monday</span></li></ul></b>`
    const plain = 'Autumn\n\nFresh bread at our bakery.\n1. Never late\n* Closed on Monday'
    const marked =
      'Autumn\n\n**Fresh bread** at _[our bakery](https://files.example/menu)_.\n1. **N**ever late\n* Closed on Monday'
    expect(await paste(doc, plain)).toBe(marked)
    await page.keyboard.press('ControlOrMeta+z')
    expect(await words.inputValue()).toBe('')
    // The browser's own way to paste only the words.
    expect(await paste(doc, plain, 'ControlOrMeta+Shift+v')).toBe(plain)
    // Of a link that is bold in part, only the link stays.
    const half = '<a href="https://a.example/x"><b>Rye</b><i> bread</i></a> today'
    expect(await paste(half, 'Rye bread today')).toBe('[Rye bread](https://a.example/x) today')
    // What cannot be marked, or is marked already, comes as it is.
    for (const [html, text] of [
      ['un<i>believ</i>able <a href="mailto:a@b.example">Write us</a>', 'unbelievable Write us'],
      ['<b>**Hi**</b> there', '**Hi** there'],
      ['<a href="https://a.example/x">https://a.example/x</a>', 'https://a.example/x'],
      ['<a href="https://a.example/">a.example</a>', 'a.example'],
    ])
      expect(await paste(html, text)).toBe(text)
    // Where no channel shows it, only the words.
    for (const name of ['Telegram', 'Discord'])
      await dialog.getByRole('button', { name, exact: true }).click()
    expect(await paste(doc, plain)).toBe(plain)
    await page.close()
    expect(errors).toEqual([])
  })

  test('lists and the activity log name a post without its marks', async () => {
    const c = await ready()
    await c.ok('posts.save', {
      channels: ['telegram'],
      text: '**Soup** is _back_',
      action: 'draft',
    })
    const page = track(await browser.newPage({ viewport: { width: 1280, height: 900 } }))
    await login(page, 'write', 'Lists')
    await page.goto(s.base + 'queue?filter=draft')
    await see(page.locator('.qrow'), 'Soup is back')
    await page.goto(s.base + 'settings/activity')
    await see(page.locator('main'), 'Soup is back')
    await page.close()
  })

  test('an AI agent can write it', async () => {
    const c = await ready()
    const { token } = await c.ok('tokens.create', { name: 'Claude', scope: 'write' })
    const agent = mcpClient(s.base, token)
    up.clear()
    const args = { channels: ['telegram', 'bluesky'], text: 'Our **new** bread' }
    const r = (await agent('tools/call', { name: 'publish_now', arguments: args })).body.result
    expect(r.structuredContent.notes).toBeUndefined()
    await waitForPost(c, r.structuredContent.id, 'published')
    expect(telegram()[0].entities).toEqual([{ type: 'bold', offset: 4, length: 3 }])
    const [post] = up.find((x) => x.path.endsWith('createRecord'))
    expect(post.body.record.text).toBe('Our new bread')
  })
})
