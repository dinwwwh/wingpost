import {
  createCipheriv,
  createECDH,
  createPrivateKey,
  generateKeyPairSync,
  hkdfSync,
  randomBytes,
  sign,
} from 'node:crypto'

import { eq, isNull, notInArray, or } from 'drizzle-orm'

import { errMsg, UserError } from '../../core/errors'
import type { Instance } from '../../core/instance'
import { fetchPublicOnce } from '../../core/public-fetch'
import { sessions } from '../../core/schema'
import { shift } from '../../core/time'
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
  sub: { endpoint: string; keys: { p256dh: string; auth: string }; problemsOnly?: boolean },
  sessionId: string,
): string | null {
  const u = new URL(sub.endpoint)
  if (u.protocol !== 'https:') throw new UserError('Push endpoint must be https')
  const { problemsOnly } = sub
  const keys = { p256dh: sub.keys.p256dh, auth: sub.keys.auth, sessionId, problemsOnly }
  const had = inst.db.select().from(pushSubs).where(eq(pushSubs.endpoint, sub.endpoint)).get()
  inst.db
    .insert(pushSubs)
    .values({ endpoint: sub.endpoint, ...keys, createdAt: inst.now() })
    .onConflictDoUpdate({ target: pushSubs.endpoint, set: keys })
    .run()
  if (had?.sessionId !== sessionId) return 'Turned on notifications'
  if (problemsOnly === undefined || problemsOnly === had.problemsOnly) return null
  return problemsOnly
    ? 'Set notifications to only when something goes wrong'
    : 'Set notifications to everything'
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

/** Signs one VAPID JWT per push service for this send: most devices share one. */
function vapidSigner(inst: Instance, v: Vapid) {
  const key = createPrivateKey({ key: v.privateJwk, format: 'jwk' })
  const header = b64u(Buffer.from(JSON.stringify({ typ: 'JWT', alg: 'ES256' })))
  const base = inst.baseUrl
  const sub = base.protocol === 'https:' ? base.origin : 'mailto:admin@localhost'
  const exp = Math.floor(inst.now().getTime() / 1000) + 12 * 3600
  const jwts = new Map<string, string>()
  return (aud: string) => {
    let jwt = jwts.get(aud)
    if (!jwt) {
      const payload = b64u(Buffer.from(JSON.stringify({ aud, exp, sub })))
      const sig = sign('sha256', Buffer.from(`${header}.${payload}`), {
        key,
        dsaEncoding: 'ieee-p1363',
      })
      jwts.set(aud, (jwt = `${header}.${payload}.${b64u(sig)}`))
    }
    return jwt
  }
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
  /** Good to know, but nothing went wrong: a device can leave these out. */
  news?: boolean
}

type Sub = typeof pushSubs.$inferSelect

/** Stands for the hook where a device has its endpoint. */
const HOOK = 'hook'

/** Devices of signed-out sessions get nothing more. */
function dropSignedOut(inst: Instance) {
  const live = inst.db.select({ id: sessions.id }).from(sessions)
  inst.db
    .delete(pushSubs)
    .where(or(isNull(pushSubs.sessionId), notInArray(pushSubs.sessionId, live)))
    .run()
}

/** Whether anyone hears of problems: some device of a signed-in session, or the hook. */
export const heard = (inst: Instance) =>
  hook.isSet(inst) ||
  !!inst.db
    .select({ e: pushSubs.endpoint })
    .from(pushSubs)
    .innerJoin(sessions, eq(sessions.id, pushSubs.sessionId))
    .limit(1)
    .get()

/** Sends to one device. `later`: its push service could not be reached or is busy. */
async function send(
  inst: Instance,
  s: Sub,
  msg: PushMessage,
  jwt: ReturnType<typeof vapidSigner>,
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
        'urgency': 'normal',
        'authorization': `vapid t=${jwt(u.origin)}, k=${publicKey(inst)}`,
        ...(msg.tag ? { topic: msg.tag.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 32) } : {}),
      },
      body: encryptPayload(
        s.p256dh,
        s.auth,
        new TextEncoder().encode(JSON.stringify({ ...msg, url: msg.url ?? inst.url('') })),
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
 * Sends to every subscribed device, or only to those of `session`, and says how many got it or will.
 * Dead subscriptions, and those of signed-out sessions, are removed. A device that could not be
 * reached gets it later (`again`): the outage that failed a post often stops the news of it too.
 * Problems also go to the hook, when one is set.
 */
export async function notify(inst: Instance, msg: PushMessage, session?: string): Promise<number> {
  dropSignedOut(inst)
  const subs = inst.db
    .select()
    .from(pushSubs)
    .where(
      session
        ? eq(pushSubs.sessionId, session)
        : msg.news
          ? eq(pushSubs.problemsOnly, false)
          : undefined,
    )
    .all()
  // Made on first use, which a full disk stops: the hook must not wait for it.
  const jwt = subs.length ? vapidSigner(inst, vapid(inst)) : () => ''
  let n = 0
  const one = async (endpoint: string, sending: ReturnType<typeof send>) => {
    const r = await sending
    if (r === 'sent') n++
    if (session) return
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
  const sends = subs.map((s) => one(s.endpoint, send(inst, s, msg, jwt)))
  if (!session && !msg.news && hook.isSet(inst)) sends.push(one(HOOK, hook.send(inst, msg)))
  await Promise.all(sends)
  return n
}

/** Job handler for "push.again": one device's notification that could not be sent before. */
export async function again(
  inst: Instance,
  { endpoint, msg }: { endpoint: string; msg: PushMessage },
) {
  dropSignedOut(inst)
  const s = inst.db.select().from(pushSubs).where(eq(pushSubs.endpoint, endpoint)).get()
  const r =
    endpoint === HOOK
      ? await hook.send(inst, msg)
      : s && (await send(inst, s, msg, vapidSigner(inst, vapid(inst))))
  if (r === 'later') throw new Error('Could not send a notification')
}
