// A post with a few answers to vote on.
import { describe, expect, test } from 'bun:test'

import { browser, errors, gone, login, openBrowser, s, see, shot, track, up } from './browser'
import {
  type Client,
  connectAll,
  connectDiscord,
  connectInstagramFb,
  connectLinkedIn,
  connectMastodon,
  connectTelegram,
  connectThreads,
  connectZernio,
  mcpClient,
  photo,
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
  await connectMastodon(c)
  await connectThreads(c)
  await connectLinkedIn(c)
  await connectTelegram(c)
  await connectDiscord(c)
  await c.ok('settings.finishSetup')
  return c
}
const POLLS = ['x', 'mastodon', 'threads', 'linkedin', 'telegram', 'discord']
const sent = (path: RegExp) => up.find((x) => x.method === 'POST' && path.test(x.path))
const onDiscord = () =>
  sent(/^\/api\/webhooks/).map((x) => JSON.parse(String(x.body.payload_json ?? '{}')))

describe('a post with a poll', () => {
  test('goes out as a poll on every channel that has them', async () => {
    const c = await ready()
    up.clear()
    const text = 'We plan the next release.\n\nWhat should come first?\n\n#roadmap'
    const p = await c.ok('posts.save', {
      channels: POLLS,
      text,
      poll: { options: ['Dark mode', ' ', 'Faster search '], days: 3 },
      action: 'now',
    })
    const out = await waitForPost(c, p.id, 'published')
    expect(out.targets.map((t: any) => t.error)).toEqual(POLLS.map(() => null))
    expect(out.poll).toEqual({ options: ['Dark mode', 'Faster search'], days: 3 })
    // The question stays in the text where there is no other place for it.
    expect(sent(/^\/2\/tweets$/)[0].body).toEqual({
      text,
      poll: { options: ['Dark mode', 'Faster search'], duration_minutes: 4320 },
    })
    expect(sent(/^\/api\/v1\/statuses$/)[0].body).toEqual({
      status: text,
      poll: { options: ['Dark mode', 'Faster search'], expires_in: 259200 },
    })
    const [thread] = sent(/^\/v1\.0\/77\/threads$/)
    expect(thread.body).toMatchObject({ media_type: 'TEXT', text })
    expect(JSON.parse(thread.body.poll_attachment)).toEqual({
      option_a: 'Dark mode',
      option_b: 'Faster search',
    })
    // Elsewhere it is asked on its own, and is not said twice.
    const rest = 'We plan the next release.\n\n#roadmap'
    const [li] = sent(/^\/rest\/posts$/)
    expect(li.body.commentary).toStartWith('We plan the next release.')
    expect(li.body.commentary).not.toContain('What should come first')
    expect(li.body.content).toEqual({
      poll: {
        question: 'What should come first?',
        options: [{ text: 'Dark mode' }, { text: 'Faster search' }],
        settings: { duration: 'THREE_DAYS' },
      },
    })
    expect(sent(/\/sendPoll$/)[0].body).toMatchObject({
      question: 'What should come first?',
      description: rest,
      options: [{ text: 'Dark mode' }, { text: 'Faster search' }],
      open_period: 259200,
    })
    expect(onDiscord()[0]).toMatchObject({
      content: 'We plan the next release.\n\n\\#roadmap',
      poll: {
        question: { text: 'What should come first?' },
        answers: [{ poll_media: { text: 'Dark mode' } }, { poll_media: { text: 'Faster search' } }],
        duration: 72,
      },
    })
    // No platform lets an app change one, and deleting takes it down everywhere.
    expect(await c.err('posts.reword', { id: p.id, channels: ['mastodon'], text: 'Changed' })).toBe(
      '409 A post with a poll cannot be changed once it is out.',
    )
    await c.ok('posts.remove', { id: p.id })
  })

  test('only a question, and a thread after it', async () => {
    const c = await ready()
    up.clear()
    const p = await c.ok('posts.save', {
      channels: POLLS,
      text: 'Tea or coffee?',
      thread: ['I drink both.'],
      poll: { options: ['Tea', 'Coffee'], days: 1 },
      action: 'now',
    })
    await waitForPost(c, p.id, 'published')
    const tweets = sent(/^\/2\/tweets$/).map((x) => x.body)
    expect(tweets.map((x) => [x.text, x.poll?.options])).toEqual([
      ['Tea or coffee?', ['Tea', 'Coffee']],
      ['I drink both.', undefined],
    ])
    expect(onDiscord().map((x) => [x.content, x.poll?.question.text])).toEqual([
      ['', 'Tea or coffee?'],
      ['I drink both.', undefined],
    ])
    expect(sent(/\/sendPoll$/)[0].body).toMatchObject({
      question: 'Tea or coffee?',
      description: 'I drink both.',
    })
    expect(sent(/\/sendMessage$/)).toEqual([])
  })

  test('goes out through Zernio on X and LinkedIn', async () => {
    const c = await ready()
    const ids = ['zernio-x', 'zernio-linkedin']
    for (const id of ids) await connectZernio(c, id)
    const post = {
      channels: ids,
      text: 'We plan the next release.\nWhat should come first?',
      poll: { options: ['Dark mode', 'Faster search'], days: 3 },
      action: 'now',
    }
    const p = await c.ok('posts.save', post)
    await waitForPost(c, p.id, 'published')
    const [x, linkedin] = ['twitter', 'linkedin'].map((net) =>
      up.state.zPosts.findLast((x) => x.platforms[0].platform === net)!,
    )
    expect([x.content, x.platforms[0].platformOptions]).toEqual([
      post.text,
      { poll: { options: post.poll.options, durationMinutes: 4320 } },
    ])
    expect([linkedin.content, linkedin.platforms[0].platformOptions]).toEqual([
      'We plan the next release.',
      {
        poll: {
          question: 'What should come first?',
          options: post.poll.options,
          duration: 'THREE_DAYS',
        },
      },
    ])
    const problems = async (more: object) =>
      (await c.ok('posts.check', { ...post, channels: ['zernio-x'], ...more })).problems
    const alone =
      'X via Zernio takes no thread or first comment after a poll. Leave them out, or turn off the poll.'
    expect(await problems({ thread: ['And why?'] })).toEqual([alone])
    expect(await problems({ firstComment: 'And why?' })).toEqual([alone])
    // X Premium has long posts, but not with a poll.
    const account = up.state.zAccounts[0] as { paid?: boolean }
    account.paid = true
    await c.ok('channels.test', { id: 'zernio-x' })
    expect(await problems({ text: `${'a'.repeat(280)}?`, poll: null })).toEqual([])
    expect(await problems({ text: `${'a'.repeat(280)}?` })).toEqual([
      'The text of the poll is 1 character too long for X via Zernio.',
    ])
    delete account.paid
    for (const id of ids) await c.ok('channels.remove', { id })
  })

  test('goes out through Zernio under a photo on Instagram, and its votes show', async () => {
    const c = await ready()
    up.state.zAccounts.push({ ...up.state.zAccounts[0], id: 'zig', platform: 'instagram' })
    const channel = 'zernio-instagram'
    await connectZernio(c, channel)
    const file = await uploadPng(c, 'pie.png')
    const send = async (text: string) => {
      const { id } = await c.ok('posts.save', {
        channels: [channel],
        text,
        media: [{ id: file.id }],
        poll: { options: ['Apple', 'Cherry'], days: 3 },
        action: 'now',
      })
      await waitForPost(c, id, 'published')
      return id
    }
    const id = await send('Which pie is next?')
    expect(up.state.zPosts.at(-1)).toMatchObject({
      content: 'Which pie is next?',
      platforms: [{ platformOptions: { poll: { options: ['Apple', 'Cherry'] } } }],
    })
    expect(up.state.zPosts.at(-1).platforms[0].platformOptions.poll.durationMinutes).toBeUndefined()
    expect(await c.ok('posts.votes', { id, channel })).toEqual({ total: 421, shares: [0.62, 0.38] })
    // An account connected there without Facebook has no polls, and it says what to do.
    const other = await send('And after that?')
    up.state.zInstagramLogin = true
    expect(await c.err('posts.votes', { id: other, channel })).toContain(
      'need the Instagram account connected in Zernio through Facebook',
    )
    up.state.zInstagramLogin = false
    await c.ok('channels.remove', { id: channel })
  })

  test('goes under a photo on Instagram, and its votes show', async () => {
    const c = await ready()
    await connectInstagramFb(c)
    await c.ok('settings.savePublicUrl', { url: 'https://post.example.com' })
    const file = await uploadPng(c, 'cake.png')
    const post = {
      channels: ['instagram-fb'],
      text: 'Which cake is next?',
      media: [{ id: file.id }],
      poll: { options: ['Lemon', 'Plum'], days: 3 },
      action: 'now',
    }
    const { id } = await c.ok('posts.save', post)
    await waitForPost(c, id, 'published')
    expect(up.state.igFbContainers.at(-1)).toMatchObject({
      caption: 'Which cake is next?',
      poll_attachment: '{"option_a":"Lemon","option_b":"Plum"}',
    })
    expect(await c.ok('posts.votes', { id, channel: 'instagram-fb' })).toEqual({
      total: 4,
      shares: [0.75, 0.25, 0, 0],
    })
    // Instagram can put the post out without its poll: that is said.
    up.state.igNoPoll = true
    const bare = await c.ok('posts.save', { ...post, text: 'And the next one?' })
    const done = await waitForPost(c, bare.id, 'published')
    up.state.igNoPoll = false
    expect(done.targets[0].error).toBe(
      'Instagram: The poll was left off, and cannot be added later. To have it, delete the post and post it again.',
    )
    const problems = async (more: object) =>
      (await c.ok('posts.check', { ...post, ...more })).problems
    expect(await problems({ media: [] })).toEqual(['Instagram needs a photo or video.'])
    expect(await problems({ text: '' })).toEqual([
      'The poll on Instagram needs a question. Write it as the text of the post.',
    ])
    expect(await problems({ channels: ['x', 'threads', 'instagram-fb'] })).toEqual([
      'A poll on X and Threads takes no photos or video. Take them off, or turn off the poll.',
    ])

    const page = track(await browser.newPage({ viewport: { width: 1280, height: 900 } }))
    await login(page, 'write', 'Tablet')
    await page.getByRole('button', { name: 'New post', exact: true }).click()
    const dialog = page.getByRole('dialog')
    await dialog.getByLabel('Post text').fill('Which cake is next?')
    await dialog
      .locator('input[type=file]')
      .first()
      .setInputFiles({ name: 'plum.png', mimeType: 'image/png', buffer: photo(800, 800) })
    await see(dialog.getByLabel('Alt text'))
    await dialog.getByRole('button', { name: 'Poll', exact: true }).click()
    // With a photo, only Instagram has polls.
    expect(await dialog.getByRole('button', { name: /^Preview on/ }).count()).toBe(1)
    await dialog.getByLabel('Answer 1').fill('Lemon')
    await dialog.getByLabel('Answer 2').fill('Plum')
    await see(dialog.locator('.pvi .pv-poll'), 'Plum')
    await see(dialog, 'On Instagram the platform decides when it ends.')
    expect(await dialog.getByRole('button', { name: '3 days' }).count()).toBe(0)
    await shot(page, '06m-poll-instagram')
    await page.close()
    expect(errors).toEqual([])
  })

  test('on Instagram people can be asked to answer in the comments instead', async () => {
    const c = await ready()
    const file = await uploadPng(c, 'bun.png')
    const post = {
      channels: ['instagram-fb'],
      text: 'What should we bake next?',
      media: [{ id: file.id }],
      commentPrompt: true,
      action: 'now',
    }
    const { id } = await c.ok('posts.save', post)
    await waitForPost(c, id, 'published')
    expect(up.state.igFbContainers.at(-1)).toMatchObject({
      caption: 'What should we bake next?',
      is_comment_prompt_used: 'true',
    })
    // Instagram can put the post out without it: that is said.
    up.state.igNoPoll = true
    const bare = await c.ok('posts.save', { ...post, text: 'And after that?' })
    const done = await waitForPost(c, bare.id, 'published')
    up.state.igNoPoll = false
    expect(done.targets[0].error).toBe(
      'Instagram: The comment prompt was left off, and cannot be added later. To have it, delete the post and post it again.',
    )
    const problems = async (more: object) =>
      (await c.ok('posts.check', { ...post, ...more })).problems
    expect(await problems({ text: '' })).toEqual([
      'The comment prompt on Instagram needs a text that people can answer.',
    ])
    expect(await problems({ poll: { options: ['Lemon', 'Plum'], days: 3 } })).toEqual([
      'A post with a poll takes no comment prompt. Turn it off.',
    ])
    expect(await problems({ text: '', story: true })).toEqual([
      'A story takes no comment prompt. Turn it off.',
    ])
    expect(await problems({ replyFrom: 'nobody' })).toEqual([
      'A comment prompt on Instagram needs comments. Let people reply, or turn it off.',
    ])

    const page = track(await browser.newPage({ viewport: { width: 1280, height: 900 } }))
    await login(page, 'write', 'Tablet')
    await page.getByRole('button', { name: 'New post', exact: true }).click()
    const dialog = page.getByRole('dialog')
    await dialog.getByLabel('Post text').fill('What should we bake next?')
    await dialog.getByRole('button', { name: 'More options' }).click()
    const prompt = dialog.getByRole('button', { name: 'Comment prompt', exact: true })
    await prompt.click()
    await see(dialog, 'Instagram asks people to answer your text in the comments.')
    await shot(page, '06m-comment-prompt')
    await dialog.getByRole('button', { name: 'Save draft' }).click()
    await gone(dialog)
    const [draft] = await c.ok<any[]>('posts.list', { status: ['draft'], q: 'bake next' })
    expect(draft.commentPrompt).toBe(true)
    // Who looks it over sees that too, and what they said was of the post as it was.
    const { link } = await c.ok('posts.share', { id: draft.id, on: true })
    const view = track(await browser.newPage())
    await view.goto(s.base + new URL(link).pathname.slice(1))
    await see(view.getByText('Instagram asks people to answer in the comments.'))
    await view.close()
    const plain = await c.ok('posts.save', { ...draft, commentPrompt: false, action: 'draft' })
    expect(plain.version).not.toBe(draft.version)
    await c.ok('posts.save', { ...draft, version: plain.version, action: 'draft' })
    // Instagram takes one or the other, so a poll replaces it.
    await page.goto(`${s.base}?post=${draft.id}`)
    const says = dialog.getByText('Instagram asks people to answer your text in the comments.')
    await see(says)
    await dialog.getByRole('button', { name: 'Poll', exact: true }).click()
    await gone(says)
    await page.close()
    expect(errors).toEqual([])
    await c.ok('channels.remove', { id: 'instagram-fb' })
  })

  test('says what is wrong before it is scheduled', async () => {
    const c = await ready()
    const wrong = async (more: object) =>
      (
        await c.ok('posts.check', {
          channels: ['x'],
          text: 'Which one?',
          poll: { options: ['One', 'Two'], days: 1 },
          action: 'schedule',
          ...more,
        })
      ).problems
    const poll = (...options: string[]) => ({ poll: { options, days: 1 } })
    expect(await wrong({})).toEqual([])
    expect(await wrong({ channels: ['x', 'bluesky', 'facebook'] })).toEqual([
      'Bluesky and Facebook have no polls. Take them off, or turn off the poll.',
    ])
    expect(await wrong(poll('One', ''))).toEqual(['A poll needs at least two answers.'])
    expect(await wrong(poll('One', 'Two', 'One'))).toEqual([
      'Two answers of the poll are the same.',
    ])
    expect(await wrong({ channels: ['x', 'telegram'], ...poll('1', '2', '3', '4', '5') })).toEqual([
      'X takes at most 4 answers in a poll.',
    ])
    const long = 'Twenty-eight characters long'
    expect(await wrong({ channels: ['x', 'linkedin'], ...poll(long, 'Two') })).toEqual([
      `The poll answer “${long}” is 3 characters too long for X.`,
    ])
    // Said once, also for two answers.
    expect(await wrong(poll(long, long))).toEqual([
      'Two answers of the poll are the same.',
      `The poll answer “${long}” is 3 characters too long for X.`,
    ])
    expect(await wrong({ channels: ['linkedin'], text: `Hello\n${'a'.repeat(141)}` })).toEqual([
      'The poll’s question (the last line of the post) is 1 character too long for LinkedIn.',
    ])
    expect(await wrong({ channels: ['telegram'], text: `${'a'.repeat(1025)}\nYes?` })).toEqual([
      'The text beside the poll’s question is 1 character too long for Telegram.',
    ])
    const file = await uploadPng(c)
    expect(await wrong({ media: [{ id: file.id }] })).toEqual([
      'A poll on X takes no photos or video. Take them off, or turn off the poll.',
    ])
  })

  test('an AI agent drafts one, keeps it while it changes the words, and takes it off', async () => {
    const c = await ready()
    const { token } = await c.ok('tokens.create', { name: 'Claude', scope: 'draft' })
    const agent = mcpClient(s.base, token)
    const tool = async (name: string, args: object) =>
      JSON.parse((await agent('tools/call', { name, arguments: args })).body.result.content[0].text)
    const list: any[] = await tool('list_channels', {})
    expect(list.find((x) => x.id === 'x').poll).toEqual({
      answers: 4,
      characters: 25,
      with_files: false,
    })
    expect(list.find((x) => x.id === 'bluesky').poll).toBeUndefined()
    const poll = { options: ['Yes', 'No'], days: 7 }
    const draft = await tool('create_draft', { channels: ['x'], text: 'Ready?', poll })
    expect(draft.poll).toEqual(poll)
    const later = await tool('update_post', { id: draft.id, text: 'Are you ready?' })
    expect(later).toMatchObject({ text: 'Are you ready?', poll })
    expect((await tool('update_post', { id: draft.id, poll: null })).poll).toBeUndefined()
  })

  test('once it is out, its votes show on each channel that tells them', async () => {
    const c = await ready()
    const p = await c.ok('posts.save', {
      channels: POLLS,
      text: 'Cats or dogs?',
      poll: { options: ['Cats', 'Dogs'], days: 3 },
      action: 'now',
    })
    await waitForPost(c, p.id, 'published')
    const { token } = await c.ok('tokens.create', { name: 'Reader', scope: 'read' })
    const agent = mcpClient(s.base, token)
    const ask = async () =>
      JSON.parse(
        (await agent('tools/call', { name: 'get_poll_votes', arguments: { id: p.id } })).body.result
          .content[0].text,
      ).channels
    const stands = {
      total: 4,
      answers: [
        { text: 'Cats', percent: 75 },
        { text: 'Dogs', percent: 25 },
      ],
    }
    const channels: any[] = await ask()
    expect(Object.fromEntries(channels.map(({ channel, ...x }) => [channel, x]))).toEqual({
      x: stands,
      mastodon: stands,
      threads: stands,
      discord: stands,
      linkedin: { error: 'LinkedIn does not tell an app the votes. See them there.' },
      telegram: { error: 'Telegram does not tell an app the votes. See them there.' },
    })
    // X bills each read: asked again soon, it is not read again.
    up.clear()
    await ask()
    // (X may be asked for mentions meanwhile.)
    expect(up.find((x) => x.host === 'api.x.com' && x.path.startsWith('/2/tweets'))).toEqual([])

    const page = track(await browser.newPage({ viewport: { width: 1280, height: 900 } }))
    await login(page, 'read', 'Phone')
    await page.goto(`${s.base}?post=${p.id}`)
    const dialog = page.getByRole('dialog')
    const card = dialog.locator('.pv-poll')
    await dialog.getByRole('button', { name: 'Preview on X' }).click()
    await see(card, '4 votes · 3 days left')
    expect(await card.locator('.pv-answer').allInnerTexts()).toEqual(['Cats\n75%', 'Dogs\n25%'])
    await shot(page, '06k-poll-votes')
    await dialog.getByRole('button', { name: 'Preview on Telegram' }).click()
    await see(card, 'The votes show only on the platform.')
    await page.close()
    expect(errors).toEqual([])
  })

  test('votes that could not be read are read again when asked, unless the platform said to wait', async () => {
    const c = await ready()
    const p = await c.ok('posts.save', {
      channels: ['mastodon'],
      text: 'Bread or cake?',
      poll: { options: ['Bread', 'Cake'], days: 1 },
      action: 'now',
    })
    await waitForPost(c, p.id, 'published')
    const ask = { id: p.id, channel: 'mastodon' }
    const refuse = (status: number, error: string) =>
      (up.fail['social.example/api/v1/statuses/'] = { status, body: { error } })
    refuse(503, 'Down for a moment')
    expect(await c.err('posts.votes', ask)).toContain('Down for a moment')
    expect((await c.ok('posts.votes', ask)).total).toBe(4)

    const other = await c.ok('posts.save', { ...p, id: undefined, key: undefined, action: 'now' })
    await waitForPost(c, other.id, 'published')
    refuse(429, 'Too many requests')
    expect(await c.err('posts.votes', { ...ask, id: other.id })).toContain('Too many requests')
    expect(await c.err('posts.votes', { ...ask, id: other.id })).toContain(
      'Mastodon asked to wait. The votes come once it allows.',
    )
  })

  test('the poll stays as it is once the post is out somewhere: its votes are for those answers', async () => {
    const c = await ready()
    up.fail['social.example/api/v1/statuses'] = {
      method: 'POST',
      status: 422,
      body: { error: 'Not now' },
    }
    const post = { channels: ['x', 'mastodon'], text: 'Cats or dogs, again?' }
    const poll = { options: ['Cats', 'Dogs'], days: 3 }
    const { id } = await c.ok('posts.save', { ...post, poll, action: 'now' })
    await waitForPost(c, id, 'failed')
    for (const other of [{ options: ['Dogs', 'Cats'], days: 3 }, null])
      expect(await c.err('posts.save', { ...post, id, poll: other, action: 'now' })).toBe(
        '409 This post is out on some channels already, so its poll stays as it is.',
      )
    // The words may still change where it is not out.
    await c.ok('posts.save', { ...post, id, poll, text: 'Cats or dogs, at last?', action: 'now' })
    await waitForPost(c, id, 'published')
  })

  test('the composer adds one, shows it as each channel will, and keeps it', async () => {
    const page = track(await browser.newPage({ viewport: { width: 1280, height: 900 } }))
    await ready()
    await login(page, 'write', 'Notebook')
    await page.getByRole('button', { name: 'New post', exact: true }).click()
    const dialog = page.getByRole('dialog')
    const preview = dialog.locator('.pv')
    const on = dialog.getByRole('switch', { name: 'Poll' })
    await dialog.getByLabel('Post text').fill('We plan the next release.\nWhat should come first?')
    await dialog.getByRole('button', { name: 'Poll' }).click()
    // Only channels with polls stay picked.
    expect(await dialog.getByRole('button', { name: /^Preview on/ }).count()).toBe(6)
    await see(dialog, 'A poll needs at least two answers.')
    await dialog.getByLabel('Answer 1').fill('Dark mode')
    await dialog.getByLabel('Answer 2').fill('Faster search')
    await dialog.getByRole('button', { name: '3 days' }).click()
    await dialog.getByText('A poll needs at least two answers.').waitFor({ state: 'detached' })
    await dialog.getByRole('button', { name: 'Preview on LinkedIn' }).click()
    await see(preview, '0 votes · 3 days left')
    await see(preview.locator('.pv-poll'), 'What should come first?')
    expect(await preview.getByText('What should come first?').count()).toBe(1)
    await on.scrollIntoViewIfNeeded()
    await shot(page, '06j-poll')
    await dialog.getByRole('button', { name: 'Preview on X' }).click()
    expect(await preview.locator('.pv-poll b').count()).toBe(0)
    for (const name of ['Telegram', 'Discord', 'Mastodon', 'Threads']) {
      await dialog.getByRole('button', { name: `Preview on ${name}` }).click()
      await see(preview, 'Dark mode')
      await shot(page, `06j-poll-${name}`)
    }

    // Closed by accident, it is all there again.
    await page.keyboard.press('Escape')
    await dialog.waitFor({ state: 'detached' })
    await page.getByRole('button', { name: 'New post', exact: true }).click()
    expect(await dialog.getByLabel('Answer 2').inputValue()).toBe('Faster search')
    await dialog.getByRole('button', { name: 'Save draft' }).click()
    await gone(dialog)
    await see(page.locator('.toast'), 'Draft saved')
    await page.goto(s.base + 'queue?filter=draft')
    await page.locator('.qrow', { hasText: 'We plan the next release.' }).click()
    await see(on)
    expect(await on.getAttribute('aria-checked')).toBe('true')
    expect(await dialog.getByLabel('Answer 1').inputValue()).toBe('Dark mode')
    await page.close()
    expect(errors).toEqual([])
  })
})
