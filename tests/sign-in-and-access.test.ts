import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { client, mcpClient, sendFile, type Server, serverDb, signIn, startServer } from './harness'

let s: Server
beforeAll(async () => {
  s = await startServer()
})
afterAll(() => s.stop())

describe('signing in with a code from the server', () => {
  test('the server prints a one-time code for the access you choose', async () => {
    const code = await s.code('draft', 'iPhone')
    const a = client(s.base)
    const r = await a.call('auth.redeem', {
      code: code.slice(0, 3).toLowerCase() + '-' + code.slice(3),
    })
    expect(r.status).toBe(200)
    expect(r.data).toEqual({ scope: 'draft', name: 'iPhone' })
    expect(a.cookie).toStartWith('wingpost_session=')
    expect((await a.ok('auth.me')).actor).toMatchObject({
      kind: 'session',
      scope: 'draft',
      name: 'iPhone',
    })
    // Used codes do not work again.
    expect((await client(s.base).call('auth.redeem', { code })).status).toBe(400)
    // Signing in again in this browser replaces its session: the old one is not left signed in.
    await a.ok('auth.redeem', { code: await s.code('full', 'Same browser') })
    const names = (await a.ok<any[]>('access.sessions')).map((x) => x.name)
    expect(names).toContain('Same browser')
    expect(names).not.toContain('iPhone')
  })

  test('a device signed in without a name is named for its browser, also on an iPhone', async () => {
    const name = async (ua: string) => {
      const r = await fetch(new URL('api/rpc/auth/redeem', s.base), {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'user-agent': ua },
        body: JSON.stringify({ json: { code: await s.code('read') } }),
      })
      return (await r.json()).json.name
    }
    const ios =
      'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko)'
    expect(await name(`${ios} Version/18.0 Mobile/15E148 Safari/604.1`)).toBe('Safari on iPhone')
    expect(await name(`${ios} CriOS/131.0.6778.73 Mobile/15E148 Safari/604.1`)).toBe(
      'Chrome on iPhone',
    )
    expect(await name(`${ios} FxiOS/133.0 Mobile/15E148 Safari/605.1.15`)).toBe('Firefox on iPhone')
    expect(
      await name(
        'Mozilla/5.0 (X11; CrOS x86_64 14541.0.0) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
      ),
    ).toBe('Chrome on ChromeOS')
  })

  test('a broken sign-in cookie just means signed out', async () => {
    const r = await client(s.base, { cookie: 'wingpost_session=%E0%A4%A' }).call('state')
    expect(r.status).toBe(401)
    expect((await fetch(s.base, { headers: { cookie: 'wingpost_session=%' } })).status).toBe(200)
  })

  test('Read, Draft, Write and Full each do only what they allow', async () => {
    const reader = await signIn(s, 'read')
    expect((await reader.call('state')).status).toBe(200)
    expect(
      (await reader.call('posts.save', { channels: [], text: 'hi', action: 'draft' })).status,
    ).toBe(403)
    const upload = await sendFile(reader, 'x', 'a.txt')
    expect([upload.status, await upload.json()]).toEqual([
      403,
      { error: 'Uploading needs draft access' },
    ])

    const drafter = await signIn(s, 'draft')
    expect(
      (await drafter.call('posts.save', { channels: [], text: 'hi', action: 'draft' })).status,
    ).toBe(200)
    const now = await drafter.call('posts.save', { channels: [], text: 'hi', action: 'now' })
    expect(now.status).toBe(403)
    expect(now.error.message).toContain('drafts only')
    expect((await drafter.call('tokens.create', { name: 'x', scope: 'full' })).status).toBe(403)
    expect((await drafter.call('channels.saveKeys', { id: 'x', keys: {} })).status).toBe(403)
    expect((await drafter.call('inbox.reply', { key: 'x', text: 'hi' })).status).toBe(403)

    // Write also schedules, publishes and replies, but changes no settings or sessions.
    const writer = await signIn(s, 'write', 'Writer')
    // Allowed, so these fail only on what was sent: no channel, no such conversation.
    const sched = await writer.call('posts.save', { channels: [], text: 'hi', action: 'now' })
    expect(sched.status).toBe(400)
    expect((await writer.call('inbox.reply', { key: 'x', text: 'hi' })).status).toBe(404)
    expect((await writer.call('channels.saveKeys', { id: 'x', keys: {} })).status).toBe(403)
    expect((await writer.call('settings.saveGeneral', {})).status).toBe(403)
    expect((await writer.call('access.revokeOthers')).status).toBe(403)
    expect((await writer.call('mcp.setEnabled', { enabled: false })).status).toBe(403)
    expect((await writer.call('tokens.create', { name: 'x', scope: 'full' })).status).toBe(403)
    const exported = await writer.fetch('api/export')
    expect([exported.status, await exported.json()]).toEqual([
      403,
      { error: 'Export needs full access' },
    ])
    // It holds every key and sign-in.
    const backup = await writer.fetch('api/backup')
    expect([backup.status, await backup.json()]).toEqual([
      403,
      { error: 'Downloading a backup needs full access' },
    ])
    expect(
      (await writer.ok('tokens.create', { name: 'Writer bot', scope: 'write' })).row.scope,
    ).toBe('write')

    // Everything a session may not do is refused, whatever is sent with it.
    const refused = async (who: typeof reader, names: string) => {
      const done = []
      for (const name of names.trim().split(/\s+/))
        if ((await who.call(name, {})).status !== 403) done.push(name)
      expect(done).toEqual([])
    }
    const needDraft = `dayNotes.add dayNotes.remove posts.save posts.saveDrafts posts.fromBuffer posts.fromSheet posts.fromDoc posts.here media.fromLink posts.remove posts.removeDrafts posts.move posts.copyDays
      posts.linkCard posts.fromHtml posts.music posts.people posts.lists texts.save texts.remove media.setAlt media.label inbox.setDone inbox.markAllRead mcp.setTool mcp.limit mcp.allow tokens.create tokens.revoke`
    const needWrite =
      'media.link media.setLink followedFolders.list followedFolders.add followedFolders.remove groups.share groups.setLikedGoOut analytics.share analytics.note analytics.compare analytics.uncompare posts.swap posts.retry posts.share posts.retryAll posts.markPublished posts.posted posts.setBioLink posts.cancelRepost posts.cancelLikedComment posts.answerWord posts.reword posts.scheduleAll posts.addChannel posts.leaveOldTimes posts.replaceWords posts.label posts.bringIn posts.toDrafts media.remove media.removeUnneeded inbox.reply inbox.like inbox.hide inbox.answerInvite inbox.removeReply inbox.sync'
    const needFull = `inbox.setHiding inbox.setWatching settings.saveGeneral settings.setLogo settings.saveLinks settings.savePublicUrl settings.finishSetup settings.checkUpdates
      settings.setQueuePaused channels.add channels.remove channels.setEnabled channels.saveKeys
      channels.test channels.connect channels.setFeature channels.choose channels.addOther channels.disconnect
      channels.setInboxEvery channels.setPostingTimes channels.setTimezone channels.setPlace channels.link channels.setLink groups.save groups.remove groups.link groups.setLink feeds.list feeds.add feeds.change feeds.remove feeds.older feeds.shareOlder followedSheets.list followedSheets.add followedSheets.remove followedSheets.look calendarLink.get calendarLink.make calendarLink.off otherCalendars.list otherCalendars.add otherCalendars.remove push.hook push.saveHook push.changeHook push.removeHook mcp.setEnabled mcp.setNotes
      backup.saveStorage backup.test backup.removePassword backup.removeStorage
      backup.saveSchedule backup.now backup.restore access.newCode access.revoke access.revokeOthers`
    await refused(reader, `${needDraft} ${needWrite} ${needFull}`)
    await refused(drafter, `${needWrite} ${needFull}`)
    await refused(writer, needFull)

    expect((await client(s.base).call('state')).status).toBe(401)
  })

  test('a session can make agent tokens only up to its own access', async () => {
    const admin = await signIn(s, 'full', 'Admin')
    const drafter = await signIn(s, 'draft', 'Drafter')
    const reader = await signIn(s, 'read', 'Reader')

    // Draft makes read and draft tokens, never full.
    const mine = (await drafter.ok('tokens.create', { name: 'Notes bot', scope: 'draft' })).row
    expect((await drafter.call('tokens.create', { name: 'Sneaky', scope: 'full' })).status).toBe(
      403,
    )
    expect((await reader.call('tokens.create', { name: 'Sneaky', scope: 'read' })).status).toBe(403)

    // Draft revokes its level, not a full token; read only looks.
    const big = (await admin.ok('tokens.create', { name: 'Big bot', scope: 'full' })).row
    expect((await drafter.call('tokens.revoke', { id: big.id })).status).toBe(403)
    expect((await reader.call('tokens.revoke', { id: mine.id })).status).toBe(403)
    expect((await reader.ok<any[]>('tokens.list')).map((t) => t.name)).toContain('Big bot')
    await drafter.ok('tokens.revoke', { id: mine.id })

    // Tool switches: draft switches draft tools only; the server switch stays full.
    await drafter.ok('mcp.setTool', { id: 'create_draft', on: false })
    expect((await drafter.call('mcp.setTool', { id: 'publish_now', on: true })).status).toBe(403)
    expect((await drafter.call('mcp.setEnabled', { enabled: false })).status).toBe(403)
    expect((await reader.call('mcp.setTool', { id: 'list_posts', on: false })).status).toBe(403)
    expect((await reader.ok('mcp.state')).tools.find((t: any) => t.id === 'create_draft').on).toBe(
      false,
    )
    await admin.ok('mcp.setTool', { id: 'create_draft', on: true })

    // Every change is in Activity, with who did it.
    const log = (await admin.ok<any[]>('audit.list', { q: 'Notes bot' })).map((e) => e.summary)
    expect(log).toContain('Created the MCP token “Notes bot” (Draft)')
    expect(log).toContain('Revoked the MCP token “Notes bot”')
  })

  test('a Full session can sign out another device', async () => {
    const admin = await signIn(s, 'full', 'Laptop')
    const phone = await signIn(s, 'draft', 'Old phone')
    // The agent token it made goes with it; the laptop's own stays.
    const its = mcpClient(
      s.base,
      (await phone.ok('tokens.create', { name: 'P', scope: 'draft' })).token,
    )
    const mine = mcpClient(
      s.base,
      (await admin.ok('tokens.create', { name: 'L', scope: 'draft' })).token,
    )
    const list = await admin.ok<any[]>('access.sessions')
    const target = list.find((x) => x.name === 'Old phone')
    // The page says the token ended too (Activity is not the only place that does).
    expect(await admin.ok('access.revoke', { id: target.id })).toEqual({ ok: true, tokens: 1 })
    expect((await phone.call('state')).status).toBe(401)
    expect((await its('ping')).status).toBe(401)
    expect((await mine('ping')).status).toBe(200)
    // It is gone: a second click finds nothing to sign out, and Activity says it once.
    expect(await admin.err('access.revoke', { id: target.id })).toBe('404 Session not found')
    const log = await admin.ok<any[]>('audit.list', { q: 'Old phone' })
    expect(
      log.filter(
        (x) => x.summary === 'Revoked the session “Old phone” and the 1 MCP token it made',
      ),
    ).toHaveLength(1)
  })

  test('a Full session makes a code for another device, which works once, with the access it was made for', async () => {
    const laptop = await signIn(s, 'full', 'Laptop')
    const { code } = await laptop.ok('access.newCode', { scope: 'draft' })
    const phone = client(s.base)
    expect(await phone.ok('auth.redeem', { code })).toMatchObject({ scope: 'draft' })
    expect((await phone.ok('auth.me')).actor.scope).toBe('draft')
    expect((await client(s.base).call('auth.redeem', { code })).error?.message).toBe(
      'That code is wrong or has expired. Get a new one and try again.',
    )
    // Activity says who made it, never the code.
    const log = await laptop.ok<any[]>('audit.list', { action: 'session.code' })
    expect(log[0]).toMatchObject({
      actor: 'Laptop (Full)',
      summary: 'Made a sign-in code with Draft access',
    })
    expect(JSON.stringify(log)).not.toContain(code)
  })

  test('signing in works while a command on the server writes too', async () => {
    const full = await signIn(s, 'full', 'Desk')
    const codes = await Promise.all(
      Array.from(
        { length: 40 },
        async () => (await full.ok('access.newCode', { scope: 'read' })).code,
      ),
    )
    const script = `
      const { Database } = require('bun:sqlite')
      const db = new Database(process.argv[1], { strict: true })
      db.run('PRAGMA busy_timeout = 5000')
      db.run('PRAGMA synchronous = OFF')
      console.log('on')
      for (;;) {
        db.run("INSERT INTO _meta VALUES ('beside', 1) ON CONFLICT DO UPDATE SET value = value + 1")
        Bun.sleepSync(1)
      }`
    await using beside = Bun.spawn(
      [process.execPath, '-e', script, join(s.dataDir, 'wingpost.sqlite')],
      { stdout: 'pipe' },
    )
    await beside.stdout.getReader().read()
    const said: number[] = []
    for (const code of codes) said.push((await client(s.base).call('auth.redeem', { code })).status)
    expect(said.filter((x) => x !== 200)).toEqual([])
  })

  test('a stolen device cannot keep a way back in: signing it out ends the codes it made', async () => {
    const laptop = await signIn(s, 'full', 'Laptop')
    for (const signOut of ['one', 'others']) {
      const stolen = await signIn(s, 'full', 'Stolen')
      const { code } = await stolen.ok('access.newCode', { scope: 'full' })
      const { id } = (await laptop.ok<any[]>('access.sessions')).find((x) => x.name === 'Stolen')
      if (signOut === 'one') await laptop.ok('access.revoke', { id })
      else await laptop.ok('access.revokeOthers')
      expect((await client(s.base).call('auth.redeem', { code })).status).toBe(400)
    }
  })

  test('after losing a phone, signing out every other device leaves only this one', async () => {
    const me = await signIn(s, 'full', 'Desk')
    const lost = await signIn(s, 'write', 'Lost phone')
    // Whoever has the phone made an agent token with it: it ends too, so it cannot post.
    const { token } = await lost.ok('tokens.create', { name: 'Phone bot', scope: 'write' })
    expect((await me.ok('access.revokeOthers')).tokens).toBeGreaterThanOrEqual(1)
    expect((await lost.call('state')).status).toBe(401)
    expect((await mcpClient(s.base, token)('ping')).status).toBe(401)
    expect((await me.ok<any[]>('access.sessions')).map((x) => x.name)).toEqual(['Desk'])
    expect((await me.ok<any[]>('tokens.list')).map((x) => x.name)).not.toContain('Phone bot')
    // Even one made before the phone signed itself out, to keep it past this.
    const thief = await signIn(s, 'write', 'Lost phone')
    const kept = (await thief.ok('tokens.create', { name: 'Helper', scope: 'write' })).token
    await thief.ok('auth.signOut')
    expect((await mcpClient(s.base, kept)('ping')).status).toBe(200)
    await me.ok('access.revokeOthers')
    expect((await mcpClient(s.base, kept)('ping')).status).toBe(401)
    const log = await me.ok<any[]>('audit.list', { q: 'every other device' })
    expect(log[0]).toMatchObject({
      summary: expect.stringMatching(
        /^Signed out every other device and ended the \d+ MCP tokens? they made$/,
      ),
      actor: 'Desk (Full)',
    })
  })

  test('a device used every day stays signed in: the app renews its sign-in cookie', async () => {
    const phone = await signIn(s, 'read', 'Daily phone')
    const r = await phone.fetch('api/rpc/state', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    })
    expect(r.status).toBe(200)
    expect(r.headers.get('set-cookie')).toStartWith(`${phone.cookie}; Path=/; Max-Age=34560000;`)
  })

  test('signing out ends only this device', async () => {
    const tab = await signIn(s, 'draft', 'Tablet')
    const other = await signIn(s, 'read', 'Other tab')
    // Your agents keep working when you sign out here.
    const agent = mcpClient(
      s.base,
      (await tab.ok('tokens.create', { name: 'T', scope: 'draft' })).token,
    )
    const r = await tab.fetch('api/rpc/auth/signOut', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    })
    expect(r.status).toBe(200)
    expect(r.headers.get('set-cookie')).toContain('Max-Age=0')
    expect((await tab.call('state')).status).toBe(401)
    expect((await other.call('state')).status).toBe(200)
    expect((await other.ok<any[]>('access.sessions')).map((x) => x.name)).not.toContain('Tablet')
    expect((await agent('ping')).status).toBe(200)
  })

  test('other websites cannot make changes for you', async () => {
    const r = await fetch(new URL('api/rpc/auth/redeem', s.base), {
      method: 'POST',
      headers: { 'origin': 'https://evil.example', 'content-type': 'application/json' },
      body: JSON.stringify({ json: { code: 'AAAAAA' } }),
    })
    expect(r.status).toBe(403)
  })

  test('other websites cannot get around that with a token header', async () => {
    const a = await signIn(s, 'full')
    const r = await fetch(new URL('api/rpc/tokens/create', s.base), {
      method: 'POST',
      headers: {
        'origin': 'https://evil.example',
        'cookie': a.cookie,
        'authorization': 'Basic eDp4',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ json: { name: 'Stolen', scope: 'full' } }),
    })
    expect(r.status).toBe(403)
    expect((await a.ok<any[]>('tokens.list')).map((t) => t.name)).not.toContain('Stolen')
  })

  test('agent tokens work for AI agents only, not in the app', async () => {
    const a = await signIn(s, 'full')
    const { token } = await a.ok('tokens.create', { name: 'Only MCP', scope: 'full' })
    const t = client(s.base, { bearer: token })
    expect((await t.call('state')).status).toBe(401)
    expect((await t.call('tokens.create', { name: 'Child', scope: 'full' })).status).toBe(401)
    const auth = { authorization: `Bearer ${token}` }
    expect((await fetch(new URL('api/export', s.base), { headers: auth })).status).toBe(401)
    expect(
      (
        await fetch(new URL('api/media?name=a.txt', s.base), {
          method: 'POST',
          headers: auth,
          body: 'x',
        })
      ).status,
    ).toBe(401)
    // Nor can someone who only looks, or who is not signed in, have the server open a link.
    const open = `api/link?url=${encodeURIComponent('https://files.example/dot.png')}`
    expect((await fetch(new URL(open, s.base), { headers: auth })).status).toBe(401)
    expect((await fetch(new URL(open, s.base))).status).toBe(401)
    expect((await (await signIn(s, 'read')).fetch(open)).status).toBe(403)
    // MCP still works, from any origin.
    const mcp = await fetch(new URL('mcp', s.base), {
      method: 'POST',
      headers: { ...auth, 'origin': 'https://agent.example', 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
    })
    expect(mcp.status).toBe(200)
  })

  test('a revoked agent token stops working at once', async () => {
    const a = await signIn(s, 'full')
    const { token, row } = await a.ok('tokens.create', { name: 'Old bot', scope: 'write' })
    const agent = mcpClient(s.base, token)
    expect((await agent('ping')).status).toBe(200)
    await a.ok('tokens.revoke', { id: row.id })
    expect((await agent('ping')).status).toBe(401)
    // Revoking again, or something that never existed, changes nothing and logs nothing.
    expect(await a.err('tokens.revoke', { id: row.id })).toBe('404 Token not found')
    expect(await a.err('access.revoke', { id: 'nope' })).toBe('404 Session not found')
    const log = await a.ok<any[]>('audit.list', { q: 'Old bot' })
    expect(log.map((e) => e.summary)).toEqual([
      'Revoked the MCP token “Old bot”',
      'Created the MCP token “Old bot” (Write)',
    ])
  })

  test('a huge request is turned away, signed in or not', async () => {
    const r = await fetch(new URL('api/rpc/auth/redeem', s.base), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ json: { code: 'x'.repeat(2 * 1024 * 1024) } }),
    })
    expect(r.status).toBe(413)
    // A video's cover that does not say how large it is.
    const c = await signIn(s, 'draft')
    let left = 1
    const cover = await c.fetch('api/media/any/still', {
      method: 'POST',
      body: new ReadableStream({
        async pull(to) {
          await Bun.sleep(20)
          to.enqueue(new Uint8Array(1))
          if (!left--) to.close()
        },
      }),
    })
    expect(cover.status).toBe(413)
  })

  test('reset-access signs out every device and ends every agent token and unused code', async () => {
    const a = await signIn(s, 'full')
    const agent = mcpClient(
      s.base,
      (await a.ok('tokens.create', { name: 'Bot', scope: 'read' })).token,
    )
    expect((await agent('ping')).status).toBe(200)
    // So does the token of a device that signed itself out.
    const gone = await signIn(s, 'full')
    const left = mcpClient(
      s.base,
      (await gone.ok('tokens.create', { name: 'Left behind', scope: 'full' })).token,
    )
    await gone.ok('auth.signOut')
    expect((await left('ping')).status).toBe(200)
    const code = await s.code('full', 'Seen over my shoulder')
    const r = await s.cli('reset-access')
    expect(r.code).toBe(0)
    expect((await a.call('state')).status).toBe(401)
    expect((await agent('ping')).status).toBe(401)
    expect((await left('ping')).status).toBe(401)
    // A code made before, not used yet, is ended too.
    expect((await client(s.base).call('auth.redeem', { code })).status).toBe(400)
  })

  // Last: it locks sign-in for a minute.
  test('too many wrong codes make that address wait, while you can still sign in', async () => {
    // A stranger on the internet, here through a proxy that names them in X-Forwarded-For.
    const guess = () =>
      fetch(new URL('api/rpc/auth/redeem', s.base), {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-forwarded-for': '203.0.113.9' },
        body: JSON.stringify({ json: { code: 'ZZZZZZ' } }),
      }).then((r) => r.status)
    let last = 0
    for (let i = 0; i < 12; i++) last = await guess()
    expect(last).toBe(429)
    // Even their right guess would wait now, but you sign in from your own address.
    const me = client(s.base)
    await me.ok('auth.redeem', { code: await s.code('full', 'Me') })
    let mine = 0
    for (let i = 0; i < 12; i++)
      mine = (await client(s.base).call('auth.redeem', { code: 'ZZZZZZ' })).status
    expect(mine).toBe(429)

    const redeem = (code: string, from: string) =>
      fetch(new URL('api/rpc/auth/redeem', s.base), {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-forwarded-for': from },
        body: JSON.stringify({ json: { code } }),
      }).then((r) => r.status)
    // One home network counts as one address: an IPv6 line's /48 shares its ten tries.
    for (let i = 0; i < 5; i++) await redeem('ZZZZZZ', '2001:db8:1:2::a')
    for (let i = 0; i < 5; i++) await redeem('ZZZZZZ', '2001:DB8:1:3:0:0:0:b')
    expect(await redeem('ZZZZZZ', '2001:db8:1:2::c')).toBe(429)
    // Guessing from many addresses cannot lock you out: the right code from yours still works.
    for (let n = 0; n < 10; n++)
      for (let i = 0; i < 10; i++) await redeem('ZZZZZZ', `198.51.100.${n}`)
    expect(await redeem(await s.code('full', 'Me again'), '192.0.2.7')).toBe(200)
    // Activity says codes were ended only once they were (after hundreds of wrong ones).
    expect(await me.ok('audit.list', { q: 'hundreds' })).toEqual([])
  })
})

