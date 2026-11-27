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

Wingpost runs as one container image, with Docker or Podman:

```sh
docker run -d --name wingpost --restart unless-stopped -p 8080:8080 -v wingpost:/data \
  ghcr.io/dinwwwh/wingpost:0.1.0
docker exec -it wingpost wingpost access-code --scope full   # prints a one-time code, enter it in the browser
```

```sh
podman run -d --name wingpost --restart unless-stopped -p 8080:8080 -v wingpost:/data \
  ghcr.io/dinwwwh/wingpost:0.1.0
podman exec -it wingpost wingpost access-code --scope full
```

Or with Compose: `docker compose up -d` or `podman compose up -d` with [`compose.yaml`](compose.yaml).

To come back after a crash or a reboot:

- Docker: `--restart unless-stopped` does it, as long as Docker starts on boot (`sudo systemctl enable docker`).
- Podman: `--restart` alone doesn't survive a reboot. Turn on the service that restarts those containers: `sudo systemctl enable podman-restart` (rootless: `systemctl --user enable podman-restart` and `loginctl enable-linger $USER`). Or use a Quadlet `.container` file.

The image has a health check (`wingpost health`) and stops cleanly (posts being sent finish first). The database is written with full sync, so a power cut can't lose a post that was marked as sent. Other OCI runtimes (nerdctl, OrbStack, Colima, Rancher Desktop) run it the same way.

After the first sign-in, Wingpost asks you to confirm its public URL (prefilled from the address in your browser). Callback URLs and links are built from it, never from the Host header. Change it later in Settings, or on the server with `docker exec wingpost wingpost url https://post.example.com/wingpost` (sub-paths work; use this when a proxy serves Wingpost under one).

The image (`Dockerfile`) is the `--aot` binary on distroless: no shell, runs as a non-root user, about 47 MB to download. Everything lives in the `/data` volume: copy it and you have copied Wingpost. Each GitHub release publishes `ghcr.io/dinwwwh/wingpost:<version>` and `:latest` for `linux/amd64` and `linux/arm64` (`.github/workflows/release.yml`). While the repository is private, run `docker login ghcr.io` first.

There are no settings to pass: no environment variables, and no flags beyond `--data`, `--port` and `--host` for running from source.

There are no passwords. `access-code` makes a 6-character code that works once for 10 minutes and signs in one session with the access you pick: `read` (look only), `draft` (also write drafts), `write` (also schedule, publish and reply) or `full` (also settings, channels, sessions and backups). MCP tokens use the same levels, and no session can make a token above its own. Manage sessions in Settings › Access, or `docker exec -it wingpost wingpost sessions` / `reset-access`.

Other commands run the same way: `docker exec -it wingpost wingpost backup`, `export [file.tar]`, `version`, `help` (`podman exec` with Podman).

## Back up

Set S3-compatible storage (AWS S3, Cloudflare R2, Backblaze B2, MinIO) in Settings › Backups. Wingpost then backs up on the schedule you pick (every day by default, keeping the last 14) and when you click Back up now. Each backup is a tar of the database and media. Add an optional backup password to encrypt backups before they leave the server ([age](https://age-encryption.org) format, so `age -d` opens them too); without one, they rely on the storage provider's encryption. A failed backup shows in the app, is tried again every hour, and sends a notification.

Backups never hold `secret.key`, so saved keys can't be read from them. Restoring on the same server keeps working keys; on a new server, enter channel keys again.

Without storage, use Download backup (a plain `.tar`) or `docker exec wingpost wingpost backup /data/file.tar`.

To restore, stop the server and run the restore in a one-off container on the same volume. Settings › Backups shows this command for each backup:

```sh
docker stop wingpost && docker run --rm -it -v wingpost:/data ghcr.io/dinwwwh/wingpost:0.1.0 restore wingpost-20261127-030000.tar && docker start wingpost
```

On a new server, put the backup file in the current folder and run `docker run --rm -it -v wingpost:/data -v "$PWD":/in ghcr.io/dinwwwh/wingpost:0.1.0 restore /in/<file>`. It asks for the backup password if the backup has one. The database it replaces is kept in `backups/`.

## Upgrade

Pin a version tag (like `:0.1.0`, not `:latest`), so you choose when to upgrade and always know which version to go back to. To upgrade, change the tag and start the container again:

- Compose: change `image:` in `compose.yaml`, then `docker compose pull && docker compose up -d`.
- `docker run`: `docker pull ghcr.io/dinwwwh/wingpost:<new>`, `docker rm -f wingpost`, then your `docker run` with the new tag.

Podman is the same with `podman`. The data volume stays. Before the new version changes the database, it keeps a copy in `backups/`.

If the upgrade of the database fails, nothing is changed and the server stops with a message that names the version you had. Start that version again (the same command with the old tag).

## Roll back

If the new version upgraded the database but you want the old one back, stop the server and run `rollback` with the old version. It puts back the copy made before the upgrade (changes made since then are lost) and keeps the replaced database in `backups/`:

```sh
docker stop wingpost && docker run --rm -it -v wingpost:/data ghcr.io/dinwwwh/wingpost:<old> rollback
```

Then start the old version as usual. An older version that finds a newer database refuses to start and prints this command.

## The data folder

| Path              | What                                                                   |
| ----------------- | ---------------------------------------------------------------------- |
| `wingpost.sqlite` | Posts, channels, sessions, settings, job queue, activity log           |
| `secret.key`      | Encrypts platform keys and tokens (AES-256-GCM)                        |
| `media/`          | Uploaded images and videos                                             |
| `backups/`        | The copy of the database made before the last upgrade (for `rollback`) |
| `logs/`           | Server log                                                             |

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
