import { randomBytes } from "node:crypto";

const CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; // no 0/O, 1/I

export const sha256 = (s: string) => new Bun.CryptoHasher("sha256").update(s).digest("hex");

export function newCode(len = 6): string {
  const bytes = randomBytes(len);
  let out = "";
  for (const b of bytes) out += CODE_ALPHABET[b % CODE_ALPHABET.length];
  return out;
}

export const newToken = (prefix = "") => prefix + randomBytes(32).toString("base64url");
export const newId = () => Bun.randomUUIDv7();

export const normalizeCode = (s: string) => s.toUpperCase().replace(/[^A-Z0-9]/g, "");
