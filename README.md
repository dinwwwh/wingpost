# Wingpost

Self-hosted social media scheduler. One Docker image, one data folder. Schedule and publish to **X, Facebook and Bluesky**, answer replies in one inbox, see what works in analytics, and let AI assistants help through a built-in MCP server.

## Light by design

One file, one data folder, no database server, no Redis. The `--aot` build is the one to run, alone or in the Docker image. Measured on Linux x64 (4 vCPU) with an empty data folder; load is 2,000 requests, 20 at a time, for the app, its assets and the post and channel lists:

|                   | `--aot` | `--compile` |
| ----------------- | ------- | ----------- |
| Binary            | 80 MB   | 155 MB      |
| Cold start        | ~35 ms  | ~55 ms      |
| Memory, idle      | 45 MB   | 53 MB       |
| Memory, peak load | 52 MB   | 91 MB       |

Run it yourself: `bun scripts/footprint.ts dist/wingpost` (memory is RSS from `/proc`).

## Run it

Wingpost runs as one Docker image. Podman runs the same image with the same commands (`podman` for `docker`).

```sh
docker run -d --name wingpost --restart unless-stopped \
  -p 8080:8080 -v wingpost:/data -e WINGPOST_URL=https://post.example.com \
  ghcr.io/dinwwwh/wingpost:latest
docker exec -it wingpost wingpost access-code --scope full   # prints a one-time code, enter it in the browser
```

Or with Compose: edit `WINGPOST_URL` in [`compose.yaml`](compose.yaml), then `docker compose up -d`.

The image (`Dockerfile`) is the `--aot` binary on distroless: no shell, runs as a non-root user, about 47 MB to download. Data lives in the `/data` volume. Each GitHub release publishes `ghcr.io/dinwwwh/wingpost:<version>` and `:latest` for `linux/amd64` and `linux/arm64` (`.github/workflows/release.yml`). While the repository is private, run `docker login ghcr.io` first.

To update, pull the new image and start the container again (`docker compose pull && docker compose up -d`, or `docker pull` then `docker rm -f wingpost` and your `docker run` again). The data volume stays, and the server backs up the database before it upgrades it.

Settings (flags after the image name, or environment variables):

- `--data` / `WINGPOST_DATA`: the only place Wingpost writes (`/data` in the image). Copy the folder and you have copied Wingpost.
- `--url` / `WINGPOST_URL`: the public URL, sub-paths work (`https://example.com/wingpost`). Every callback URL and link is built from it, never from the Host header.
- `--port` / `WINGPOST_PORT` (8080) and `--host` / `WINGPOST_HOST` (0.0.0.0).

There are no passwords. `access-code` makes a 6-character code that works once for 10 minutes and signs in one session with the access you pick: `read` (look only), `draft` (also write drafts), `write` (also schedule, publish and reply) or `full` (also settings, channels, sessions and backups). MCP tokens use the same levels, and no session can make a token above its own. Manage sessions in Settings › Access, or `docker exec -it wingpost wingpost sessions` / `reset-access`.

Other commands run the same way: `docker exec -it wingpost wingpost backup`, `export [file.tar]`, `version`, `help`. Restore needs the server stopped, so it runs in a one-off container on the same volume:

```sh
docker stop wingpost
docker run --rm -v wingpost:/data ghcr.io/dinwwwh/wingpost:latest restore /data/backups/<file>.tar
docker start wingpost
```

## The data folder

| Path              | What                                                                    |
| ----------------- | ----------------------------------------------------------------------- |
| `wingpost.sqlite` | Posts, channels, sessions, settings, job queue, activity log            |
| `secret.key`      | Encrypts platform keys and tokens (AES-256-GCM)                         |
| `media/`          | Uploaded images and videos                                              |
| `backups/`        | Nightly (kept 14) and manual backups, plus a copy before each migration |
| `logs/`           | Server log                                                              |

Secrets are write-only: once saved, keys, tokens and passwords can be replaced but never read back, by any session or token, in the UI, the API or MCP.

The activity log (Settings › Activity) records who did what in plain words and keeps 90 days.

## Develop

```sh
bun install
bun run dev          # http://localhost:8080, data in ./.data
bun run test         # end-to-end tests: real server, temp data folders, mocked platform APIs
bun run typecheck
bun run build        # dist/wingpost (bun build --compile)
BUN_CANARY=/path/to/bun-canary bun run build:aot   # --aot build
bun run test:bin     # the same tests against the compiled binary
```

CI (`.github/workflows/ci.yml`) runs typecheck and the e2e suite on every PR and push to `main`, then builds the `--aot` binary, runs the suite against it and checks that the Docker image starts. To release, bump `version` in `package.json` and `src/brand.ts`, then publish a GitHub release tagged `v<version>`.

Only end-to-end tests: each test starts the real server (or binary) on a temp folder and drives it over HTTP, oRPC, MCP, the CLI or Chromium (Playwright). Only the X, Facebook, Bluesky and push services are mocked (`tests/upstream.ts`).

## Layout

- `src/core`: the app-agnostic shell: instance (one data folder), auth provider, access codes, sessions, tokens, secrets, jobs, backups, audit log, oRPC server.
- `src/app`: Wingpost itself: platforms (`src/app/platforms`), services, router, HTTP routes, migrations.
- `src/web`: React + TanStack Query + UI SDK. Styles come from the design canvas (`styles.css`, copied verbatim) plus `app.css`.

Multi-tenant editions swap only the `AuthProvider` (see `tests/multi-tenant-server.ts`, which runs two isolated tenants in one process).