describe('the public URL', () => {
  test('is confirmed in the app, kept in the data folder, and changed by Full only', async () => {
    const n = await startServer({ noUrl: true })
    try {
      const at = `http://127.0.0.1:${n.port}/`
      // The server says how to sign in and set the URL, with its own folder and port, so the
      // commands work as printed.
      const log = readFileSync(join(n.dataDir, 'logs', 'wingpost.log'), 'utf8')
      expect(log).toContain(`access-code --data ${n.dataDir} --port ${n.port}\``)
      expect(log).toContain(`url https://your.domain --data ${n.dataDir} --port ${n.port}\``)
      const c = await signIn(n, 'full')
      // Not saved yet: a placeholder, and the app asks to confirm it.
      expect(await c.ok('state')).toMatchObject({
        urlSource: 'default',
        baseUrl: `http://localhost:${n.port}/`,
      })
      // Writes from the address the browser used work before it is saved; other sites stay blocked.
      const post = (origin: string) =>
        c.fetch('api/rpc/state', {
          method: 'POST',
          headers: { origin, 'content-type': 'application/json' },
          body: '{}',
        })
      expect((await post(at.slice(0, -1))).status).toBe(200)
      expect((await post('https://evil.example')).status).toBe(403)
      // Behind a proxy that renames the host, the browser's own Sec-Fetch-Site says it is this app.
      const viaProxy = (site: string) =>
        c.fetch('api/rpc/state', {
          method: 'POST',
          headers: {
            'origin': 'https://post.example.org',
            'sec-fetch-site': site,
            'content-type': 'application/json',
          },
          body: '{}',
        })
      expect((await viaProxy('same-origin')).status).toBe(200)
      expect((await viaProxy('cross-site')).status).toBe(403)

      const d = await signIn(n, 'write')
      expect(
        (await d.call('settings.savePublicUrl', { url: 'https://post.example.com' })).status,
      ).toBe(403)
      const bad = await c.call('settings.savePublicUrl', { url: 'ftp://post.example.com' })
      expect(bad.error.message).toContain('Enter a full URL')

      expect(
        await c.ok('settings.savePublicUrl', { url: ' \u2068https://post.example.com\u2069 ' }),
      ).toEqual({
        baseUrl: 'https://post.example.com/',
      })
      expect(await c.ok('state')).toMatchObject({
        urlSource: 'saved',
        baseUrl: 'https://post.example.com/',
      })
      const urlLog = async () =>
        (await c.ok<any[]>('audit.list', { action: 'settings.url' })).map((x) => x.summary)
      expect(await urlLog()).toContain('Changed the public URL to https://post.example.com/')
      // Saving the same address again adds nothing to Activity.
      const n0 = (await urlLog()).length
      await c.ok('settings.savePublicUrl', { url: 'https://post.example.com' })
      expect(await urlLog()).toHaveLength(n0)
      // The browser's address still works after the URL changes.
      expect((await post(at.slice(0, -1))).status).toBe(200)
      // Signing in there over plain http (the local network) keeps the browser signed in: its
      // cookie is Secure only when the browser came over https.
      const cookieFrom = async (origin: string) =>
        (
          await fetch(`${at}api/rpc/auth/redeem`, {
            method: 'POST',
            headers: { origin, 'content-type': 'application/json' },
            body: JSON.stringify({ json: { code: await n.code('full', 'LAN') } }),
          })
        ).headers.get('set-cookie')
      expect(await cookieFrom(at.slice(0, -1))).not.toContain('Secure')
      expect(await cookieFrom('https://post.example.com')).toContain('Secure')

      expect((await n.cli('url')).out.trim()).toBe('https://post.example.com/')
      expect((await n.cli('health', '--port', String(n.port))).code).toBe(0)
    } finally {
      await n.stop()
    }
    // Kept after a restart, and the health check fails once the server is gone.
    expect((await n.cli('health', '--port', String(n.port))).code).toBe(1)
    const again = await startServer({ dataDir: n.dataDir, noUrl: true })
    try {
      const c = await signIn(again, 'full')
      expect((await c.ok('state')).baseUrl).toBe('https://post.example.com/')
    } finally {
      await again.stop()
    }
  })
})

