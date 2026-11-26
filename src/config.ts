import { resolve } from "node:path";
import { BRAND, env } from "./brand";

export type Config = { dataDir: string; url: string; port: number; host: string; urlFromDefault: boolean; secretKey?: string };

/** Reads `--data`, `--url`, `--port`, `--host` (or WINGPOST_* env vars). */
export function readConfig(flags: Record<string, string | boolean>): Config {
  const port = Number(flags.port ?? env("PORT") ?? 8080);
  const host = String(flags.host ?? env("HOST") ?? "0.0.0.0");
  const dataDir = resolve(String(flags.data ?? env("DATA") ?? "./data"));
  const rawUrl = (flags.url ?? env("URL")) as string | undefined;
  const url = rawUrl ? String(rawUrl) : `http://localhost:${port}`;
  try { new URL(url); } catch { throw new Error(`--url must be a full URL like https://social.example.com, got: ${url}`); }
  return { dataDir, url, port, host, urlFromDefault: !rawUrl, secretKey: env("SECRET_KEY") };
}
