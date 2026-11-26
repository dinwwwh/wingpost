// Minimal ustar writer/reader, enough for backups (regular files only, names < 100 bytes or with prefix).
const enc = new TextEncoder();
const dec = new TextDecoder();

function header(name: string, size: number, mtime: number): Uint8Array {
  const h = new Uint8Array(512);
  let n = name, prefix = "";
  if (enc.encode(n).length > 99) {
    const i = n.lastIndexOf("/", 154);
    prefix = n.slice(0, i); n = n.slice(i + 1);
  }
  const put = (s: string, off: number, len: number) => h.set(enc.encode(s).subarray(0, len), off);
  const oct = (v: number, len: number) => v.toString(8).padStart(len - 1, "0") + "\0";
  put(n, 0, 100); put(oct(0o644, 8), 100, 8); put(oct(0, 8), 108, 8); put(oct(0, 8), 116, 8);
  put(oct(size, 12), 124, 12); put(oct(Math.floor(mtime / 1000), 12), 136, 12);
  put("        ", 148, 8); h[156] = 48; // '0' regular file
  put("ustar\0", 257, 6); put("00", 263, 2); put(prefix, 345, 155);
  let sum = 0; for (const b of h) sum += b;
  put(sum.toString(8).padStart(6, "0") + "\0 ", 148, 8);
  return h;
}

export type TarEntry = { name: string; data: Uint8Array; mtime?: number };

export function writeTar(entries: TarEntry[]): Uint8Array<ArrayBuffer> {
  const parts: Uint8Array[] = [];
  for (const e of entries) {
    parts.push(header(e.name, e.data.length, e.mtime ?? Date.now()), e.data);
    const pad = (512 - (e.data.length % 512)) % 512;
    if (pad) parts.push(new Uint8Array(pad));
  }
  parts.push(new Uint8Array(1024));
  const out = new Uint8Array(parts.reduce((a, p) => a + p.length, 0));
  let o = 0; for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}

export function readTar(buf: Uint8Array): TarEntry[] {
  const out: TarEntry[] = [];
  let o = 0;
  while (o + 512 <= buf.length) {
    const h = buf.subarray(o, o + 512);
    if (h.every((b) => b === 0)) break;
    const str = (a: number, l: number) => dec.decode(h.subarray(a, a + l)).replace(/\0.*$/s, "");
    const name = [str(345, 155), str(0, 100)].filter(Boolean).join("/");
    const size = parseInt(str(124, 12).trim() || "0", 8);
    const type = h[156];
    o += 512;
    if (type === 48 || type === 0) out.push({ name, data: buf.slice(o, o + size) });
    o += Math.ceil(size / 512) * 512;
  }
  return out;
}
