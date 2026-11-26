# Wingpost notes for Claude

- Bun only (runtime, tests, bundler, compile). Pin dependency versions exactly.
- Tests: **end-to-end only** (owner's rule). Put them in `tests`, start the real server with `startServer()` from `harness.ts`, mock only external services in `upstream.ts`. No unit tests.
- Secrets are write-only (owner's rule): never return a stored secret from any API, MCP tool, export, log or audit entry, whatever the scope. Return set/not set and updatedAt only. Add an e2e check when you touch secrets.
- Every user-visible change that someone makes goes in the audit log (`inst.audit.add` / `auditPost`) as a short plain sentence. Kept 90 days.
- Handlers use only `context` (inst, db, dataDir, baseUrl, actor). Never read globals, the Host header, or paths outside the data folder. Multi-tenant is only a maybe: keep this seam, but add no other tenant abstractions.
- `src/core` never imports from `src/app`.
- UI: follow the design canvas markup and class names; `styles.css` is a verbatim copy, put additions in `app.css`. Use UI SDK parts for behaviour (dialog, switch, toast).
- Platforms in v1: X, Facebook, Bluesky. New ones implement `Platform` in `src/app/platforms/types.ts`.
- Database: Drizzle ORM on `bun:sqlite`. Tables live in `src/core/schema.ts` and `src/app/schema.ts` (camelCase in code, snake_case in SQLite). After changing a table run `bun run db:generate` and add the new `.sql` file to `migrations.ts` (CI fails if the schema and migrations drift). Query with `inst.db`; `inst.sqlite` is only for migrations, backups and PRAGMAs.
