# Wingpost

Self-hosted social media scheduler. One Docker image, one data folder. Write a post once and publish it to **X, Facebook, Instagram, Threads, LinkedIn, YouTube, Bluesky, Mastodon, Pixelfed, PeerTube, Telegram, Discord, Slack, Matrix, Zalo, dev.to and Nostr**, and on **your own WordPress or Ghost website** and by **email with your own listmonk server or Buttondown**, with as many accounts on each as you like. Answer replies in one inbox, see what works in analytics, and let AI assistants help through a built-in MCP server.

No developer app of your own? X, Facebook, Instagram, Threads and LinkedIn also connect through [Zernio](https://zernio.com), a paid service with approved apps (2 accounts free), and TikTok, Pinterest, Google Business Profile and LinkedIn company pages connect only there: connect the accounts there and paste one Zernio API key. Each account there is then added with one press.

[Run it](#run-it) · [What works where](#what-works-where) · [What else it does](#what-else-it-does) · [On your server](#on-your-server) · [Back up](#back-up) · [Upgrade](#upgrade)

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
<p>Replies from X, Facebook, Instagram, Threads, YouTube, Bluesky, Mastodon, Pixelfed and Telegram in one list, next to the post they answer.</p>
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
<p>One Docker image (about 38 MB) using about 50 MB of memory. Backups go to your S3 and restore in one click.</p>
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

Prefer Compose? Use [`compose.yaml`](compose.yaml): `docker compose up -d`. [More about running it](#on-your-server): signing in, https, what the image holds.

## What works where

|                                  | X        | Facebook | Instagram | Threads  | LinkedIn | YouTube  | Bluesky         | Mastodon   | Pixelfed   | Telegram | Discord        |
| -------------------------------- | -------- | -------- | --------- | -------- | -------- | -------- | --------------- | ---------- | ---------- | -------- | -------------- |
| To connect it, you need          | an app ⁴ | an app ⁴ | an app ⁴  | an app ⁴ | an app ⁴ | an app ⁴ | an app password | to sign in | to sign in | a bot    | a webhook link |
| Threads                          | ✓        | ✓ ¹      |           | ✓        | ✓ ¹      |          | ✓               | ✓          |            |          | ✓              |
| Polls                            | ✓        |          | ✓ ²       | ✓        | ✓        |          |                 | ✓          |            | ✓        | ✓              |
| Stories                          |          | ✓        | ✓         |          |          |          |                 |            |            |          |                |
| Replies in the inbox             | ✓        | ✓        | ✓         | ✓        |          | ✓        | ✓               | ✓          | ✓          | ✓        |                |
| Analytics                        | ✓        | ✓        | ✓         | ✓        | ✓ ⁵      | ✓        | ✓               | ✓          | ✓          |          |                |
| Reposting a post later           | ✓        |          |           | ✓        | ✓        |          | ✓               | ✓          | ✓          |          |                |
| Pinning a post once it is out    |          |          |           |          |          |          | ✓               | ✓          |            | ✓        |                |
| Follower count                   | ✓        | ✓        | ✓         | ✓        |          | ✓        | ✓               | ✓          | ✓          | ✓        |                |
| Fix the text of a sent post      |          | ✓        |           |          | ✓        | ✓        | ✓ ³             | ✓          | ✓          | ✓        | ✓              |
| Deleting a post deletes it there | ✓        | ✓        | ✓ ²       | ✓        | ✓        | ✓        | ✓               | ✓          | ✓          | ✓        | ✓              |

¹ The later parts are comments. ² When connected through Facebook. ³ In its first 5 minutes. ⁴ Your own, made on the platform's site in a few minutes: Wingpost shows each step and gives you what to paste. None is reviewed. X charges for each post, and YouTube takes 100 videos a day, which you share with nobody. With a [Zernio](https://zernio.com) key, the first five need no app; it passes on what X charges. ⁵ Likes only.

**TikTok, Pinterest and Google Business Profile** work through Zernio (more below).

**PeerTube** gets your videos on any server (version 7 or newer), with their cover and subtitles. Its comments come to the inbox, its views and likes to Analytics, and you can change and delete videos from here. You sign in with your password, which is used once and not kept.

**WordPress**: a post also goes on your own website, as an article. The first line is its title, the first photo goes on top, and what you write in Markdown looks as it should: headings, lists, quotes, links, tables and pictures by their address. Comments come to the inbox, also those that wait for your approval, and you can approve and answer them there. It takes an app password from your profile, and no plugin. To tell your other channels of each article with its link, follow your website under Settings › Planning.

**Ghost** gets articles the same way, with the Admin API key of a custom integration. One can also be emailed to your subscribers as a newsletter. Your answers to comments show under the name of the website's owner, who becomes a member of it for that. Comments need Ghost 6.

**dev.to** gets articles too, with an API key. When the same post goes on your WordPress or Ghost website, the article on dev.to names that page as the original, so search engines send people to yours. Photos are shown from your server, so it needs a public address and the photos must stay in your library. Comments come to the inbox, but dev.to lets no app answer them. Deleting a post makes a draft of the article there.

**Nostr** gets your notes with photos, videos and threads, sent to the relays your account names (or the usual ones). Answers come to the inbox, likes and reposts to Analytics. It takes your private key, which is the account itself: it signs each note here and is never sent anywhere, but it cannot be changed or revoked, so set a backup password. Photos and videos go on a media server (Blossom): your own, or Primal's.

**listmonk**, the newsletter server you run yourself, emails a post to your subscribers: the first line is the subject, and Markdown, photos and buttons look as they should. How many opened it and followed its links shows in Analytics. It takes an API user and its token, and one channel is for one list. An email cannot be taken back, so deleting the post leaves it with your readers. When the list is open to anyone and listmonk keeps an archive, your other channels can link to the page of the email there.

**Buttondown** does the same for a newsletter there, also on its free plan, and needs no server: copy its API key. Hashtags at the end of the post are left out of the email. Each newsletter is a channel of its own.

**Slack** channels get your posts through a free app of your own, made from a link with everything filled in: text of up to 10,000 characters with its formatting, photos, videos and threads. You can change, pin and delete them from here.

**Matrix** rooms get your text with its formatting, photos, videos and threads, from your own account on any server. What people write back comes to the inbox, and you can like and answer it. It takes your Matrix name and password; the password is used once and not kept. Encrypted rooms do not work.

**Zalo** groups get your text, photos and videos through a free bot of your own. Zalo lets no bot change or delete a message.

**Anywhere else** (or on these three without Zernio), add a Reminder channel: at the time of a post your phone gets a notification, with the text and files ready to share there yourself, now or tomorrow. Tell your AI assistant that you did, and it ticks the post off. Or let a flow of your own in n8n, Zapier or Make post it: add a Webhook channel, and at the time of a post your flow gets the text and links to the files.

A "link in bio" page comes with it, for Instagram and TikTok, where links in the text cannot be pressed: your links, and your posts there, each leading to its own. Turn it on in Settings › General. Analytics says how often it was opened, and which links people pressed.

<details>
<summary><b>Good to know</b>: YouTube, TikTok, Pinterest, Google, Zalo, LinkedIn through Zernio</summary>

- YouTube and PeerTube: the first line of a post is the title of the video, and the rest its description. A video can go on a playlist, and be unlisted or private. On YouTube it gets the category of your newest video.
- TikTok takes a video, or up to 35 photos with a text of up to 4,000 characters, whose first line is their title. Pick a song from its charts, or photos get one of TikTok's choice. It has the inbox and analytics, and its labels for paid posts and for videos made with AI. Comments can be turned off. For any other sound, pick “Finish it in the TikTok app”: at its time the post waits in your TikTok inbox, and your phone tells you. It lets no app delete or change a post.
- Pinterest takes one photo or video. The first line is the title of the pin, a click on it leads to the first link in the text, and you pick the board. It has analytics, but no inbox.
- Google Business Profile takes a text with a photo or without, for people who find your business in Search and Maps. The first link in the text becomes a button: "Learn more", or Book, Order online, Shop or Sign up. It can also call you. A post can be an event with its days, or an offer with a code and terms. Reviews come to the inbox, with their stars, and you answer them there. It takes no videos and gives no numbers for a single post, only for the business. Google may look at a post for a day or two before it shows it, and may refuse a text with a phone number in it.
- Zalo: a free bot can be in three groups and send 3,000 messages a month. Each photo or video is a message, and a text has up to 2,000 characters. Write a message in the group that names the bot, and Wingpost finds the group.
- Through Zernio, LinkedIn also has the inbox and all its numbers. Not possible there: polls and later reposts on Threads and LinkedIn, and deleting Instagram posts.

</details>

## What else it does

Press one to read more.

<details>
<summary><b>Writing</b>: saved texts, mentions, links, videos and PDFs made to fit, quotes</summary>

- Each post of a thread can have photos and videos of its own, except where the later ones are comments. A channel can go without the thread: a thread on X, one longer post on LinkedIn.
- Your usual hashtags and links are one click away, for AI assistants too. A bookmark starts a post from any page you read.
- Mention someone by a short name: say once who @Bun is on each platform, and each channel gets the right one. On LinkedIn a company is tagged that way. On Bluesky and Mastodon, people are found as you type.
- Your logo in a corner of every photo of a post, in one go (once you have added it in Settings › General).
- Others have the photos? Send staff or a client a link: they add photos and videos from their phone, without a sign-in, and your phone tells you (in Media, "Get files from others").
- Drag a picture in from another page, or paste a link to it. Links from Google Drive, Google Photos, Dropbox, Giphy, Nextcloud and Immich work too.
- Pressed Publish now too soon? You have five seconds to undo it.
- A post that links to a page still to come (an article due at the same minute) waits for it, up to 10 minutes.
- A video can be up to 8 GB, with a cover of your own.
- For people who cannot see or hear: photos go out with their alt text wherever the platform takes one (not on Telegram, Zalo or a LinkedIn carousel), and the file keeps it for the next post. Videos take subtitles from an .srt or .vtt file to X, Facebook, YouTube, Bluesky and, in English, LinkedIn. Letters drawn like 𝗯𝗼𝗹𝗱, which a screen reader leaves out, become plain ones in one press.
- A video too large for a channel, or in a format it refuses, gets a copy that fits in one press. You can also cut a video, or split one too long for a story. Your browser does this, so Wingpost has to be open over https.
- Other files are turned into what the channels take: a PDF into photos or a LinkedIn carousel, HEIC into JPEG, SVG into PNG, MKV and TS into MP4, a GIF into a video where it has to be one, and a voice memo or an MP3 into a video with its picture or sound wave.
- The place a phone writes into each photo and video is taken out. So are the seconds of video that Android can hide behind a photo.
- Quote one of your posts, also before it is out: each channel gets the link of the post there. An article on your website or a video on YouTube gives its link to every other channel, at the same minute if you like.

</details>

<details>
<summary><b>Planning</b>: posting times, repeats, spreadsheets, your blog as a source, a plan on paper</summary>

- Posting times on every day or on those you pick, for any post or kept for a label, such as Mondays at 9:00 for “Tips”. For readers far away, a channel's posting times can be on their clock: 9:00 in New York stays 9:00 there, also when their clocks change. Next to them, and where a post gets its time, you see at which hours each channel's posts did best, or, while too few are out to tell, when most of your Instagram followers are online. A post for several channels can go out on each at its own next time.
- A post can go first in the queue, and the others each move to the next time.
- A post can repeat every day, week or month, or go back into the queue, so your best ones take turns. Give it several wordings, and each time says the next.
- The photo or video of a post can follow as a story on Instagram and Facebook, at once or up to a week later, to remind people.
- A post can delete itself a day to 30 days after it is out, when an offer ends. Where a channel lets no app do that, you are told.
- A large video goes up to three hours early to YouTube, PeerTube, X, Instagram, Threads, LinkedIn and Zernio, unseen until its post is due. So it is out on time, and you hear early of one they cannot use.
- A plan in a spreadsheet becomes drafts in one paste, pictures included, also from a file made for or by another scheduler (Agorapulse, Buffer, GoHighLevel, Hootsuite, Metricool, Publer). A batch of photos and videos becomes a draft for each.
- Each new article on your blog, episode of your podcast, video on your YouTube channel or release of your GitHub project becomes a draft, or goes out by itself. What you wrote on your own blog can also be copied whole to dev.to, Ghost or WordPress, or emailed with listmonk or Buttondown. dev.to, Ghost and Buttondown then name your page as the original (you can type its link for any article: “Link of the original”), so search engines send people to you.
- So does what you post in the app of Instagram, Facebook, Threads, Bluesky, Mastodon, Pixelfed, PeerTube or Telegram: your other channels can get it too, photos and videos included.
- A link or a date changed? Replace it in every post still to go out. A launch slips by a week? Find its posts by a word or a label, and move them all. A new channel can be added to the posts already scheduled.
- See how your Instagram or Pixelfed grid will look, and trade two posts' places.
- See your posts in Apple, Google or Outlook Calendar through a link.
- See public holidays, any other calendar and notes of your own (“Photo shoot”, “Winter sale” from Friday to Sunday) on the days you plan posts for. Your AI app reads them too.
- Print the Queue, save it as a PDF, or download it for a spreadsheet, with all the words of each post.

</details>

<details>
<summary><b>Answering</b>: photos in replies, likes, spam, saved answers</summary>

- Answer with words, and with a photo or a GIF where the channel takes one. Replies you write often are one click away.
- Photos, videos and GIFs people reply with show in your Inbox, and each reply has a link to it. (On X only the link, on Instagram neither.)
- Like a comment, or delete a reply you sent by mistake: on the platform too.
- Hide a comment, such as spam: on X, Facebook, Instagram, Threads, YouTube and Bluesky. Comments YouTube holds for your review come in hidden, for you to show or leave.
- Words you muted on Bluesky or filter on Mastodon, what Bluesky hides as spam, and people you blocked or restricted on Threads do not disturb you here either: those replies are under Done.
- Comments with a phone number, a link or words you pick can be hidden from other people by themselves (Facebook, Instagram, Threads, YouTube, Bluesky, X, and TikTok through Zernio). They still wait for you in the Inbox.
- Someone tags your Instagram account or Facebook Page in a post of theirs, such as a guest's photo? It is in your Inbox, with a link to answer it there. (Instagram accounts connected through Facebook.)
- Answered someone in the platform's own app? Your Inbox shows that too. (Not on Telegram, nor on X, where reading costs money.)
- A post got hundreds of comments? Open its conversations from the post, and mark them all as read at once.
- A post does well? Add a comment of yours under it, such as a link, on all its channels at once.
- On Instagram, Facebook and Threads, comments arrive from your last 100 posts. Threads does not say which post has a new one, so on an older post it can take a few hours.
- On Telegram, comments come from the channel’s discussion group, once the bot is an admin there too. In a group, answers to your posts come by themselves.

</details>

<details>
<summary><b>Looking back</b>: labels, where visitors come from, how your week went</summary>

- Give posts labels of your own, such as “Tips”, and see which subject people like most.
- See how long people usually wait for your answer to a comment.
- See who follows you on Instagram, Threads and TikTok (from 100 followers on): their countries, cities, ages and genders.
- For a business on Google: how often it was seen in Search and Maps, what people searched for, and how many called, asked for directions or opened the website.
- Analytics can be printed or saved as a PDF, downloaded for a spreadsheet, and made into a picture of your month or year to post. It can also count posts you made by hand or before Wingpost: add them there with one button (not on LinkedIn, Telegram or Discord). Open a post to see how it did on each channel: for a Reel or a Facebook video also how long people watched it.
- Links to your website say which channel they are on (`utm_source`), so your visitor numbers can show where people come from.
- At the end of each week, a notification says how your posts did, and what is planned for the next.
- The views, shares and replies of an Instagram story are kept when Instagram drops them after a day.

</details>

<details>
<summary><b>AI assistants</b>: ready-made asks, your posts in the chat, your way of writing</summary>

- Ready-made asks get you started, such as “Plan my week”, “Plan a launch” or “A week of posts from one article”, or “Connect an account”, which takes you through every step on Instagram or X.
- Say once how to write for you, and each of them keeps to it. When one rewrites your draft, your own words are a click away.
- Claude and ChatGPT can show your posts right in the chat, as they will look on each channel.
- A photo you attach in ChatGPT goes to your library. Claude gives you a page to add yours, with no sign-in.
- Your own scripts can use it too: one `curl` makes a post (Settings › MCP).

</details>

<details>
<summary><b>For several brands or clients</b>: a group each, a plan to look over, a report</summary>

- Put the channels of each in a group. A post goes to all of them in one click, and the Calendar, Queue, Inbox and Analytics show one group at a time.
- Say how to write for each group, and the AI assistants you connect keep to it: one voice per brand. An assistant can also be for one group only: then it cannot see or post on the accounts of another.
- Share what is planned for a group with one link. It shows every post to come there, without signing in, and they answer under each: it looks good, or what to change, with their name if they like. One click then schedules the drafts they liked, or it happens by itself, if you turn that on. The Queue says who has not answered yet, and your phone tells you the day before of a draft that is still one. A single post can be shared too.
- The accounts are theirs? Send them one link for all in the group, or one for a single account: they sign in on their own device, and you never see their password.
- Share the Analytics of a group, or of every channel (for a sponsor, say), with one link: they see how posts did, for any days they pick, without signing in. Write a few words above them, or let your assistant do it: what went well, and why. The numbers from X are those you last looked at, as X charges for reading them. Or print them, or save them as a PDF.
- These pages have your name and logo at the top, not Wingpost's (Settings › General).
- A new post starts with the channels of your last one, not of everyone. One that would go to the channels of two groups says so, and your phone tells you when the queue of one is empty.

</details>

<details>
<summary><b>For one platform or a few</b>: collaborators, who can reply, warnings, formatting, buttons</summary>

- Instagram: collaborators, tagged people, trial reels, reels kept off your grid, songs, the text of a story shown on it, and comments turned off.
- X, Threads and Bluesky: who can reply. What you chose on Bluesky for all your posts, quotes too, counts here as well.
- Instagram and Pixelfed: a post of only words, as a picture on a background you pick.
- Facebook and Instagram: where your shop is, on every post, from the address of your Facebook Page (Settings › Channels; an Instagram account connected through Facebook).
- Threads: a topic, and up to 10,000 characters where a post has words only: the rest of the text opens with a press.
- Facebook: a short text on a coloured background.
- Pinterest: the board. YouTube and PeerTube: a playlist. WordPress: the category. Ghost: also email the article as a newsletter. Google: what the button says.
- YouTube, PeerTube, Mastodon, Pixelfed, LinkedIn and Ghost: who can see it, such as only your followers, or the members of your website.
- Mastodon, Pixelfed, PeerTube, Threads, Telegram and Discord: content warnings.
- X, Bluesky, Mastodon, Pixelfed, PeerTube, Threads, Telegram and Discord: photos and videos marked as sensitive.
- Telegram: a channel, a group, or one topic of a group, and the text above the photos if you like. A text can have 32,768 characters; over 4,096, readers need an app from June 2026 or later.
- Telegram, Discord, Slack, Matrix, WordPress, Ghost, dev.to, listmonk and Buttondown: bold, italics, quotes, `code` and links behind words (also from text you paste). Telegram, Discord, WordPress, Ghost, dev.to, listmonk and Buttondown: buttons with a link (“Shop now”) under the post.
- Discord: `@everyone` notifies the server when you say so, and `<@&ROLE_ID>` a role.
- Telegram and Discord: a post that arrives without a sound. YouTube: a video your subscribers get no notification of.
- Telegram, Discord, Slack, Bluesky, LinkedIn and Facebook: links without a preview.
- Bluesky: the fuller card for articles on blogs it knows, such as Leaflet or WordPress with its plugin.
- Quotes: any post on Bluesky and Mastodon, on Threads without a photo, and your own posts on LinkedIn.
- The “made with AI” and “paid partnership” labels, where there are any.
- An account on GoToSocial, Akkoma, Sharkey or Iceshrimp connects as a Mastodon one.

</details>

## Coming from Buffer

Make an API key in Buffer (Settings › API), then press **Bring in what waits in Buffer** in Queue › Add from a spreadsheet. Its scheduled posts and drafts become drafts here, with their dates, channels, threads, pictures, videos, labels and first comments. The key is used once and not kept. Connect your channels here first, and take the posts out of Buffer before you schedule the drafts, or they go out twice.

## Coming from Postiz

The posts that wait there become drafts here, with their dates, channels, pictures and labels. Get them with your API key (Settings › Developers › Public API in Postiz):

```sh
curl -o postiz.json -H "Authorization: YOUR_API_KEY" "https://YOUR-POSTIZ/api/public/v1/posts?startDate=2026-01-01&endDate=2030-01-01&includeAttachments=true"
```

(In PowerShell on Windows, write `curl.exe`.) Then open `postiz.json` in Queue › Add from a spreadsheet. Pictures need Postiz 2.31 or later, on an address the internet can reach; you can also go on without them. Of a thread, Postiz gives only the first post. Connect your channels here first, and stop Postiz before you schedule the drafts, or they go out twice.

## When something goes wrong

- A channel that fails holds up no other. Trouble that passes, such as a platform that is down or a rate limit, is tried again by itself.
- For anything else, the post says why and what to do, and your phone tells you (or an app such as ntfy, Gotify or Discord).
- The posts of the next day are checked every hour. One that will not go out, because an account was turned off, now takes less, or has no X credits left, says so before it is due, and your phone tells you.
- A post is out, but not everyone can see it? Your phone tells you when moderators on Bluesky or Mastodon hold your account or a photo back, or when a song in your video closes it to some countries on YouTube, Instagram or Facebook.
- Nothing goes out twice on a guess. When a platform never answers, Wingpost looks for the post there. Where it cannot tell, it asks you.
- If the server was off, posts up to a day late go out when it is back. Later ones wait for you, and reposts that late are left out.
- Still stuck? [Tell us](https://github.com/dinwwwh/wingpost/issues/new?template=problem.yml), with the last lines of `docker logs --tail 50 wingpost`.

## On your server

- The image is `ghcr.io/dinwwwh/wingpost`, on GitHub's registry, not Docker Hub. While it is private, run `docker login ghcr.io` first.
- In `docker exec … wingpost wingpost …`, the first `wingpost` is the container and the second is the command in it. `docker exec -it wingpost wingpost help` lists the others.
- Wingpost comes back after a crash or a reboot, as long as Docker starts on boot (`sudo systemctl enable docker`).
- On a Mac or a Windows PC, turn on “Start Docker Desktop when you sign in” in its settings. While the computer sleeps nothing goes out: posts up to a day late follow once it wakes.
- Keep `/data` on the server's own disk, not on a network share (SMB, NFS): many of those cannot lock files, which damages a database. To have your data on a NAS, [back up](#back-up) to it.
- Wingpost cannot tell you that the server itself is off. To hear of that, have an uptime monitor on another machine, such as Uptime Kuma, look at `/healthz` on Wingpost's address: it answers `ok`.
- `--stop-timeout 60` lets a post being sent finish when the container stops.
- There is nothing to configure: no environment variables, no config file.

### Signing in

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

### Put it on the internet

Links and sign-in callbacks are built from Wingpost's public URL. Change it in Settings › General, or with `docker exec wingpost wingpost url https://post.example.com`.

- **https at home**, without opening your router: with [Tailscale](https://tailscale.com) on the server, `tailscale serve --bg 8080` gives Wingpost an https address for your own devices, and `tailscale funnel --bg 8080` one that anyone can open. A Cloudflare tunnel does the second too. Set the new address as the public URL.
- **Facebook, Instagram, Threads, LinkedIn and YouTube** send you back only to an https address once you signed in there. Without one, Wingpost has you paste the address of the page you end at.
- **Instagram and Threads** download your photos and videos, from Wingpost when its public URL is one the internet can reach. For a server at home or behind a VPN, save [backup storage](#back-up) that is on the internet: they get a copy there, which is deleted after 6 hours. The same when they cannot download from a public address after all, as a firewall or a sign-in page is in the way. Videos can go to Instagram without any of it.
- **Notifications** on your phone or computer work only over https. Without it, have them sent to ntfy, Gotify, Apprise, Discord, Slack, Mattermost or Rocket.Chat in Settings › Notifications. There you also pick what each tells you: only what goes wrong, replies and how your week went too, or also each published post, with its links.
- **Behind a proxy**, let uploads of 50 MB through (larger files go up in pieces): nginx stops them at 1 MB unless you set `client_max_body_size 50m`.
- **Behind Cloudflare** (a tunnel too), turn off Block AI bots if you connect Claude or ChatGPT, and Bot Fight Mode if Instagram or Threads cannot download your files.
- **With a sign-in page in front**, such as Cloudflare Access, let `/media/`, `/assets/`, `/mcp`, `/api/upload/`, `/oauth/` and `/.well-known/` past it. Wingpost checks who is asking there itself. For your links page, also `/links`. For links you send to others, also `/p/`, `/c/`, `/u/`, `/api/media`, `/api/rpc/media/pass`, `/api/rpc/posts/shared`, `/api/rpc/posts/remark`, `/api/rpc/analytics/shared`, `/api/rpc/channels/invited`, `/api/rpc/channels/invitedAll`, `/api/rpc/channels/connectInvited` and `/api/rpc/channels/pasteInvited`, and for your calendar app, `/calendar/`.
- **Under a path**, such as `https://example.com/wingpost`, set that whole address and have the proxy pass the path on unchanged.

### The image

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

### Restore

Click Restore next to a backup in Settings › Backup (Full access only). Wingpost checks it and restarts with it in place.

- The queue starts paused. Posts that went out since that backup are marked as published, so none goes out twice.
- On a new server, Wingpost looks for them on their platforms once you resume the queue. Where a platform cannot say, it asks you.
- Moving to a new server? Stop the old one first, or both send your posts.
- You stay signed in, and sessions, tokens and links you ended stay ended.
- The database it replaces is kept in `backups/`. On the same server, your Inbox, the final text of those posts, your channels' sign-ins and your notifications come from it.

A file you downloaded, or took from the storage, goes in with Restore a file on the same page. That is also the way to move: start Wingpost on the new server as in [Run it](#run-it), sign in, and restore the file there.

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

## Light by design

One file, one data folder, no database server, no Redis. The `--aot` build is the one to run, alone or in the Docker image. Measured on Linux x64 (4 vCPU) with an empty data folder; load is 2,000 requests, 20 at a time, for the app, its assets and the post and channel lists:

|                   | `--aot` | `--no-aot` |
| ----------------- | ------- | ---------- |
| Binary            | 80 MB   | 166 MB     |
| Cold start        | ~50 ms  | ~130 ms    |
| Memory, idle      | 50 MB   | 61 MB      |
| Memory, peak load | 61 MB   | 98 MB      |

Run it yourself: `bun scripts/footprint.ts dist/wingpost` (memory is RSS from `/proc`). A server with 256 MB of memory and half a CPU is enough, also for 48-megapixel photos and encrypted backups.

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

CI (`.github/workflows/ci.yml`) runs lint, type check, the format check and the e2e suite on every PR and push to `main`, then builds the `--aot` binary, runs the suite against it and checks that the Docker image starts. To release, bump `version` in `package.json` and the image tag in `compose.yaml` and this README (a test checks they match), then publish a GitHub release tagged `v<version>`.

The rules of this code, for people as for agents, are in [AGENTS.md](AGENTS.md).

Only end-to-end tests: each test starts the real server (or binary) on a temp folder and drives it over HTTP, oRPC, MCP, the CLI or Chromium (Playwright). Only services outside Wingpost, such as the platforms, are mocked (`tests/upstream.ts`).

## Layout

- `src/core`: the app-agnostic shell: instance (one data folder), auth provider, access codes, sessions, tokens, secrets, jobs, backups, audit log, oRPC server.
- `src/app`: Wingpost itself: platforms (`src/app/platforms`), services, router, HTTP routes, migrations.
- `src/web`: React + TanStack Query + UI SDK. Styles come from the design canvas (`styles.css`, copied verbatim) plus `app.css`.

Multi-tenant editions swap only the `AuthProvider` (see `tests/multi-tenant-server.ts`, which runs two isolated tenants in one process).

## Licence

Copyright (C) 2026 dinwwwh. Wingpost is free software under the [GNU Affero General Public License 3.0](LICENSE): run it, change it and share it, also at work. If you let others use a version you changed, give them its source too. Settings › Backup links to the source of the version you run, and to the licences of what it is built with.