test('hundreds of wrong codes from many networks end every unused code, so guessing never wins', async () => {
  const own = await startServer()
  try {
    const code = await own.code('full', 'Waiting')
    const redeem = (c: string, from: string) =>
      fetch(new URL('api/rpc/auth/redeem', own.base), {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-forwarded-for': from },
        body: JSON.stringify({ json: { code: c } }),
      }).then((r) => r.status)
    // Each guess from another network, as a proxy that passes the header on would let anyone do.
    // One network uses its 10 tries first.
    for (let i = 0; i < 10; i++) await redeem('ZZZZZZ', '2001:db9:aa::1')
    for (let i = 0; i < 190; i++) await redeem('ZZZZZZ', `2001:db8:${i.toString(16)}::1`)
    expect(await redeem(code, '192.0.2.7')).toBe(400)
    // Ending the codes gives no network its tries back.
    expect(await redeem('ZZZZZZ', '2001:db9:aa::1')).toBe(429)
    // A new code works as before, and Activity says what happened.
    expect(await redeem(await own.code('full', 'Me'), '192.0.2.8')).toBe(200)
    const me = await signIn(own, 'full')
    expect((await me.ok<any[]>('audit.list', { action: 'session.reset' }))[0].summary).toBe(
      'Ended every unused sign-in code after hundreds of wrong ones. Make a new code to sign in.',
    )
  } finally {
    await own.stop()
  }
})

