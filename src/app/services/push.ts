import {
  createCipheriv,
  createECDH,
  createPrivateKey,
  generateKeyPairSync,
  hkdfSync,
  randomBytes,
  sign,
} from 'node:crypto'

import { and, eq, inArray, isNull, ne, notInArray, or } from 'drizzle-orm'

import { BRAND } from '../../brand'
import { errMsg, UserError } from '../../core/errors'
import type { Instance } from '../../core/instance'
import { fetchPublicOnce } from '../../core/public-fetch'
import { sessions } from '../../core/schema'
import { shift } from '../../core/time'
import { HEARS, type Hears, HEARS_LABEL } from '../hears'
import { pushSubs } from '../schema'
import * as hook from './problem-hook'

type Vapid = { publicKey: string; privateJwk: JsonWebKey }
const b64u = (b: Uint8Array) => Buffer.from(b).toString('base64url')

/** VAPID key pair for this instance, created on first use and kept in the write-only secrets store. */
function vapid(inst: Instance): Vapid {
  let v = inst.secrets.get<Vapid>('push:vapid')
  if (!v) {
    const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
    const raw = publicKey.export({ format: 'der', type: 'spki' }).subarray(-65)
    v = { publicKey: b64u(raw), privateJwk: privateKey.export({ format: 'jwk' }) }
    inst.secrets.set('push:vapid', v)
  }
  return v
}

export const publicKey = (inst: Instance) => vapid(inst).publicKey

/** What the activity log says of it, or null when nothing changed for this session. */
export function subscribe(
  inst: Instance,
  sub: { endpoint: string; keys: { p256dh: string; auth: string }; hears?: Hears },
  sessionId: string,
): string | null {
  const u = new URL(sub.endpoint)
  if (u.protocol !== 'https:') throw new UserError('Push endpoint must be https')
  const { hears } = sub
  const keys = { p256dh: sub.keys.p256dh, auth: sub.keys.auth, sessionId, hears }
  const had = inst.db.select().from(pushSubs).where(eq(pushSubs.endpoint, sub.endpoint)).get()
  inst.db
    .insert(pushSubs)
    .values({ endpoint: sub.endpoint, ...keys, createdAt: inst.now() })
    .onConflictDoUpdate({ target: pushSubs.endpoint, set: keys })
    .run()
  if (had?.sessionId !== sessionId) return 'Turned on notifications'
  if (!hears || hears === had.hears) return null
  return `Set notifications to “${HEARS_LABEL[hears]}”`
}

/**
 * Forgets every device and says how many there were: their notifications came through the app at
 * its old address, which the browser keeps running beside the new one, so each would get every
 * notification twice.
 */
export function forgetAll(inst: Instance): number {
  return inst.db.delete(pushSubs).returning({ e: pushSubs.endpoint }).all().length
}

/** True when this device was getting notifications. */
export function unsubscribe(inst: Instance, endpoint: string): boolean {
  return (
    inst.db
      .delete(pushSubs)
      .where(eq(pushSubs.endpoint, endpoint))
      .returning({ endpoint: pushSubs.endpoint })
      .all().length > 0
  )
}

/** By key and push service. */
const jwts = new Map<string, { jwt: string; exp: number }>()

/** Says to a push service who is sending. Used for hours: Apple wants a new one at most once an hour. */
function vapidJwt(inst: Instance, aud: string): string {
  const v = vapid(inst)
  const id = `${v.publicKey} ${aud}`
  const now = Math.floor(inst.now().getTime() / 1000)
  const had = jwts.get(id)
  if (had && had.exp > now + 6 * 3600 && had.exp <= now + 12 * 3600) return had.jwt
  const exp = now + 12 * 3600
  // Whom to ask about the sender. Not this server's own address: Apple refuses a home one, such as
  // localhost or wingpost.lan.
  const said = [
    { typ: 'JWT', alg: 'ES256' },
    { aud, exp, sub: BRAND.site },
  ]
    .map((x) => b64u(Buffer.from(JSON.stringify(x))))
    .join('.')
  const key = createPrivateKey({ key: v.privateJwk, format: 'jwk' })
  const sig = sign('sha256', Buffer.from(said), { key, dsaEncoding: 'ieee-p1363' })
  const jwt = `${said}.${b64u(sig)}`
  jwts.set(id, { jwt, exp })
  return jwt
}

/** RFC 8291 aes128gcm payload encryption. */
function encryptPayload(p256dh: string, authSecret: string, plaintext: Uint8Array) {
  const salt = randomBytes(16)
  const ecdh = createECDH('prime256v1')
  ecdh.generateKeys()
  const uaPub = Buffer.from(p256dh, 'base64url')
  const asPub = ecdh.getPublicKey()
  const shared = ecdh.computeSecret(uaPub)
  const auth = Buffer.from(authSecret, 'base64url')
  const keyInfo = Buffer.concat([Buffer.from('WebPush: info\0'), uaPub, asPub])
  const ikm = Buffer.from(hkdfSync('sha256', shared, auth, keyInfo, 32))
  const cek = Buffer.from(
    hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: aes128gcm\0'), 16),
  )
  const nonce = Buffer.from(
    hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: nonce\0'), 12),
  )
  const c = createCipheriv('aes-128-gcm', cek, nonce)
  const body = Buffer.concat([
    c.update(Buffer.concat([Buffer.from(plaintext), Buffer.from([2])])),
    c.final(),
    c.getAuthTag(),
  ])
  const rs = Buffer.alloc(4)
  rs.writeUInt32BE(4096)
  return Buffer.concat([salt, rs, Buffer.from([asPub.length]), asPub, body])
}

