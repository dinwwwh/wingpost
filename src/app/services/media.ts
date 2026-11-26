import { newId } from "../../core/auth/tokens";
import type { Instance } from "../../core/instance";
import { UserError } from "./context";

export type MediaRow = { id: string; name: string; kind: "image" | "video"; mime: string; size: number; width: number | null; height: number | null; alt: string; file_key: string; created_at: number };

const IMAGE = ["image/jpeg", "image/png", "image/gif", "image/webp"];
const VIDEO = ["video/mp4", "video/quicktime", "video/webm"];
export const MAX_UPLOAD = 512 * 1024 * 1024;

export function list(inst: Instance) {
  const rows = inst.db.query<MediaRow & { used: number }, []>(
    "SELECT m.*, (SELECT COUNT(*) FROM post_media pm WHERE pm.media_id = m.id) AS used FROM media m ORDER BY created_at DESC").all();
  return rows.map(dto);
}

export function dto(m: MediaRow & { used?: number }) {
  return { id: m.id, name: m.name, kind: m.kind, mime: m.mime, size: m.size, width: m.width, height: m.height, alt: m.alt, createdAt: m.created_at, used: m.used ?? 0, path: `media/${m.file_key}` };
}

export function get(inst: Instance, id: string): MediaRow {
  const m = inst.db.query<MediaRow, [string]>("SELECT * FROM media WHERE id = ?").get(id);
  if (!m) throw new UserError("File not found", "NOT_FOUND");
  return m;
}

export async function upload(inst: Instance, file: File, alt = "") {
  const mime = file.type || "application/octet-stream";
  const kind = IMAGE.includes(mime) ? "image" : VIDEO.includes(mime) ? "video" : null;
  if (!kind) throw new UserError(`${file.name}: only JPEG, PNG, GIF, WebP, MP4, MOV and WebM files are supported.`);
  if (file.size > MAX_UPLOAD) throw new UserError(`${file.name} is larger than 512 MB.`);
  const id = newId();
  const ext = (file.name.match(/\.([a-z0-9]{1,5})$/i)?.[1] ?? mime.split("/")[1]).toLowerCase();
  const key = `${new Date(inst.now()).toISOString().slice(0, 7)}/${id}.${ext}`;
  const buf = new Uint8Array(await file.arrayBuffer());
  await inst.files.put(key, buf);
  const dims = kind === "image" ? imageSize(buf) : null;
  inst.db.query("INSERT INTO media (id, name, kind, mime, size, width, height, alt, file_key, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
    .run(id, file.name.slice(0, 200), kind, mime, file.size, dims?.w ?? null, dims?.h ?? null, alt, key, inst.now());
  return dto({ ...get(inst, id), used: 0 });
}

export function setAlt(inst: Instance, id: string, alt: string) {
  get(inst, id);
  inst.db.query("UPDATE media SET alt = ? WHERE id = ?").run(alt.slice(0, 1500), id);
  return dto(get(inst, id));
}

export function remove(inst: Instance, id: string) {
  const m = get(inst, id);
  inst.db.query("DELETE FROM media WHERE id = ?").run(id);
  inst.files.remove(m.file_key);
  return { ok: true };
}

/** Width and height from PNG, GIF, JPEG or WebP headers. */
export function imageSize(b: Uint8Array): { w: number; h: number } | null {
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  if (b[0] === 0x89 && b[1] === 0x50) return { w: dv.getUint32(16), h: dv.getUint32(20) };
  if (b[0] === 0x47 && b[1] === 0x49) return { w: dv.getUint16(6, true), h: dv.getUint16(8, true) };
  if (b[0] === 0xff && b[1] === 0xd8) {
    let o = 2;
    while (o + 9 < b.length) {
      if (b[o] !== 0xff) { o++; continue; }
      const marker = b[o + 1];
      const len = dv.getUint16(o + 2);
      if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) return { h: dv.getUint16(o + 5), w: dv.getUint16(o + 7) };
      o += 2 + len;
    }
    return null;
  }
  if (b[0] === 0x52 && b[1] === 0x49 && b[8] === 0x57) {
    const fmt = String.fromCharCode(b[12], b[13], b[14], b[15]);
    if (fmt === "VP8X") return { w: 1 + (b[24] | (b[25] << 8) | (b[26] << 16)), h: 1 + (b[27] | (b[28] << 8) | (b[29] << 16)) };
    if (fmt === "VP8 ") return { w: dv.getUint16(26, true) & 0x3fff, h: dv.getUint16(28, true) & 0x3fff };
    if (fmt === "VP8L") { const v = dv.getUint32(21, true); return { w: (v & 0x3fff) + 1, h: ((v >> 14) & 0x3fff) + 1 }; }
  }
  return null;
}