describe('a device signed in again', () => {
  // A server of its own: the wrong codes tried above are still counted on the shared one.
  let s: Server
  beforeAll(async () => {
    s = await startServer()
  })
  afterAll(() => s.stop())
  test('revoking a phone that signed in twice also ends the agent token it made the first time', async () => {
    const owner = await signIn(s, 'full', 'Owner desk')
    const phone = await signIn(s, 'full', 'Lost phone')
    const { token } = await phone.ok('tokens.create', { name: 'Phone agent', scope: 'write' })
    // The same browser signs in again with a new code.
    await phone.ok('auth.redeem', { code: await s.code('full', 'Lost phone') })
    const id = (await phone.ok<any[]>('access.sessions')).find((x) => x.current).id
    expect((await mcpClient(s.base, token)('ping')).status).toBe(200)
    expect(await owner.ok('access.revoke', { id })).toEqual({ ok: true, tokens: 1 })
    expect((await mcpClient(s.base, token)('ping')).status).toBe(401)
  })

  test('a device name from the command line is trimmed and at most 80 characters', async () => {
    const blank = await signIn(s, 'read', '   ')
    expect((await blank.ok('auth.me')).actor.name).not.toMatch(/^\s*$/)
    const long = await signIn(s, 'read', ` ${'x'.repeat(5000)} `)
    expect((await long.ok('auth.me')).actor.name).toBe('x'.repeat(80))
  })
})

