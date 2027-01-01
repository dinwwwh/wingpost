# AGENTS.md

## Repository

Wingpost: a self-hosted social media scheduler. One Bun binary, one data folder.

- `src/core`: server, auth, jobs, database, backups. Never imports from `src/app`.
- `src/app`: the scheduler (platforms, posts, inbox, analytics, MCP).
- `src/web`: the React UI and PWA.
- `src/main.ts`: the command line (commander + @clack/prompts).
- `tests/`: end-to-end tests. `scripts/`: build.
- `README.md` is the front page and stays short. Details go in `docs/`: `channels.md`, `features.md`, `server.md`.

## Commands

```bash
bun install
bun run dev                  # server on ./.data with reload
bun run test                 # every e2e test (4 files at a time, a 60 s limit per test unless it needs more)
bun run test tests/<file>    # one test file
bun run test --update-timings # after adding long tests: CI shares the files out by these times
bun run check                # bun lint: type-aware lint and type check (config in bunfig.toml)
bun run fix                  # check, applying fixes
bun run format               # bun fmt (config in bunfig.toml)
bun run format:check         # what CI runs
bun run typecheck            # tsc only
bun run build                # dist/wingpost, the --aot binary (bun compile); --no-aot for a bundled one
bun run db:generate          # after changing a table
bun run screenshots          # README images in docs/images, after a UI change
```

Use the Bun version CI pins (`bun-version` in `ci.yml`, and `@types/bun` to match).

Before finishing, run `bun run format`, `bun run check` and the tests you touched. CI runs check, format:check, the tests from source and the tests against the `--aot` binary.

## Rules

- Keep it clear, concise and simple (owner's preference): plain words in UI copy, errors and docs; the simplest logic that works; no abstraction until it pays for itself.
- Bun only (runtime, tests, bundler, compile). Pin dependency versions exactly. Use a well-known library before building something yourself.
- Tests: **end-to-end only** (owner's rule). Start the real server with `startServer()` from `tests/harness.ts`, and mock only external services in `tests/upstream.ts`. No unit tests. Browser tests start with `openBrowser()` (or `launch()`) from `tests/browser.ts`; keep each file under about 3 minutes, as the longest one sets how long CI takes.
- Name and group tests for the end user, not the code (owner's rule): one file per thing a person does (`sign-in-and-access`, `connect-a-channel`, `publish-a-post`, `back-up-and-restore`, `ai-agents`...), and test names that say what the person sees ("a Draft session cannot publish", "a failed post can be retried"), never internals (router, scope check, migration ids). Put a new test in the file whose task it belongs to.
- Secrets are write-only (owner's rule): never return a stored secret from any API, MCP tool, export, log or audit entry, whatever the scope. Return set/not set and updatedAt only. Add an e2e check when you touch secrets.
- Every user-visible change that someone makes goes in the audit log (`inst.audit.add` / `auditPost`) as a short plain sentence. Kept 90 days.
- Handlers use only `context` (inst, db, dataDir, baseUrl, actor). Never read globals, the Host header, or paths outside the data folder. Multi-tenant is only a maybe: keep this seam, but add no other tenant abstractions.
- UI: follow the design canvas markup and class names. `styles.css` is a verbatim copy, so put additions in `app.css`. Use UI SDK parts for behaviour (dialog, switch, toast). The app opens on iOS 16 (Safari 16.4): add a newer browser function you need to `older-browsers.ts`.
- Platforms in v1: X, Facebook, Instagram (Business or Creator accounts: `instagram-fb` through Facebook, with a login configuration or a Facebook Page, and `instagram` through Instagram Login, which only Meta apps made before November 2026 have and which cannot delete posts), Threads, LinkedIn (personal profiles), YouTube (videos, through the owner's own Google app), PeerTube (videos, on any server, signed in to with a password that is not kept), Bluesky, Mastodon, Misskey (any server, signed in to with MiAuth, which needs no app), Pixelfed (built on the Mastodon one), Tumblr (blogs, through the owner's own app), Telegram (channels and groups, through a bot), Discord (webhooks), Slack (channels, through the owner's own app), Matrix (rooms that are not encrypted, on any server, signed in to with a password that is not kept), LINE (to all friends of a LINE Official Account, with its channel ID and secret), Zalo (groups, through a bot), Viber (the person's own channel, with its token), WordPress and Ghost (the person's own website, with an app password or an Admin API key; `article.ts` is what both make of a text), WordPress.com (a blog hosted there, through the person's own free app: the WordPress module with another sign-in), Blogger (articles, through the owner's own Google app; `google-sign-in.ts` is what it shares with YouTube), Micropub (the person's own blog at Micro.blog, Pika or any website that takes it, with a token), dev.to (articles, with an API key), listmonk (emails to the subscribers of the person's own newsletter server, through an API user) and Buttondown (the same through its service, with an API key; `email.ts` is what both make of a text), Nostr (notes signed with the person's private key, over WebSockets to several relays), and X, Facebook, Instagram, Threads, LinkedIn, TikTok, Pinterest and Google Business Profile through Zernio (`zernio.ts`: one platform per network, built on the native one, or on the rules in `tiktok.ts`, `pinterest.ts` and `google.ts` where there is none, sharing one API key through `appOf`). `webhook.ts` is any other place through a flow of the person's own (n8n, Zapier), which gets the post as JSON. `reminder.ts` is any other place by hand: nothing is sent, the person is told and posts it (`byHand`). New ones implement `Platform` in `src/app/platforms/types.ts`, including `permissions` (required, optional per feature, leave off) a `guide` built from the real callback URL and scopes, and `remove` (or `noRemove` saying why not) so deleting a post takes it down there; `edit` where the platform lets an app change the text of a published post, and `early` where a video can go there before its post is due (unseen until then).
- Database: Drizzle ORM on `bun:sqlite`. Tables live in `src/core/schema.ts` and `src/app/schema.ts` (camelCase in code, snake_case in SQLite). Let Drizzle convert values: times are `Date` (`integer({ mode: 'timestamp_ms' })`, epoch ms on disk), JSON is `text({ mode: 'json' })`, fixed values are `text({ enum })`. After changing a table run `bun run db:generate` and add the new `.sql` file to `migrations.ts` (CI fails if the schema and migrations drift). In `meta/` keep only the newest snapshot: each is the whole schema, and only that one is compared with. Query with `inst.db`; `inst.sqlite` is only for migrations, backups and PRAGMAs. Migrations are forward-only: never edit one that has shipped. Each runs in a transaction with foreign keys off and is rolled back if it leaves broken references, so clean up rows in the SQL before adding a constraint. A newer data folder is refused, and a copy is kept in `backups/` before every upgrade. `tests/upgrade-and-roll-back.test.ts` upgrades a first-release folder; extend it when a migration moves data.
