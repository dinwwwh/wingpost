// Comments under the posts of a Telegram channel, from its discussion group, and answers in a group.
import { beforeEach, describe, expect, test } from 'bun:test'

import { browser, errors, login, openBrowser, s, see, shot, track, up } from './browser'
import { type Client, connectTelegram, signIn, uploadPng, waitForPost } from './harness'

openBrowser()

let c: Client
const TALK = { id: -1002000, title: 'My channel chat', type: 'supergroup' }
const HERE = { id: -1001234, title: 'My channel', username: 'mychannel', type: 'channel' }
const ann = { id: 7, first_name: 'Ann', last_name: 'Lee', username: 'annlee' }
const ben = { id: 8, first_name: 'Ben' }
const bot = { id: 42, is_bot: true, first_name: 'Wingpost' }

let n = 500
/** A message in the discussion group, as the bot is told of it. */
function said(from: any, text: string, more: any = {}) {
  const message = { message_id: ++n, date: Date.now() / 1000, chat: TALK, from, text, ...more }
  up.state.tgUpdates.push({ update_id: n, message })
  return message
}
/** The copy of a post of the channel that Telegram puts in the discussion group. */
const copyOf = (id: number) =>
  said({ id: 777000, first_name: 'Telegram' }, 'The post', {
    sender_chat: HERE,
    is_automatic_forward: true,
    forward_origin: { type: 'channel', chat: HERE, message_id: id },
  })
const under = (copy: any, to = copy) => ({
  message_thread_id: copy.message_id,
  reply_to_message: to,
})

async function out(more = {}) {
  const p = await c.ok('posts.save', {
    channels: ['telegram'],
    text: 'Fresh bread at nine',
    action: 'now',
    ...more,
  })
  const [first] = (await waitForPost(c, p.id, 'published')).targets[0].remoteId.split(',')
  return { id: p.id, there: Number(first) }
}
async function inbox() {
  const r = await c.ok('inbox.sync')
  expect(r.failed).toEqual([])
  return (await c.ok('inbox.threads', {})).threads
}
const open = (author: string) =>
  inbox().then((all) =>
    c.ok('inbox.thread', { key: all.find((t: any) => t.author === author).key }),
  )

beforeEach(async () => {
  up.state.tgTalk = 'administrator'
  up.state.tgUpdates = []
  if (c) return
  c = await signIn(s, 'full', 'Laptop')
  await connectTelegram(c)
  await c.ok('settings.finishSetup')
})

