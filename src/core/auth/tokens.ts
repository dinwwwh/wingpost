import { randomBytes } from 'node:crypto'

/**
 * No 0/O or 1/I, which look alike. No vowel, D or W, as a Vietnamese keyboard makes "Á" of "AS" and
 * "Đ" of "DD".
 */
const CODE_ALPHABET = 'BCFGHJKLMNPQRSTVXZ23456789'

export const sha256 = (s: string) => new Bun.CryptoHasher('sha256').update(s).digest('hex')

export function newCode(len = 6): string {
  const bytes = randomBytes(len)
  let out = ''
  for (const b of bytes) out += CODE_ALPHABET[b % CODE_ALPHABET.length]
  return out
}

export const newToken = (prefix = '') => prefix + randomBytes(32).toString('base64url')
export const newId = () => Bun.randomUUIDv7()

/** A code as typed: in small letters, with spaces, or in the wide letters of a Japanese keyboard. */
export const normalizeCode = (s: string) =>
  s
    .normalize('NFKC')
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '')
