# On your server

[Signing in](#signing-in) · [On the internet](#put-it-on-the-internet) · [The image](#the-image) · [Back up](#back-up) · [Restore](#restore) · [Upgrade](#upgrade) · [Roll back](#roll-back) · [The data folder](#the-data-folder)

- The image is `ghcr.io/dinwwwh/wingpost`, on GitHub's registry, not Docker Hub. While it is private, run `docker login ghcr.io` first.
- In `docker exec … wingpost wingpost …`, the first `wingpost` is the container and the second is the command in it. `docker exec -it wingpost wingpost help` lists the others.
- Wingpost comes back after a crash or a reboot, as long as Docker starts on boot (`sudo systemctl enable docker`).
- On a Mac or a Windows PC, turn on “Start Docker Desktop when you sign in” in its settings. While the computer sleeps nothing goes out: posts up to a day late follow once it wakes.
- Keep `/data` on the server's own disk, not on a network share (SMB, NFS): many of those cannot lock files, which damages a database. To have your data on a NAS, [back up](#back-up) to it.
- Wingpost cannot tell you that the server itself is off. To hear of that, have an uptime monitor on another machine, such as Uptime Kuma, look at `/healthz` on Wingpost's address: it answers `ok`.
- `--stop-timeout 60` lets a post being sent finish when the container stops.
- There is nothing to configure: no environment variables, no config file.

## Signing in

There are no passwords. A code works once, for 10 minutes, and signs in one browser with the access you pick. `docker exec -it wingpost wingpost access-code --scope full` makes one; so does a device signed in with Full access, in Settings › Access, with a QR code to scan with your phone:

| Access  | Can                                                        |
| ------- | ---------------------------------------------------------- |
| `read`  | Look only                                                  |
| `draft` | Also write posts and replies for you to send               |
| `write` | Also schedule, publish and reply                           |
| `full`  | Also change channels, sessions, backups and other settings |

AI assistants get the same levels, and a session can never give more access than it has. Claude, ChatGPT, Claude Code and Codex need no token: they open Wingpost, where you pick what they can do. (Claude Code does so only over https or on localhost.) Settings › MCP shows how to connect each. X [does not allow](https://help.x.com/en/rules-and-policies/x-automation) AI to reply to people by itself: there, let it draft replies, and send them yourself.

**No terminal**, only a screen for Docker, such as Portainer? The image has no shell, so give the console this command itself: `wingpost access-code --scope full`. In Portainer that is Console, then Use custom command. It stays open until you have signed in.

See and end sessions in Settings › Access, or with `docker exec -it wingpost wingpost sessions` and `reset-access`.

## Put it on the internet

Links and sign-in callbacks are built from Wingpost's public URL. Change it in Settings › General, or with `docker exec wingpost wingpost url https://post.example.com`.

- **https at home**, without opening your router: with [Tailscale](https://tailscale.com) on the server, `tailscale serve --bg 8080` gives Wingpost an https address for your own devices, and `tailscale funnel --bg 8080` one that anyone can open. A Cloudflare tunnel does the second too. Set the new address as the public URL.
- **Facebook, Instagram, Threads, LinkedIn and YouTube** send you back only to an https address once you signed in there. Without one, Wingpost has you paste the address of the page you end at.
- **Instagram and Threads** download your photos and videos, from Wingpost when its public URL is one the internet can reach. For a server at home or behind a VPN, save [backup storage](#back-up) that is on the internet: they get a copy there, which is deleted after 6 hours. The same when they cannot download from a public address after all, as a firewall or a sign-in page is in the way. Videos can go to Instagram without any of it.
- **Notifications** on your phone or computer work only over https. Without it, have them sent to ntfy, Gotify, Apprise, Discord, Slack, Mattermost or Rocket.Chat in Settings › Notifications. There you also pick what each tells you: only what goes wrong, replies and how your week went too, or also each published post, with its links.
- **Behind a proxy**, let uploads of 50 MB through (larger files go up in pieces): nginx stops them at 1 MB unless you set `client_max_body_size 50m`.
- **Behind Cloudflare** (a tunnel too), turn off Block AI bots if you connect Claude or ChatGPT, and Bot Fight Mode if Instagram or Threads cannot download your files.
- **With a sign-in page in front**, such as Cloudflare Access, let `/media/`, `/assets/`, `/mcp`, `/api/upload/`, `/oauth/` and `/.well-known/` past it. Wingpost checks who is asking there itself. For your links page, also `/links`, to count clicks on the links in your posts, `/go/`, and for your posts in a calendar app, `/calendar/`. For links you send to others, also `/p/`, `/c/`, `/u/`, `/api/media`, `/api/rpc/media/pass`, `/api/rpc/posts/shared`, `/api/rpc/posts/remark`, `/api/rpc/analytics/shared`, `/api/rpc/channels/invited`, `/api/rpc/channels/invitedAll`, `/api/rpc/channels/connectInvited` and `/api/rpc/channels/pasteInvited`, and for your calendar app, `/calendar/`.
- **Under a path**, such as `https://example.com/wingpost`, set that whole address and have the proxy pass the path on unchanged.

## The image

It holds only the Wingpost binary and the C library it links: no shell, no package manager. It runs as a non-root user and writes only to `/data`, so `--read-only` works too. It has a health check (`wingpost health`). Each [release](https://github.com/dinwwwh/wingpost/releases) publishes `:<version>` and `:latest` for `linux/amd64` and `linux/arm64`.

To build it yourself, from a clone:

```sh
bun install
bun run build   # on Linux. On a Mac: bun run build --no-aot --target=bun-linux-arm64 (bun-linux-x64 on Intel)
docker build -t wingpost:dev .
```

Then use `wingpost:dev` in place of `ghcr.io/dinwwwh/wingpost:<version>` in the commands here. The `--aot` build works only on the kind of machine it was built on; releases use it, as it starts faster and uses less memory.

## Back up

In Settings › Backup, add S3-compatible storage: AWS S3, Cloudflare R2, Backblaze B2, or your own MinIO, Garage or SeaweedFS. Wingpost then backs up every day and keeps the last 14 (change both there), or when you click Back up now.

- A backup holds everything, saved channel keys and tokens included, so a restore works at once on any server. Only X may ask you to reconnect: it accepts each sign-in's renewal just once.
- Photos and videos are sent once, to `media/` beside the backups, and stay there for as long as a kept backup needs them. Do not delete them by hand.
- With a backup password, backups are encrypted before they leave the server, in the [age](https://age-encryption.org) format (`age -d` opens them too).
- A failed backup shows in the app, sends a notification (again each week while it keeps failing) and is tried again every hour.
- The database is checked before each backup. A damaged one is not backed up, so your good backups stay.
- Once a week the newest backup is fetched and opened, to see that it can be restored: its database is whole, and the photos and videos it needs are there. Settings › Backup says when, and your phone tells you if it is not so.
- To move to another bucket or folder, change it there: the next backup sends everything again.
- Leave Region empty to have it worked out. Your own server may want the one in its settings (`garage` on Garage).
- Add a rule to the bucket that removes incomplete multipart uploads after a day: a backup cut off halfway can leave parts behind.

No storage? Use Download backup, or `docker exec wingpost wingpost backup /data/file.tar`. That one file holds the photos and videos too.

## Restore

Click Restore next to a backup in Settings › Backup (Full access only). Wingpost checks it and restarts with it in place.

- The queue starts paused. Posts that went out since that backup are marked as published, so none goes out twice.
- On a new server, Wingpost looks for them on their platforms once you resume the queue. Where a platform cannot say, it asks you.
- Moving to a new server? Stop the old one first, or both send your posts.
- You stay signed in, and sessions, tokens and links you ended stay ended.
- The database it replaces is kept in `backups/`. On the same server, your Inbox, the final text of those posts, your channels' sign-ins and your notifications come from it.

A file you downloaded, or took from the storage, goes in with Restore a file on the same page. That is also the way to move: start Wingpost on the new server as in [Run it](../README.md#run-it), sign in, and restore the file there.

Or from the command line, with the server stopped. This also takes files over 8 GB:

```sh
docker stop wingpost; docker run --rm -it -v wingpost:/data ghcr.io/dinwwwh/wingpost:0.1.0 restore wingpost-20261127-030000.tar; docker start wingpost
docker stop wingpost; docker run --rm -it -v wingpost:/data -v "${PWD}:/in" ghcr.io/dinwwwh/wingpost:0.1.0 restore /in/<file>; docker start wingpost
```

The first takes a backup from the storage, the second a file in the current folder (one that every user can open, such as `/tmp`, not `/root`). It asks for the backup password if there is one, and gets the photos and videos from the storage the backup came from.

## Upgrade

Wingpost asks GitHub once a day for a newer version. When one is out, Settings › Backup says so and you get one notification. You can turn this off there.

Pin a version tag (like `:0.1.0`, not `:latest`), so you choose when to upgrade and always know which version to go back to. To upgrade, change the tag and start the container again:

- Compose: change `image:` in `compose.yaml`, then `docker compose pull; docker compose up -d`.
- `docker run`: `docker stop wingpost; docker rm wingpost` (not `rm -f`, which cuts off a post being sent), then your `docker run` with the new tag.

The data volume stays. Before the new version changes the database, it keeps a copy in `backups/`.

If the upgrade of the database fails, nothing is changed and the server stops with a message that names the version you had. Start that version again (the same command with the old tag).

## Roll back

If the new version upgraded the database but you want the old one back, stop the server and run `rollback` with the old version. It puts back the copy made before the upgrade and keeps the replaced database in `backups/`. Changes made since then are lost, but posts that went out are marked as published, and who can sign in stays as it is now. The queue starts paused:

```sh
docker stop wingpost; docker run --rm -it -v wingpost:/data ghcr.io/dinwwwh/wingpost:<old> rollback
```

Then start the old version as usual. An older version that finds a newer database refuses to start and prints this command.

## The data folder

| Path              | What                                                                   |
| ----------------- | ---------------------------------------------------------------------- |
| `wingpost.sqlite` | Posts, channels, sessions, settings, job queue, activity log           |
| `media/`          | Uploaded images and videos, and small pictures of them for the app     |
| `backups/`        | The copy of the database made before the last upgrade (for `rollback`) |
| `logs/`           | Server log (at 10 MB it moves to `wingpost.log.1`)                     |
| `wingpost.lock`   | Marks the folder as in use, so two servers never share it              |

Secrets are write-only: once saved, keys, tokens and passwords can be replaced but never read back, by any session or token, in the UI, the API or MCP. They are stored as plain values in the database, which only the folder's owner can read (the folder is `0700`, the database `0600`); protect copies of the folder and backups the same way, or with a backup password.

The activity log (Settings › Activity) records who did what in plain words and keeps 90 days.

## How light it is

The `--aot` build is the one to run, alone or in the Docker image. Measured on Linux x64 (4 vCPU) with an empty data folder; load is 2,000 requests, 20 at a time, for the app, its assets and the post and channel lists:

|                   | `--aot` | `--no-aot` |
| ----------------- | ------- | ---------- |
| Binary            | 98 MB   | 178 MB     |
| First start       | ~80 ms  | ~140 ms    |
| Later starts      | ~45 ms  | ~110 ms    |
| Memory, idle      | 56 MB   | 74 MB      |
| Memory, peak load | 68 MB   | 114 MB     |

Run it yourself: `bun scripts/footprint.ts dist/wingpost` (memory is RSS from `/proc`). A server with 256 MB of memory and half a CPU is enough, also for 48-megapixel photos and encrypted backups.
