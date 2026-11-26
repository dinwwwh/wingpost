#!/usr/bin/env bun
import { join } from "node:path";
import { BRAND } from "./brand";
import { createBackup, restoreBackup } from "./core/backup";
import { SingleUserProvider } from "./core/auth/provider";
import { pendingMigrations, openDatabase } from "./core/db";
import { Instance } from "./core/instance";
import { coreMigrations } from "./core/migrations";
import { coreRouter } from "./core/router";
import { SCOPE_LABEL, isScope } from "./core/scopes";
import { createFetchHandler } from "./core/server";
import { startRecurring, wingpostApp } from "./app";
import { appRoutes } from "./app/http";
import { appRouter } from "./app/router";
import { HELP, parseArgs, readConfig } from "./config";
import { loadWebAssets } from "./web/assets";

export const router = { ...coreRouter, ...appRouter };
export type AppRouter = typeof router;

async function main(argv: string[]) {
  const { cmd, args, flags } = parseArgs(argv);
  if (cmd === "help" || flags.help || flags.h) return console.log(HELP);
  if (cmd === "version" || flags.version) return console.log(`${BRAND.name} ${BRAND.version}`);

  const cfg = readConfig(flags);
  const open = (quiet = true) => new Instance({ dataDir: cfg.dataDir, baseUrl: cfg.url, app: wingpostApp, secretKey: cfg.secretKey, quiet, fetch: upstreamFetch() });

  switch (cmd) {
    case "serve": {
      const inst = open(false);
      const provider = new SingleUserProvider(inst);
      const web = await loadWebAssets();
      const handle = createFetchHandler({ provider, router, routes: appRoutes, web });
      const server = Bun.serve({ port: cfg.port, hostname: cfg.host, maxRequestBodySize: 600 * 1024 * 1024, fetch: handle, idleTimeout: 120 });
      // Tuning knobs, mostly for end-to-end tests.
      const n = (k: string) => (process.env[`${BRAND.envPrefix}_${k}`] ? Number(process.env[`${BRAND.envPrefix}_${k}`]) : undefined);
      inst.jobs.retryBaseMs = n("RETRY_BASE_MS") ?? inst.jobs.retryBaseMs;
      inst.jobs.start(n("JOB_INTERVAL_MS") ?? 5000);
      startRecurring(inst);
      inst.log.info(`${BRAND.name} ${BRAND.version} listening on ${server.url} as ${inst.baseUrl}`);
      inst.log.info(`Data folder: ${inst.dataDir}`);
      if (cfg.urlFromDefault) inst.log.warn(`No --url set. Using ${inst.baseUrl}. Platform callbacks need a public https URL: start with --url https://your.domain`);
      if (!inst.auth.listSessions().length) inst.log.info(`Sign in: run \`${BRAND.bin} access-code --data ${cfg.dataDir}\` and enter the code at ${inst.baseUrl}`);
      const stop = () => { inst.log.info("Shutting down"); server.stop(); inst.close(); process.exit(0); };
      process.on("SIGINT", stop);
      process.on("SIGTERM", stop);
      return;
    }
    case "access-code": {
      const scope = String(flags.scope ?? "full");
      if (!isScope(scope)) throw new Error(`--scope must be read, draft or full`);
      const inst = open();
      const name = typeof flags.name === "string" ? flags.name : undefined;
      const { code, expiresAt } = inst.auth.createCode(scope, name);
      inst.audit.add(null, "session.code", `An access code was made on the server (${SCOPE_LABEL[scope]}${name ? `, for “${name}”` : ""})`);
      const mins = Math.round((expiresAt - Date.now()) / 60000);
      console.log(`\n  ${code.slice(0, 3)} ${code.slice(3)}\n\n  One-time code for ${SCOPE_LABEL[scope]}. Enter it at ${inst.baseUrl} within ${mins} minutes.\n`);
      inst.close();
      return;
    }
    case "sessions": {
      const inst = open();
      for (const s of inst.auth.listSessions()) console.log(`${s.id}  ${SCOPE_LABEL[s.scope].padEnd(15)} ${s.name}  (last seen ${new Date(s.last_seen_at).toISOString()})`);
      inst.close();
      return;
    }
    case "reset-access": {
      const inst = open();
      inst.auth.revokeAllSessions();
      for (const t of inst.auth.listApiTokens()) inst.auth.revokeApiToken(t.id);
      inst.audit.add(null, "session.reset", "Every session and MCP token was revoked from the server");
      console.log("Signed out every session and revoked every MCP token. Run access-code to sign in again.");
      inst.close();
      return;
    }
    case "migrate": {
      const db = openDatabase(join(cfg.dataDir, BRAND.dbFile));
      const pending = pendingMigrations(db, [...coreMigrations, ...wingpostApp.migrations]);
      db.close();
      open().close();
      console.log(pending.length ? `Applied: ${pending.join(", ")}` : "Database is up to date.");
      return;
    }
    case "backup": {
      const inst = open();
      const b = createBackup(inst, "manual");
      inst.audit.add(null, "backup.create", `Made a backup from the command line: ${b.name}`);
      console.log(join(inst.dataDir, "backups", b.name));
      inst.close();
      return;
    }
    case "restore": {
      const file = args[0];
      if (!file) throw new Error(`Usage: ${BRAND.bin} restore <file.tar>`);
      restoreBackup(cfg.dataDir, file);
      console.log(`Restored ${file} into ${cfg.dataDir}. Start ${BRAND.bin} again.`);
      return;
    }
    case "export": {
      const inst = open();
      const fetchHandler = createFetchHandler({ provider: { route: () => ({ inst, path: "api/export" }), actor: () => ({ kind: "session", id: "cli", name: "Command line", scope: "full" }), *instances() { yield inst; } }, router, routes: appRoutes });
      const res = await fetchHandler(new Request(inst.url("api/export")));
      const out = args[0] ?? `${BRAND.bin}-export.tar`;
      await Bun.write(out, res);
      console.log(out);
      inst.close();
      return;
    }
    default:
      console.error(`Unknown command: ${cmd}\n`);
      console.log(HELP);
      process.exit(2);
  }
}

/**
 * For end-to-end tests only: WINGPOST_UPSTREAM_OVERRIDE=http://127.0.0.1:9999 sends every outbound
 * request (platform APIs) to that server instead, with the original host in `x-upstream-host`.
 */
export function upstreamFetch(): typeof fetch | undefined {
  const target = process.env[`${BRAND.envPrefix}_UPSTREAM_OVERRIDE`];
  if (!target) return undefined;
  const t = new URL(target);
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = new Request(input as any, init);
    const u = new URL(req.url);
    const host = u.host;
    u.protocol = t.protocol; u.host = t.host;
    const headers = new Headers(req.headers);
    headers.set("x-upstream-host", host);
    return fetch(new Request(u, { method: req.method, headers, body: req.body, redirect: "manual", duplex: "half" } as any));
  }) as typeof fetch;
}

if (import.meta.main) {
  main(Bun.argv.slice(2)).catch((e) => { console.error(e instanceof Error ? e.message : e); process.exit(1); });
}
