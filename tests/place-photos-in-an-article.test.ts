// Photos between the words of an article, where the person wants them, instead of around the words.
import { beforeAll, describe, expect, test } from 'bun:test'

import { nsecEncode } from 'nostr-tools/nip19'
import type { Page } from 'playwright'

import { browser, login, openBrowser, s, see, shot, track, up } from './browser'
import {
  type Client,
  connectAll,
  connectBlogger,
  connectMicropub,
  connectWordPressCom,
  photo,
  PNG,
  signIn,
  until,
  upload,
  waitForPost,
} from './harness'
import { GHOST_KEY, nostrKey } from './upstream'

openBrowser()

/** What an article shows, in order: its words, and its photos by what they show. */
const order = (content: string) =>
  Array.from(
    content.matchAll(/Is hot|And big|And small|photo \d\]|\b(?:Door|Oven|Shelf)\b/g),
    ([x]) => x,
  )
const articles: Record<string, () => string> = {
  'wordpress-com': () => up.state.wp.posts.at(-1).content.raw,
  'ghost': () => up.state.gh.posts.at(-1).html,
  'blogger': () => up.state.bl.posts.at(-1).content,
  'micropub': () => up.state.mp.posts.at(-1).content[0],
  'devto': () => up.state.dev.articles.at(-1).body_markdown,
  'nostr': () => up.state.nostr.events.findLast((e) => e.kind === 30023)!.content,
  'bluesky': () => JSON.stringify([...up.state.bskyArticles.values()].at(-1)!.value.content),
  'listmonk': () => up.state.lm.campaigns.at(-1).body,
  'buttondown': () => up.state.bd.emails.at(-1).body,
}
const blogs = Object.keys(articles).slice(0, 7)

let c: Client
let photos: { id: string }[]
beforeAll(async () => {
  c = await signIn(s, 'full', 'Laptop')
  await c.ok('settings.finishSetup')
  await c.ok('settings.savePublicUrl', { url: 'https://post.example' })
  await connectAll(c)
  up.state.bl.blogs = [{ id: '11', name: 'Rye diary', url: 'http://rye.blogspot.com/' }]
  await connectBlogger(c)
  await connectMicropub(c)
  await connectWordPressCom(c)
  for (const [platform, keys] of Object.entries({
    ghost: { site: 'ghost.example', adminKey: GHOST_KEY },
    devto: { apiKey: 'dev-key' },
    nostr: { privateKey: nsecEncode(nostrKey('ana')) },
    listmonk: { server: 'https://lists.example', username: 'wingpost', token: 'lm-token' },
    buttondown: { apiKey: 'bd-key' },
  })) {
    await c.ok('channels.add', { platform })
    await c.ok('channels.saveKeys', { id: platform, keys })
    expect(await c.ok('channels.test', { id: platform })).not.toHaveProperty('error')
  }
  photos = [
    await upload(c, photo(40, 30), 'door.png', 'Door'),
    await upload(c, photo(40, 30), 'oven.png', 'Oven'),
    await upload(c, photo(40, 30), 'shelf.png', 'Shelf'),
  ]
})
const save = (text: string, channels: string[], more: object = {}) =>
  c.ok('posts.save', { channels, text, media: photos, action: 'now', asArticle: true, ...more })

