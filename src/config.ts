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

export function parseArgs(argv: string[]): { cmd: string; args: string[]; flags: Record<string, string | boolean> } {
  const flags: Record<string, string | boolean> = {};
  const args: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith("--")) {
      const [k, v] = a.slice(2).split("=", 2);
      if (v !== undefined) flags[k] = v;
      else if (argv[i + 1] && !argv[i + 1].startsWith("--")) flags[k] = argv[++i];
      else flags[k] = true;
    } else args.push(a);
  }
  return { cmd: args.shift() ?? "", args, flags };
}

export const HELP = `${BRAND.name} ${BRAND.version}: a self-hosted social media scheduler

Usage: ${BRAND.bin} <command> [options]

Commands
  serve                       Start the server (default)
  access-code                 Print a one-time sign-in code
      --scope read|draft|full   What the new session may do (asked, or full)
      --name "iPhone"           Name for the session
  sessions                    List signed-in sessions
  reset-access                Sign out every session and revoke every MCP token
  migrate                     Apply database migrations and exit
  backup                      Write a backup to <data>/backups
  restore <file.tar>          Replace the data folder with a backup (stop the server first)
  export [file.tar]           Export posts, replies and media
  version                     Print the version

In a terminal, commands ask for what they need (scope, name, data folder, backup file,
confirmations) and options become optional. Pass --yes or --no-input to never ask.
Run with no command in a terminal to pick one from a menu.

Options (or environment variables)
  --data <dir>    ${BRAND.envPrefix}_DATA   Data folder. Everything ${BRAND.name} keeps lives here. Default ./data
  --url <url>     ${BRAND.envPrefix}_URL    Public URL, e.g. https://social.example.com or https://example.com/${BRAND.bin}
  --port <n>      ${BRAND.envPrefix}_PORT   Default 8080
  --host <addr>   ${BRAND.envPrefix}_HOST   Default 0.0.0.0
                  ${BRAND.envPrefix}_SECRET_KEY  Optional base64 32-byte key, instead of <data>/secret.key
`;