describe('signing out other devices and searching Activity', () => {
  test('signing out every other device when none is signed in changes nothing, and Activity says nothing', async () => {
    const own = await startServer()
    try {
      const me = await signIn(own, 'full', 'Only me')
      const log = async () =>
        (await me.ok<any[]>('audit.list', { action: 'session.*' })).map((x) => x.summary)
      const before = await log()
      expect((await me.ok('access.revokeOthers')).tokens).toBe(0)
      // No device was signed out and no token ended: there is nothing to tell.
      expect(await log()).toEqual(before)
    } finally {
      await own.stop()
    }
  })

  test('a search with a space before or after the words still finds them', async () => {
    // Its own server: the shared one may be refusing codes after other tests' wrong ones.
    const own = await startServer()
    try {
      const me = await signIn(own, 'full', 'Searcher')
      const count = async (q: string) =>
        (await me.ok<any[]>('audit.list', { q })).filter((e) => e.actor === 'Searcher (Full)')
          .length
      const plain = await count('full access')
      expect(plain).toBe(1) // "Signed in with Full access"
      // As a phone keyboard leaves it after picking a suggested word.
      expect(await count('full access ')).toBe(plain)
      expect(await count(' Searcher')).toBe(await count('Searcher'))
      // Each word counts, in any order.
      expect(await count('Searcher signed full')).toBe(plain)
    } finally {
      await own.stop()
    }
  })
})