describe('comments on a Telegram channel', () => {
  test('without a discussion group, or when the bot is not in it, nothing is asked and nothing fails', async () => {
    for (const talk of ['', 'left']) {
      up.state.tgTalk = talk
      up.clear()
      expect(await inbox()).toEqual([])
      expect(up.find((x) => x.path.endsWith('/getUpdates'))).toHaveLength(0)
    }
  })

  test('a comment arrives with its post, and your answer goes under it', async () => {
    const post = await out()
    const copy = copyOf(post.there)
    said(ben, 'Anyone up for a walk?')
    said(bot, 'Mine')
    said({ id: 1087968824, first_name: 'Group' }, 'From an admin', {
      sender_chat: TALK,
      ...under(copy),
    })
    const asked = said(ann, 'Do you have rye?', under(copy))
    const [t, ...more] = await inbox()
    expect(more).toEqual([])
    expect(t).toMatchObject({
      author: 'Ann Lee',
      handle: '@annlee',
      snippet: 'Do you have rye?',
      postId: post.id,
      postText: 'Fresh bread at nine',
    })

    up.clear()
    const sent = await c.ok('inbox.reply', { key: t.key, text: 'Yes, from ten' })
    expect(sent.messages.at(-1)).toMatchObject({ mine: true, text: 'Yes, from ten' })
    const [{ body }] = up.find((x) => x.path.endsWith('/sendMessage'))
    expect(body).toEqual({
      chat_id: '-1002000',
      text: 'Yes, from ten',
      reply_parameters: { message_id: asked.message_id },
    })

    // What she says to that goes on with the conversation; Ben starts one of his own.
    const answer = { message_id: up.state.tgLast, chat: TALK, from: bot }
    said(ann, 'Lovely', under(copy, answer))
    said(ben, 'Me too', under(copy, asked))
    const all = await inbox()
    expect(all).toHaveLength(2)
    expect((await open('Ann Lee')).messages.map((m: any) => m.text)).toEqual([
      'Do you have rye?',
      'Yes, from ten',
      'Lovely',
    ])
    expect(await open('Ben')).toMatchObject({ postId: post.id, handle: null })

    // Nor does someone else without a @name who answers what you told Ben, then adds to it.
    const his = (await inbox()).find((x: any) => x.author === 'Ben')
    await c.ok('inbox.reply', { key: his.key, text: 'We keep one for you' })
    const told = { message_id: up.state.tgLast, chat: TALK, from: bot }
    const dora = { id: 10, first_name: 'Dora' }
    const hers = said(dora, 'And for me?', under(copy, told))
    said(dora, 'Two, please', under(copy, hers))
    expect((await inbox())[0]).toMatchObject({ author: 'Dora', count: 2 })
  })

  test('a comment on photos, one changed later, and one that comes days after its post', async () => {
    const photos = await Promise.all(['a.png', 'b.png'].map((name) => uploadPng(c, name)))
    const post = await out({ text: 'Two loaves', media: photos.map((m) => ({ id: m.id })) })
    const copy = copyOf(post.there)
    const cat = said(ann, '', { photo: [{ file_id: 'cat.jpg' }], ...under(copy) })
    expect((await inbox())[0]).toMatchObject({ postId: post.id, snippet: '(Photo)' })
    const { message_id } = said(ben, 'Nise', under(copy))
    await inbox()
    up.state.tgUpdates.push({
      edited_message: {
        message_id,
        date: cat.date,
        chat: TALK,
        from: ben,
        text: 'Nice',
        ...under(copy),
      },
    })
    expect((await inbox())[0]).toMatchObject({ author: 'Ben', snippet: 'Nice' })

    // Telegram has forgotten the first ones, and the comment answers one of them.
    up.state.tgUpdates = []
    const late = { id: 9, first_name: 'Cleo' }
    said(late, 'Still there?', { message_thread_id: copy.message_id, reply_to_message: { ...cat } })
    expect((await inbox())[0]).toMatchObject({ author: 'Cleo', postId: post.id })
  })

  test('a comment can be liked, and your answer deleted, from the Inbox', async () => {
    const ctx = await browser.newContext()
    const page = track(await ctx.newPage())
    const post = await out({ text: 'Closed on Monday' })
    const asked = said(ann, 'All day?', under(copyOf(post.there)))
    const { key } = (await inbox()).find((x: any) => x.postId === post.id)
    await login(page, 'write', 'Phone')
    await page.goto(`${s.base}/inbox`)
    await page.getByText('All day?').first().click()
    await see(page.getByText('Closed on Monday').first())
    up.clear()
    await page.getByRole('button', { name: 'Like', exact: true }).last().click()
    await see(page.getByRole('button', { name: /^(Liked|Unlike|Take back)/ }).last())
    expect(up.find((x) => x.path.endsWith('/setMessageReaction'))[0].body).toEqual({
      chat_id: '-1002000',
      message_id: asked.message_id,
      reaction: [{ type: 'emoji', emoji: '❤' }],
    })
    await page.getByRole('textbox', { name: /reply/i }).fill('All day, sorry')
    await page.getByRole('button', { name: 'Send', exact: true }).click()
    await see(page.locator('.msg-me').getByText('All day, sorry'))
    await shot(page, 'telegram-comment')
    const t = await c.ok('inbox.thread', { key })
    await c.ok('inbox.removeReply', { id: t.messages.at(-1).id })
    expect(up.find((x) => x.path.endsWith('/deleteMessage'))[0].body).toEqual({
      chat_id: '-1002000',
      message_id: up.state.tgLast,
    })
    expect(errors).toEqual([])
    await ctx.close()
  })

  test('when the bot may not write in the discussion group, it says so and posts still go out', async () => {
    const post = await out()
    said(ann, 'Open on Sunday?', under(copyOf(post.there)))
    const { key } = (await inbox())[0]
    up.state.tgTalk = 'member'
    expect(await c.err('inbox.reply', { key, text: 'Hello?' })).toContain('discussion group')
    up.state.tgTalk = 'administrator'
    await out({ text: 'Still posting' })
  })

  test('when another app reads the bot’s messages, the Inbox says why no comments come', async () => {
    up.state.tgTaken = true
    expect((await c.ok('inbox.sync')).failed).toEqual(['Telegram'])
    up.state.tgTaken = false
    await inbox()
  })
})

describe('answers in a Telegram group', () => {
  test('an answer to your post arrives, other talk does not, and it is answered in the group', async () => {
    const CLUB = { id: -77, title: 'Book club', type: 'group' }
    await c.ok('channels.saveKeys', { id: 'telegram', keys: { chat: '-77' } })
    await c.ok('channels.test', { id: 'telegram' })
    up.state.tgUpdates = []
    const post = await out({ text: 'Next book: Emma' })
    said(ann, 'I am hungry', { chat: CLUB })
    const to = { message_id: post.there, chat: CLUB, from: bot }
    const asked = said(ann, 'When?', { chat: CLUB, reply_to_message: to })
    const [t, ...more] = await inbox()
    expect(more).toEqual([])
    expect(t).toMatchObject({ snippet: 'When?', postText: 'Next book: Emma' })
    up.clear()
    await c.ok('inbox.reply', { key: t.key, text: 'On Friday' })
    expect(up.find((x) => x.path.endsWith('/sendMessage'))[0].body).toEqual({
      chat_id: '-77',
      text: 'On Friday',
      reply_parameters: { message_id: asked.message_id },
    })
    const mine = { message_id: up.state.tgLast, chat: CLUB, from: bot }
    said(ann, 'Great', { chat: CLUB, reply_to_message: mine })
    expect(await inbox()).toHaveLength(1)
    expect((await open('Ann Lee')).messages.map((m: any) => m.text)).toEqual([
      'When?',
      'On Friday',
      'Great',
    ])

    // An album is a message per photo: people can answer any of them.
    const photos = await Promise.all(['a.png', 'b.png'].map((name) => uploadPng(c, name)))
    const album = await out({ text: 'Two covers', media: photos.map((m) => ({ id: m.id })) })
    const second = { message_id: album.there + 1, chat: CLUB, from: bot }
    said(ben, 'I like this one', { chat: CLUB, reply_to_message: second })
    expect((await inbox())[0]).toMatchObject({ author: 'Ben', postId: album.id })
  })
})
