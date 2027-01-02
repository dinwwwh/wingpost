# Wingpost

Self-hosted social media scheduler. One Docker image, one data folder. Write a post once and publish it to **X, Facebook, Instagram, Threads, LinkedIn, YouTube, TikTok, Pinterest, Google Business Profile, Substack Notes, Bluesky, Mastodon, Misskey, Pixelfed, Tumblr, PeerTube, Telegram, Discord, Slack, Matrix, LINE, Zalo, Viber, dev.to and Nostr**, and on **your own WordPress or Ghost website or blog (Blogger, Micro.blog, Pika)** and by **email with your own listmonk server or Buttondown**, with as many accounts on each as you like. Answer replies in one inbox, see what works in analytics, and let AI assistants help through a built-in MCP server.

[Run it](#run-it) · [What works where](#what-works-where) · [What else it does](#what-else-it-does) · [Coming from Buffer or Postiz](docs/features.md#coming-from-buffer) · [On your server](docs/server.md) · [Back up](docs/server.md#back-up)

<table>
<tr>
<td width="50%" valign="top">
<h3>Write once, tailor per channel</h3>
<p>One post for every channel, with its own words, photos and videos where a channel needs them, and a live preview. A text too long for X becomes a thread in one click.</p>
<img src="docs/images/composer.png" alt="The composer with channel groups, a separate X version and a thread">
</td>
<td width="50%" valign="top">
<h3>Calendar and queue</h3>
<p>See the week at a glance and drag posts to a new time, or let the queue fill your posting times. Find any post by its words.</p>
<img src="docs/images/calendar.png" alt="A week of scheduled posts on the calendar">
</td>
</tr>
<tr>
<td width="50%" valign="top">
<h3>One inbox</h3>
<p>Replies from your channels in one list, next to the post they answer.</p>
<img src="docs/images/inbox.png" alt="Replies from Instagram, X, Mastodon and Bluesky in one inbox">
</td>
<td width="50%" valign="top">
<h3>AI agents, on a short leash</h3>
<p>A built-in MCP server for Claude, ChatGPT, Gemini, Grok, Cursor and others. Each gets only the access you pick: read, draft, write or full. With draft access it writes posts and replies, your phone tells you, and you look them over and send them.</p>
<img src="docs/images/mcp.png" alt="MCP settings with two scoped tokens">
</td>
</tr>
<tr>
<td width="50%" valign="top">
<h3>Analytics</h3>
<p>Reach and engagement per day, per channel and per post, and the hours and the kinds of posts that do best.</p>
<img src="docs/images/analytics.png" alt="Impressions per day for the last week">
</td>
<td width="50%" valign="top">
<h3>Tiny and self-hosted</h3>
<p>One Docker image (about 45 MB) using about 55 MB of memory. Backups go to your S3 and restore in one click.</p>
<img src="docs/images/backup.png" alt="Stored backups with a one-click restore">
</td>
</tr>
</table>

Screenshots come from the real app with demo data: `bun run screenshots`.

## Run it

You need Docker. Start Wingpost, then get a code to sign in with:

```sh
docker run -d --name wingpost --restart unless-stopped --stop-timeout 60 -p 8080:8080 -v wingpost:/data ghcr.io/dinwwwh/wingpost:0.1.0
docker exec -it wingpost wingpost access-code --scope full
```

Open http://localhost:8080 (or your server's address) and enter the code. Wingpost asks you to confirm its address, then to add your first channel.

Docker says that port 8080 is already in use? Run `docker rm wingpost`, start it again with `-p 9000:8080`, and open http://localhost:9000.

Prefer Compose? Use [`compose.yaml`](compose.yaml): `docker compose up -d`. [More about running it](docs/server.md): signing in, https, backups, upgrades.

## What works where

|                         | You need         | Threads | Inbox   | Analytics | Change it once it is out | Delete it there |
| ----------------------- | ---------------- | ------- | ------- | --------- | ------------------------ | --------------- |
| X                       | an app ¹         | ✓       | ✓       | ✓         |                          | ✓               |
| Facebook                | an app ¹         | ✓ ²     | ✓       | ✓         | ✓                        | ✓               |
| Instagram               | an app ¹         |         | ✓       | ✓         |                          | ✓ ³             |
| Threads                 | an app ¹         | ✓       | ✓       | ✓         |                          | ✓               |
| LinkedIn                | an app ¹         | ✓ ²     | ✓ ¹¹    | ✓ ¹⁰      | ✓                        | ✓               |
| YouTube                 | an app ¹         |         | ✓       | ✓         | ✓                        | ✓               |
| TikTok                  | Buffer or Zernio |         | ✓       | ✓         |                          |                 |
| Pinterest               | Buffer or Zernio |         |         | ✓         |                          | ✓ ⁴             |
| Google Business Profile | Buffer or Zernio |         | reviews | ✓ ⁵       | ✓ ⁴                      | ✓ ⁴             |
| Substack Notes          | Buffer           |         |         | ✓         |                          |                 |
| Bluesky                 | an app password  | ✓       | ✓       | ✓         | ✓ ⁶                      | ✓               |
| Mastodon                | to sign in       | ✓       | ✓       | ✓         | ✓                        | ✓               |
| Misskey                 | to sign in       | ✓       | ✓       | ✓         |                          | ✓               |
| Pixelfed                | to sign in       |         | ✓       | ✓         | ✓                        | ✓               |
| Tumblr                  | an app           |         | ✓ ⁸     | ✓         | ✓                        | ✓               |
| PeerTube                | your password    |         | ✓       | ✓         | ✓                        | ✓               |
| Nostr                   | your private key | ✓       | ✓       | ✓         |                          | ✓               |
| Telegram                | a bot            |         | ✓       |           | ✓                        | ✓               |
| Discord                 | a webhook link   | ✓       |         |           | ✓                        | ✓               |
| Slack                   | an app           | ✓       |         |           | ✓                        | ✓               |
| Matrix                  | your password    | ✓       | ✓       | ✓         | ✓                        | ✓               |
| LINE                    | its channel keys |         |         | ✓         |                          |                 |
| Zalo                    | a bot            |         |         |           |                          |                 |
| Viber                   | a token          |         |         |           |                          |                 |
| WordPress               | an app password  |         | ✓       | ✓         | ✓                        | ✓               |
| WordPress.com           | an app           |         | ✓       | ✓         | ✓                        | ✓               |
| Ghost                   | an API key       |         | ✓       | ✓         | ✓                        | ✓               |
| Blogger                 | an app           |         | ✓ ⁸     | ✓         | ✓                        | ✓               |
| Micropub ⁹              | a token          |         |         |           | ✓                        | ✓               |
| dev.to                  | an API key       |         | ✓ ⁸     | ✓         | ✓                        | ✓ ⁷             |
| listmonk                | an API user      |         |         | ✓         |                          |                 |
| Buttondown              | an API key       |         |         | ✓         |                          |                 |

¹ Your own, made on the platform's site in a few minutes: Wingpost shows each step and gives you what to paste, and nobody reviews it. Or a key of a service with approved apps: [Buffer](https://buffer.com) (3 channels free) or [Zernio](https://zernio.com) (paid, 2 accounts free). Connect your accounts there, paste its one API key, and add each with one press. TikTok, Pinterest, Google, Substack and LinkedIn company pages work only that way. With an app of your own, X charges for each post; through Buffer it costs nothing. ² The later parts are comments. ³ When connected through Facebook. ⁴ Through Zernio. ⁵ Through Zernio of the business, through Buffer of each post. ⁶ In its first 5 minutes. ⁷ It becomes a draft. ⁸ To read: you answer on the platform. ⁹ Your blog at Micro.blog or Pika, or any website that takes Micropub, such as one with Indiekit. ¹⁰ Likes only, unless it is connected through Buffer or Zernio. ¹¹ Through Buffer or Zernio.

**Anywhere else**: a Reminder channel sends your phone a notification at the time of a post, with the text and files ready to share there yourself. A Webhook channel hands the post to a flow of your own in n8n, Zapier or Make.

[Each channel in detail](docs/channels.md): polls, stories, pinning, formatting, who can reply, and what each platform does its own way.

## What else it does

[All of it, by task](docs/features.md). Some of it:

- **Files made to fit**: a video too large or in the wrong format gets a copy that fits, a PDF becomes photos or a carousel, a voice memo becomes a video. All of it in your browser.
- **Plans as you have them**: Google Sheets, Excel, Notion, Airtable, Trello, your calendar, or what ChatGPT or Claude wrote for you become drafts in one paste, and Wingpost follows them if you like.
- **Planning**: posting times per channel, repeats with several wordings, and your blog, podcast or YouTube channel as a source of posts.
- **Clients**: a group of channels for each, a link to look over what is planned, a link to connect their own accounts, and a report with your logo.
- **AI assistants**: ready-made asks, your way of writing per brand, and your posts shown right in the chat of Claude and ChatGPT.
- **A “link in bio” page** for Instagram and TikTok, where links in the text cannot be pressed.
- **Nothing goes out twice, and nothing fails in silence**: [when something goes wrong](docs/features.md#when-something-goes-wrong).

## Light by design

One file, one data folder, no database server, no Redis: about 55 MB of memory, 100 MB on disk, and up in 50 milliseconds ([measured](docs/server.md#how-light-it-is)). A server with 256 MB of memory and half a CPU is enough.

## Develop

```sh
bun install
bun run dev          # http://localhost:8080, data in ./.data; it prints how to sign in
bun run test         # end-to-end tests: real server, temp data folders, mocked platform APIs
bun run check        # lint and type check
bun run format       # bun fmt
bun run build        # dist/wingpost (bun compile: --aot, for this machine)
bun run test:bin     # the same tests against the compiled binary
```

CI (`.github/workflows/ci.yml`) runs lint, type check, the format check and the e2e suite on every PR and push to `main`, then builds the `--aot` binary, runs the suite against it and checks that the Docker image starts. To release, bump `version` in `package.json` and the image tag in `compose.yaml`, this README and `docs/server.md` (a test checks they match), then publish a GitHub release tagged `v<version>`.

The rules of this code, for people as for agents, are in [AGENTS.md](AGENTS.md).

Only end-to-end tests: each test starts the real server (or binary) on a temp folder and drives it over HTTP, oRPC, MCP, the CLI or Chromium (Playwright). Only services outside Wingpost, such as the platforms, are mocked (`tests/upstream.ts`).

## Layout

- `src/core`: the app-agnostic shell: instance (one data folder), auth provider, access codes, sessions, tokens, secrets, jobs, backups, audit log, oRPC server.
- `src/app`: Wingpost itself: platforms (`src/app/platforms`), services, router, HTTP routes, migrations.
- `src/web`: React + TanStack Query + UI SDK. Styles come from the design canvas (`styles.css`, copied verbatim) plus `app.css`.

Multi-tenant editions swap only the `AuthProvider` (see `tests/multi-tenant-server.ts`, which runs two isolated tenants in one process).

## Licence

Copyright (C) 2026 dinwwwh. Wingpost is free software under the [GNU Affero General Public License 3.0](LICENSE): run it, change it and share it, also at work. If you let others use a version you changed, give them its source too. Settings › Backup links to the source of the version you run, and to the licences of what it is built with.