describe('a photo between the words of an article', () => {
  test('stands where the text says it, on every blog and in every email', async () => {
    const { id } = await save(
      'Our oven\n\nIs hot\n[photo 2]\nAnd big\n\n#bread',
      Object.keys(articles),
    )
    await waitForPost(c, id, 'published')
    for (const [name, article] of Object.entries(articles)) {
      // The first photo is the cover, which some blogs keep apart from the words.
      const shown = order(article())
      expect([name, shown.filter((x) => x !== 'Door')]).toEqual([
        name,
        ['Is hot', 'Oven', 'And big', 'Shelf'],
      ])
      expect([0, -1]).toContain(shown.indexOf('Door'))
    }
    // dev.to and Blogger show it from here.
    for (const name of ['devto', 'blogger']) {
      const [, path] = /https:\/\/post\.example\/(media\/[^)"]+photo=2)/.exec(articles[name]())!
      const res = await fetch(s.base + path.replaceAll('&amp;', '&'))
      expect(res.headers.get('content-type')).toBe('image/jpeg')
    }
    // It stays there when the words change, or follows where they place it now.
    const text = 'Our oven\n\nIs hot\n\nAnd small\n\n[photo 2]\n\n#bread'
    expect(await c.ok('posts.reword', { id, channels: blogs, text })).toMatchObject({ failed: [] })
    for (const name of blogs)
      expect([name, order(articles[name]()).filter((x) => x !== 'Door')]).toEqual([
        name,
        ['Is hot', 'And small', 'Oven', 'Shelf'],
      ])
    // Signs that the website wrote in its own way stop nothing.
    up.state.wp.posts.at(-1).content.raw += '<img src="/a.png" alt="Tom&apos;s&nbsp;cat">'
    const big = text.replace('small', 'big')
    expect(await c.ok('posts.reword', { id, channels: blogs, text: big })).toMatchObject({
      failed: [],
    })
    for (const name of blogs)
      expect([name, order(articles[name]()).filter((x) => x !== 'Door')]).toEqual([
        name,
        ['Is hot', 'And big', 'Oven', 'Shelf'],
      ])
  })

  test('also in an article on X, while a post shows its photos as ever', async () => {
    const { id } = await save('Our oven\n\nIs hot\n[photo 1]\nAnd big', ['x'])
    await waitForPost(c, id, 'published')
    const { content_state: content, cover_media } = [...up.state.xArticles.values()].at(-1)
    const said = (media: string) => up.state.xMedia[media].alt
    expect(said(cover_media.media_id)).toBe('Oven')
    expect(
      content.blocks.map(
        (b: any) =>
          b.text.trim() ||
          said(content.entities[b.entity_ranges[0].key].value.data.media_items[0].media_id),
      ),
    ).toEqual(['Is hot', 'Door', 'And big', 'Shelf'])
    const post = await save('Our oven\n\nIs hot\n[photo 1]\nAnd big', ['bluesky'], {
      asArticle: false,
    })
    await waitForPost(c, post.id, 'published')
    const sent = up.find((x) => x.path.endsWith('createRecord')).at(-1)!
    expect(sent.body.record.text).toBe('Our oven\n\nIs hot\nAnd big')
    expect(sent.body.record.embed.images).toHaveLength(3)
  })

  test('above the title it opens the article', async () => {
    const { id } = await save('[photo 3]\nThe shelf\n\nIs hot', ['ghost'])
    await waitForPost(c, id, 'published')
    const there = up.state.gh.posts.find((x: any) => x.title === 'The shelf')
    expect(order(there.html)).toEqual(['Shelf', 'Is hot', 'Oven'])
  })

  test('on top of an article on Nostr it is the cover, until it is placed elsewhere', async () => {
    const { id } = await save('Our oven\n\n[photo 1]\n\nIs hot', ['nostr'], {
      media: photos.slice(0, 1),
    })
    await waitForPost(c, id, 'published')
    const newest = () => up.state.nostr.events.findLast((e) => e.kind === 30023)!
    expect(order(newest().content)).toEqual(['Is hot'])
    expect(newest().tags.some((t) => t[0] === 'image')).toBe(true)
    const text = 'Our oven\n\nIs hot\n\n[photo 1]'
    await c.ok('posts.reword', { id, channels: ['nostr'], text })
    expect(order(newest().content)).toEqual(['Is hot', 'Door'])
  })

  test('a blog post whose answer was lost is found with its photo between', async () => {
    up.fail['micro.example/micropub'] = { method: 'POST', status: 502, body: '', done: true }
    const { id } = await save('Mix it.\n\n[photo 2]\n\nBake it.', ['micropub'])
    const { targets } = await waitForPost(c, id, 'published')
    const there = up.state.mp.posts.filter((x: any) => x.content[0].includes('Bake it.'))
    expect(there).toHaveLength(1)
    expect(targets[0].remoteUrl).toBe(there[0].url[0])
  })

  test('in code it is only words', async () => {
    const code = '````\n```\n[photo 2]\n```\n````'
    const { id } = await save(`Our code\n\n${code}\n\nIs hot\n[photo 3]\u00a0\nAnd big`, ['ghost'])
    await waitForPost(c, id, 'published')
    const { html } = up.state.gh.posts.find((x: any) => x.title === 'Our code')
    expect(order(html)).toEqual(['photo 2]', 'Is hot', 'Shelf', 'And big', 'Oven'])
    const text = `Our code\n\n${code}\n\nIs hot\n[photo 3]\nAnd big`
    const post = await save(text, ['bluesky'], { asArticle: false })
    await waitForPost(c, post.id, 'published')
    const sent = up.find((x) => x.path.endsWith('createRecord')).at(-1)!
    expect(sent.body.record.text).toBe(`Our code\n\n${code}\n\nIs hot\nAnd big`)
  })

  test('a photo that is not there is said before it goes out', async () => {
    expect(
      await c.err('posts.save', {
        channels: ['ghost'],
        text: 'Our oven\n\n[photo 4]',
        media: photos,
        action: 'now',
      }),
    ).toContain('The text says [photo 4], but the post has no such photo.')
    expect(
      await c.err('posts.save', {
        channels: ['ghost'],
        text: 'Our code\n\n```\nmix()',
        overrides: { ghost: 'Our oven\n\n[photo 4]' },
        media: photos,
        action: 'now',
      }),
    ).toContain('The text says [photo 4], but the post has no such photo.')
  })

  test('is put there with a button, and moves along with its photo', async () => {
    const { id } = await c.ok('posts.save', {
      channels: ['ghost'],
      text: 'Our oven\n\nIs hot\n\nAnd big',
      media: photos,
      action: 'draft',
    })
    const page = track(await browser.newPage({ viewport: { width: 1280, height: 1100 } }))
    await login(page, 'full', 'Desk')
    await page.goto(`${s.base}?post=${id}`)
    const box = page.locator('#cm-text')
    await box.click()
    await box.press('ControlOrMeta+Home')
    await box.press('ArrowDown')
    await box.press('ArrowDown')
    await page.getByRole('button', { name: 'Show oven.png between the words' }).click()
    expect(await box.inputValue()).toBe('Our oven\n\nIs hot\n\n[photo 2]\n\nAnd big')
    const shown = page.locator('.pv-html')
    await see(shown, 'And big')
    expect(await shown.locator('img').getAttribute('alt')).toBe('Oven')
    expect(await page.locator('.pv-article img').count()).toBe(3)
    await shot(page, 'photo-in-article')
    await page.getByRole('button', { name: 'Move oven.png earlier' }).click()
    expect(await box.inputValue()).toBe('Our oven\n\nIs hot\n\n[photo 1]\n\nAnd big')
    await page.getByRole('button', { name: 'Remove door.png' }).click()
    expect(await box.inputValue()).toContain('[photo 1]')
    // Undo brings a photo back to where it stood.
    await page.getByRole('button', { name: 'Remove oven.png' }).click()
    expect(await box.inputValue()).toBe('Our oven\n\nIs hot\n\nAnd big')
    await page.getByRole('button', { name: 'Undo' }).first().click()
    expect(await box.inputValue()).toBe('Our oven\n\nIs hot\n\n[photo 1]\n\nAnd big')
    await page.getByRole('button', { name: 'Show oven.png between the words' }).click()
    expect(await box.inputValue()).toBe('Our oven\n\nIs hot\n\nAnd big')
    await page.close()
  })

  test('goes on showing its photo as others are added, or the posts of a thread move', async () => {
    const [door, oven, shelf] = photos
    const { id } = await c.ok('posts.save', {
      channels: ['ghost', 'x'],
      text: 'Our oven\n\n[photo 2]',
      thread: ['More', 'And more'],
      media: [door, { ...oven, part: 1 }, { ...shelf, part: 2 }],
      repeat: 'week',
      repeatTexts: ['Oven, again\n\n[photo 2]'],
      action: 'draft',
    })
    const page = track(await browser.newPage({ viewport: { width: 1280, height: 1100 } }))
    await login(page, 'write', 'Desk')
    await page.goto(`${s.base}?post=${id}`)
    const box = page.locator('#cm-text')
    await page
      .locator('input[type=file]')
      .first()
      .setInputFiles({
        name: 'extra.png',
        mimeType: 'image/png',
        buffer: Buffer.from(photo(20, 20)),
      })
    await until(async () => (await box.inputValue()) === 'Our oven\n\n[photo 3]')
    await page.getByRole('button', { name: 'Move post 3 up' }).click()
    expect(await box.inputValue()).toBe('Our oven\n\n[photo 4]')
    await page.getByRole('button', { name: 'Remove post 2' }).click()
    expect(await box.inputValue()).toBe('Our oven\n\n[photo 3]')
    await page.getByRole('button', { name: 'Undo' }).first().click()
    expect(await box.inputValue()).toBe('Our oven\n\n[photo 4]')
    expect(await page.getByText('Oven, again').inputValue()).toBe('Oven, again\n\n[photo 4]')
    await page.close()
  })
})

describe('a document pasted into an article', () => {
  const paste = (page: Page, html: string, text: string) =>
    page.locator('#cm-text').evaluate(
      (el, [html, text]) => {
        const clipboardData = new DataTransfer()
        clipboardData.setData('text/html', html)
        clipboardData.setData('text/plain', text)
        const event = { clipboardData, bubbles: true, cancelable: true }
        el.dispatchEvent(new ClipboardEvent('paste', event))
      },
      [html, text],
    )
  const open = async (...channels: string[]) => {
    const { id } = await c.ok('posts.save', { channels, text: '', note: 'Empty', action: 'draft' })
    const page = track(await browser.newPage({ viewport: { width: 1280, height: 1100 } }))
    await login(page, 'write', 'Desk')
    await page.goto(`${s.base}?post=${id}`)
    return { page, box: page.locator('#cm-text') }
  }

  test('from Google Docs keeps its headings, lists, tables and photos', async () => {
    const span = (words: string, style = '') =>
      `<span style="font-weight:400;${style}">${words}</span>`
    const item = (words: string) => `<li dir="ltr"><p role="presentation">${span(words)}</p></li>`
    const photo = (at: string) =>
      `<p>${span(`<span style="display:inline-block"><img src="https://files.example/${at}" width="6" /></span>`)}</p>`
    const html = `<meta charset="utf-8"><b style="font-weight:normal;" id="docs-internal-guid-1"><h1>${span('Rye bread')}</h1>
      <p>${span('Flour and ')}<span style="font-weight:700">water</span><span style="font-weight:700"> only</span>${span(', ')}<span style="font-weight:700;font-style:italic">slow</span>${span(' and ')}<a href="https://a.example/x" title="Menu">${span('our menu')}</a>${span(' ')}<a href="#top">${span('here')}</a>${span(', not ')}${span('fast', 'text-decoration:line-through')}</p>
      <h2><span style="font-weight:700">You need</span></h2>
      <ul>${item('Flour')}<ul>${item('Rye')}</ul>${item('Salt')}</ul><ol>${item('Mix')}${item('Bake')}</ol>
      ${photo('dot.png')}
      <table><colgroup><col><col></colgroup><tbody><tr><td><p><span style="font-weight:700">Flour</span></p></td><td><p>${span('Time')}</p></td></tr><tr><td><p>${span('Rye')}</p></td><td><p>${span('2 d')}</p></td></tr></tbody></table>
      ${photo('avatars/b.png')}</b>`
    const { page, box } = await open('ghost')
    await paste(page, html, 'Rye bread\nFlour and water only')
    await until(async () => (await box.inputValue()).includes('[photo 2]'))
    expect(await box.inputValue()).toBe(
      [
        '# Rye bread',
        'Flour and **water only**, **_slow_** and [our menu](https://a.example/x) here, not ~~fast~~',
        '## You need',
        '- Flour\n  - Rye\n- Salt',
        '1. Mix\n2. Bake',
        '[photo 1]',
        '| Flour | Time |\n| --- | --- |\n| Rye | 2 d |',
        '[photo 2]',
      ].join('\n\n'),
    )
    await see(page.locator('.pv-article-title'), 'Rye bread')
    await until(async () => (await page.locator('.pv-html img').count()) === 2)
    await shot(page, 'pasted-document')
    await page.close()
  })

  test('the link of a Google Doc becomes its words and photos with one press', async () => {
    const id = '1ryebreadryebreadryebread'
    const link = `https://docs.google.com/document/d/${id}/edit?tab=t.0#heading=h.1`
    const { page, box } = await open('ghost')
    const button = page.getByRole('button', { name: 'Bring in the words of this Google Doc' })
    await box.fill(`Our recipe: ${link}`)
    expect(await button.count()).toBe(0)
    await box.fill(link)
    await shot(page, 'google-doc-link')
    // Not shared yet: the link stays.
    await button.click()
    await see(page.locator('.toast').first(), 'press Share, pick “Anyone with the link”')
    expect(await box.inputValue()).toBe(link)
    const png = PNG.toString('base64')
    // As Google writes it.
    up.state.sheets[`${id}/export?format=md&tab=t.0`] = [
      '# Rye bread',
      'Flour and **water only**[\\[a\\]](#cmnt1) \\> [our menu](https://a.example/x), [see below](#steps).  \nSlow.',
      '![A loaf][image1]',
      '* Flour  \n  * Rye  \n* Salt ![][image2]',
      '![][image3]',
      '![][image4]',
      `[image1]: <data:image/png;base64,${png}>`,
      `[image2]: <data:image/png;base64,${png}>`,
      `[image3]: <data:image/png;base64,bm90IGEgcGljdHVyZQ==>`,
      `[image4]: <data:image/png;base64,${png}>`,
    ].join('\n\n')
    await button.click()
    await until(async () => (await box.inputValue()).startsWith('# Rye'))
    expect(await box.inputValue()).toBe(
      [
        '# Rye bread',
        'Flour and **water only** > [our menu](https://a.example/x), see below.\nSlow.',
        '[photo 1]',
        '- Flour\n  - Rye\n- Salt',
        '[photo 3]',
      ].join('\n\n'),
    )
    await see(page.locator('.toast').first(), '1 photo could not come along')
    await until(async () => (await page.locator('.pv-html img').count()) === 2)
    expect(await button.count()).toBe(0)
    await shot(page, 'google-doc')
    await page.close()
    // In a post, signs stand as written there. In an article, Markdown would read them.
    for (const [on, text] of [
      ['ghost', 'Rye \\[new\\] 5 \\* 2'],
      ['bluesky', 'Rye [new] 5 * 2'],
    ]) {
      up.state.sheets[`${id}/export?format=md&tab=t.0`] = 'Rye \\[new\\] 5 \\* 2'
      const next = await open(on)
      await next.box.fill(link)
      await next.page.getByRole('button', { name: 'Bring in the words' }).click()
      await until(async () => (await next.box.inputValue()).startsWith('Rye'))
      expect(await next.box.inputValue()).toBe(text)
      await next.page.close()
    }
    expect(await c.err('posts.fromDoc', { link: 'https://docs.google.com/forms/d/x' })).toContain(
      'not the link of a Google Doc',
    )
  })

  test('from Word keeps its lists', async () => {
    const item = (level: number, sign: string, words: string) =>
      `<p class=MsoListParagraph style='text-indent:-.25in;mso-list:l0 level${level} lfo1'><!--[if !supportLists]--><span style='font-family:Symbol'><span style='mso-list:Ignore'>${sign}<span style='font:7.0pt "Times New Roman"'>&nbsp;&nbsp;&nbsp; </span></span></span><!--[endif]-->${words}<o:p></o:p></p>`
    // What a colleague wrote beside it is no part of it.
    const list = `<div style='mso-element:comment-list'><hr><div style='mso-element:comment'><p class=MsoCommentText>Are you sure?</p></div></div>`
    const html = `<html><body lang=EN-US><!--StartFragment--><p class=MsoTitle>Rye bread<o:p></o:p></p><p class=MsoNormal>You <b>need</b>\ntime:<o:p></o:p></p>
      ${item(1, '·', 'Flour')}${item(2, 'o', 'Rye')}${item(1, '·', 'Salt')}<p class=MsoNormal>Then<span class=MsoCommentReference><![if !supportAnnotations]><a class=msocomanchor id="_anchor_1" href="#_msocom_1">[AB1]</a><![endif]></span><o:p></o:p></p>${item(1, '1.', 'Mix')}${item(1, '2.', 'Bake')}${list}<!--EndFragment--></body></html>`
    const { page, box } = await open('wordpress-com')
    await paste(page, html, 'Rye bread')
    await until(async () => (await box.inputValue()) !== '')
    expect(await box.inputValue()).toBe(
      'Rye bread\n\nYou **need** time:\n\n- Flour\n  - Rye\n- Salt\n\nThen\n\n1. Mix\n2. Bake',
    )
    // After words that are there, it starts on a line of its own.
    await box.fill('Ours:')
    await paste(page, '<ul><li>Rye</li></ul>', 'Rye')
    await until(async () => (await box.inputValue()) === 'Ours:\n\n- Rye')
    await page.close()
  })
})