type PushMessage = {
  title: string
  body: string
  url?: string
  badge?: number
  tag?: string
  /** Where the posts it tells of are. */
  links?: string[]
  /** What it is, so that a device can leave it out. Nothing: a problem. */
  about?: Exclude<Hears, 'problems'>
}

const wants = (hears: Hears, { about }: PushMessage) =>
  HEARS.indexOf(about ?? 'problems') <= HEARS.indexOf(hears)

type Sub = typeof pushSubs.$inferSelect

/** Devices of signed-out sessions get nothing more. */
function dropSignedOut(inst: Instance) {
  const live = inst.db.select({ id: sessions.id }).from(sessions)
  inst.db
    .delete(pushSubs)
    .where(or(isNull(pushSubs.sessionId), notInArray(pushSubs.sessionId, live)))
    .run()
}

/** Whether anyone hears of problems: some device of a signed-in session, or a hook that works. */
export const heard = (inst: Instance) =>
  hook.works(inst) ||
  !!inst.db
    .select({ e: pushSubs.endpoint })
    .from(pushSubs)
    .innerJoin(sessions, eq(sessions.id, pushSubs.sessionId))
    .limit(1)
    .get()

/**
 * As a browser can show it by itself (Declarative Web Push, w3.org/TR/push-api). Safari does when
 * the service worker does not: without this, a third one it misses ends an iPhone's notifications.
 */
const declared = (inst: Instance, { title, body, url, tag, badge }: PushMessage) => ({
  web_push: 8030,
  // The service worker may still word it for the device.
  mutable: true,
  notification: { title, body, tag, navigate: url ?? inst.url('') },
  app_badge: badge,
})

/**
 * While a device is offline, only the newest of a topic is kept for it. A topic has 32 characters
 * at most: a longer tag cut short could be another one's too.
 */
const topicOf = (tag: string) =>
  /^[\w-]{1,32}$/.test(tag)
    ? tag
    : new Bun.CryptoHasher('sha256').update(tag).digest('base64url').slice(0, 32)

/** Sends to one device. `later`: its push service could not be reached or is busy. */
async function send(
  inst: Instance,
  s: Sub,
  msg: PushMessage,
): Promise<'sent' | 'refused' | 'later'> {
  try {
    const u = new URL(s.endpoint)
    // Endpoints come from the browser, so only public addresses, and no redirects.
    const res = await fetchPublicOnce(inst, u, {
      method: 'POST',
      headers: {
        'content-encoding': 'aes128gcm',
        'content-type': 'application/octet-stream',
        'ttl': '86400',
        // A sleeping phone gets the others late, to save its battery.
        'urgency': msg.about ? 'normal' : 'high',
        'authorization': `vapid t=${vapidJwt(inst, u.origin)}, k=${publicKey(inst)}`,
        ...(msg.tag && { topic: topicOf(msg.tag) }),
      },
      body: encryptPayload(
        s.p256dh,
        s.auth,
        new TextEncoder().encode(JSON.stringify(declared(inst, msg))),
      ),
    })
    if (res.ok) return 'sent'
    if (res.status === 404 || res.status === 410) {
      unsubscribe(inst, s.endpoint)
      return 'refused'
    }
    inst.log.warn(`push ${res.status}`, await res.text().catch(() => ''))
    return res.status === 429 || res.status >= 500 ? 'later' : 'refused'
  } catch (e) {
    inst.log.warn('push failed', errMsg(e))
    return 'later'
  }
}

/**
 * Sends to every subscribed device, or `only` to those of this session, or `not`, and says how many got it or will.
 * Dead subscriptions, and those of signed-out sessions, are removed. A device that could not be
 * reached gets it later (`again`): the outage that failed a post often stops the news of it too.
 * It also goes to the hook, when one is set that wants it.
 */
export async function notify(
  inst: Instance,
  msg: PushMessage,
  { only, not }: { only?: string; not?: string } = {},
): Promise<number> {
  dropSignedOut(inst)
  const subs = inst.db
    .select()
    .from(pushSubs)
    .where(
      only
        ? eq(pushSubs.sessionId, only)
        : and(
            inArray(
              pushSubs.hears,
              HEARS.filter((h) => wants(h, msg)),
            ),
            not ? ne(pushSubs.sessionId, not) : undefined,
          ),
    )
    .all()
  let n = 0
  const one = async (endpoint: string, sending: ReturnType<typeof send>) => {
    const r = await sending
    if (r === 'sent') n++
    if (only) return
    // One of these still waiting is old news now.
    const dedupeKey = `push:${msg.tag}:${endpoint}`
    inst.jobs.cancel(dedupeKey)
    if (r === 'later') {
      n++
      inst.jobs.enqueue(
        'push.again',
        { endpoint, msg },
        // About five hours of tries.
        { runAt: shift(inst.now(), inst.jobs.backoff(1)), maxAttempts: 12, dedupeKey },
      )
    }
  }
  const sends = subs.map((s) => one(s.endpoint, send(inst, s, msg)))
  const to = hook.endpoint(inst)
  if (to && !only && wants(hook.status(inst).hears, msg)) sends.push(one(to, hook.send(inst, msg)))
  await Promise.all(sends)
  return n
}

/** Job handler for "push.again": one device's (or the hook's) notification that could not be sent before. */
export async function again(
  inst: Instance,
  { endpoint, msg }: { endpoint: string; msg: PushMessage },
) {
  dropSignedOut(inst)
  const s = inst.db.select().from(pushSubs).where(eq(pushSubs.endpoint, endpoint)).get()
  const r =
    endpoint === hook.endpoint(inst) ? await hook.send(inst, msg) : s && (await send(inst, s, msg))
  if (r === 'later') throw new Error('Could not send a notification')
}