describe('devices and addresses as a proxy names them', () => {
  let s: Server
  beforeAll(async () => {
    s = await startServer()
  })
  afterAll(() => s.stop())

  /** Sends a code as a browser would, here through a proxy that names the visitor in X-Forwarded-For. */
  const redeem = async (code: string, from: string, userAgent?: string) => {
    const r = await fetch(new URL('api/rpc/auth/redeem', s.base), {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-forwarded-for': from,
        ...(userAgent ? { 'user-agent': userAgent } : {}),
      },
      body: JSON.stringify({ json: { code } }),
    })
    return { status: r.status, body: (await r.json()).json }
  }

  test('a device signed in from Edge on an Android phone is named Edge on Android', async () => {
    const edge =
      'Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36 EdgA/131.0.0.0'
    const r = await redeem(await s.code('read'), '192.0.2.10', edge)
    expect(r.status).toBe(200)
    expect(r.body.name).toBe('Edge on Android')
  })

  test('too many wrong codes through a proxy that adds the port to the address still make that address wait', async () => {
    // Some proxies (Azure Application Gateway, IIS) write the visitor as "address:port", and each
    // new connection has a new port.
    let last = 0
    for (let i = 0; i < 12; i++) last = (await redeem('ZZZZZZ', `203.0.113.9:${40000 + i}`)).status
    expect(last).toBe(429)
  })

  test('behind a front that reaches the server over IPv6 only (NAT64), a stranger guessing codes does not make everyone else wait', async () => {
    // Visitors on IPv4 arrive as 64:ff9b::<their IPv4 address>: 203.0.113.50 guesses ten times.
    for (let i = 0; i < 10; i++) await redeem('ZZZZZZ', '64:ff9b::cb00:7132')
    expect((await redeem('ZZZZZZ', '64:ff9b::cb00:7132')).status).toBe(429)
    // You, at 198.51.100.7, still sign in with your code.
    expect((await redeem(await s.code('full', 'Me'), '64:ff9b::c633:6407')).status).toBe(200)
  })
})

describe('guessers on IPv6 and devices left unused', () => {
  let s: Server
  beforeAll(async () => {
    s = await startServer()
  })
  afterAll(() => s.stop())
  /** Sends a code as a browser would, through a proxy that names the visitor in X-Forwarded-For. */
  const redeem = (code: string, from: string) =>
    fetch(new URL('api/rpc/auth/redeem', s.base), {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-forwarded-for': from },
      body: JSON.stringify({ json: { code } }),
    }).then((r) => r.status)

  test('someone guessing from one home IPv6 line cannot end the code you are about to type', async () => {
    const code = await s.code('full', 'Me')
    // A stranger with one IPv6 line (a /48, free from any tunnel broker) guesses from a new /64
    // each time: they all count as one network.
    for (let i = 0; i < 200; i++) await redeem('ZZZZZZ', `2001:db8:1:${i.toString(16)}::1`)
    // You type the code you were just given, from your own address.
    expect(await redeem(code, '192.0.2.7')).toBe(200)
  })

  test('a device not used for longer than its sign-in cookie lasts is signed out', async () => {
    const laptop = await signIn(s, 'full', 'Old laptop')
    // Its cookie lasts 400 days from the last use. Not used for 500 days, as if left in a drawer
    // (or its cookie copied from an old backup of the browser).
    const db = serverDb(s)
    db.run('UPDATE sessions SET created_at = ?, last_seen_at = ? WHERE name = ?', [
      Date.now() - 600 * 86400_000,
      Date.now() - 500 * 86400_000,
      'Old laptop',
    ])
    expect((await laptop.call('state')).status).toBe(401)
    // One left for two days still works, and shows as used just now.
    const phone = await signIn(s, 'full', 'Phone')
    db.run('UPDATE sessions SET last_seen_at = ? WHERE name = ?', [
      Date.now() - 2 * 86400_000,
      'Phone',
    ])
    db.close()
    await phone.ok('state')
    const [row] = await phone.ok<any[]>('access.sessions')
    expect(row.name).toBe('Phone')
    expect(Date.now() - +new Date(row.lastSeenAt)).toBeLessThan(60_000)
  })
})
