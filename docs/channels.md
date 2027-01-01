# Channels in detail

What each needs, and what works on it, is in the [table of the README](../README.md#what-works-where). Here is what is special about each.

| Also                          | Where                                                                                                                  |
| ----------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| Polls                         | X, Threads, LinkedIn, Mastodon, Misskey, Telegram, Discord, and Instagram when connected through Facebook              |
| Stories                       | Facebook and Instagram                                                                                                 |
| Reposting a post later        | X, Threads, LinkedIn, Bluesky, Mastodon, Misskey, Pixelfed, Tumblr and Nostr                                           |
| Pinning a post once it is out | Bluesky, Mastodon, Misskey, Telegram, Slack, Matrix and WordPress                                                      |
| Follower count                | All but LinkedIn, Discord, Slack, Zalo, Viber, your own WordPress website, Ghost, Blogger, Micropub, dev.to and Google |
| Accounts like yours           | Instagram when connected through Facebook, YouTube, PeerTube, Bluesky, Mastodon, Misskey and Pixelfed                  |

## X, Facebook, Instagram, Threads, LinkedIn and YouTube

These need an app of your own, made on the platform's site in a few minutes. Wingpost shows each step and gives you what to paste. None is reviewed. X charges for each post, and YouTube takes 100 videos a day, which you share with nobody.

- YouTube: the first line of a post is the title of the video, and the rest its description. A video can go on a playlist, and be unlisted or private. It gets the category of your newest video. To see who watches your videos, and for how long, turn on the YouTube Analytics API in your Google app and tick its permission: a channel connected before asks for it with Reconnect.

## Buffer

[Buffer](https://buffer.com) has approved apps, and its free plan includes 3 channels with an API key. So X, Facebook, Instagram, Threads, LinkedIn (company pages too), TikTok, Pinterest, Google Business Profile, YouTube and Substack Notes need no app of yours, and X costs nothing. Connect your accounts there, paste the key once, and add each with one press.

- You get: posts at their time, threads on X and Threads, stories on Facebook and Instagram, and the numbers Buffer reads once a day. Comments (on Google, reviews) come to the inbox and you answer them there, on all but Pinterest and Substack; on X, Facebook, LinkedIn and TikTok you can like them too. On a paid plan there also the first comment on Facebook, Instagram and LinkedIn: on the free one a post goes without, and says so.
- You do not get: deleting or changing a post once it is out. Do that on the network.
- Instagram has to be a business or creator account. A cover for a video is a moment of it, not a photo.
- Videos on YouTube go out as not made for kids, and you pick their category (People & Blogs when you pick none).
- The free plan takes 1,000 requests for each channel in 30 days. Wingpost needs about 5 for a post, and about 8 a day to look for comments every 3 hours. You can change how often it looks.

## Zernio

[Zernio](https://zernio.com) is a paid service with approved apps (2 accounts free). With its API key, X, Facebook, Instagram, Threads, LinkedIn (company pages too), TikTok, Pinterest and Google Business Profile need no app of yours. It passes on what X charges.

- TikTok takes a video, or up to 35 photos with a text of up to 4,000 characters, whose first line is their title. Pick a song from its charts, or photos get one of TikTok's choice. It has the inbox and analytics, and its labels for paid posts and for videos made with AI. Comments can be turned off. For any other sound, pick “Finish it in the TikTok app”: at its time the post waits in your TikTok inbox, and your phone tells you. It lets no app delete or change a post.
- Pinterest takes one photo or video. The first line is the title of the pin, a click on it leads to the first link in the text, and you pick the board. It has analytics, but no inbox.
- Google Business Profile takes a text with a photo or without, for people who find your business in Search and Maps. The first link in the text becomes a button: "Learn more", or Book, Order online, Shop or Sign up. It can also call you. A post can be an event with its days, or an offer with a code and terms. Reviews come to the inbox, with their stars, and you answer them there. It takes no videos and gives no numbers for a single post, only for the business. Google may look at a post for a day or two before it shows it, and may take down one with a phone number, an email address or a link to social media: you hear so while you write.
- LinkedIn has the inbox and all its numbers there.
- Not possible there: polls on Threads, later reposts on Threads and LinkedIn, and deleting Instagram posts.

## Misskey

Your account on any [Misskey](https://misskey-hub.net) server gets your text with its formatting, up to 16 photos and videos, threads and polls. You type the server and let Wingpost in there: no app and no password. What people write back comes to the inbox, and you can like it (❤️) and answer it, a private note as privately. Misskey lets nobody change a note that is out.

## Tumblr

Your blog gets your text with its formatting, photos (up to 30, two in a row) or a video. Every hashtag in the post becomes a tag, and those alone on the last line are not said twice. Name a blog with its @name and it is told. It takes an app of your own, registered in two minutes, which nobody reviews. Each of your blogs is a channel of its own. What people say about your posts comes to the inbox, but Tumblr lets no app answer them. “Repost it later” reblogs the post on your blog.

## PeerTube

It gets your videos on any server (version 7 or newer), with their cover and subtitles. Its comments come to the inbox, its views and likes to Analytics, and you can change and delete videos from here. You sign in with your password, which is used once and not kept. The first line of a post is the title of the video, and the rest its description. A video can go on a playlist, and be unlisted or private.

## WordPress

A post also goes on your own website, as an article. The first line is its title, the first photo goes on top, and what you write in Markdown looks as it should: headings, lists, quotes, links, tables and pictures by their address. A photo of the post can also stand between the words: press the button on it, and the text says `[photo 2]` there. This works for every blog, article and email below. A summary of your own can show in lists of articles and in search results (WordPress, Ghost, dev.to, Micropub, Buttondown, and articles on Bluesky and Nostr). Comments come to the inbox, also those that wait for your approval, and you can approve and answer them there. It takes an app password from your profile, and no plugin. To tell your other channels of each article with its link, follow your website under Settings › Planning.

A blog hosted at WordPress.com is a channel of its own (WordPress.com), as it takes no app passwords: you sign in there through a free app of your own, made in 2 minutes. It does all of the above, and shows views, likes and followers too.

## Ghost

It gets articles the same way as WordPress, with the Admin API key of a custom integration. One can also be emailed to your subscribers as a newsletter. Your answers to comments show under the name of the website's owner, who becomes a member of it for that. Comments need Ghost 6.

## Blogger

Your blog at blogspot.com, or at an address of your own, gets articles too, through a free app of your own at Google: the one you made for YouTube works here as well. Hashtags at the end become its labels, and a YouTube link on a line of its own becomes a player. Each of your blogs is a channel of its own. Google takes no photos from apps, so they are shown from your server: it needs a public address, and the photos must stay in your library. Comments come to the inbox, also those that wait for your approval, and you can approve or hide them from here, but Google lets no app answer them.

## Micropub

Micropub is how apps post on many personal websites: blogs at Micro.blog and Pika, and websites that run Indiekit. Type the address of your blog and paste a token made in its settings: Wingpost finds the rest. A text with a title becomes an article, and a short one a note without a title. What you write in Markdown looks as it should, photos go with it (the first one on top), and hashtags at the end become its categories. Comments and numbers stay on your blog, as Micropub has none.

## dev.to

It gets articles too, with an API key. When the same post goes on your WordPress or Ghost website, the article on dev.to names that page as the original, so search engines send people to yours. “Made with AI” marks an article as written with AI. Photos are shown from your server, so it needs a public address and the photos must stay in your library. Comments come to the inbox, but dev.to lets no app answer them. Deleting a post makes a draft of the article there.

## Nostr

It gets your notes with photos, videos and threads, sent to the relays your account names (or the usual ones). Answers come to the inbox, likes and reposts to Analytics. It takes your private key, which is the account itself: it signs each note here and is never sent anywhere, but it cannot be changed or revoked, so set a backup password. Photos and videos go on a media server (Blossom): your own, or Primal's. A text can also go out as an article, with a title, headings, lists and pictures, for apps such as Habla and YakiHonne: turn on “Long article” under More options. Its text can be changed once it is out.

## listmonk and Buttondown

listmonk, the newsletter server you run yourself, emails a post to your subscribers: the first line is the subject, and Markdown, photos and buttons look as they should. How many opened it and followed its links shows in Analytics. It takes an API user and its token, and one channel is for one list. An email cannot be taken back, so deleting the post leaves it with your readers. When the list is open to anyone and listmonk keeps an archive, your other channels can link to the page of the email there.

Buttondown does the same for a newsletter there, also on its free plan, and needs no server: copy its API key. Hashtags at the end of the post are left out of the email. Each newsletter is a channel of its own.

## Slack

Slack channels get your posts through a free app of your own, made from a link with everything filled in: text of up to 10,000 characters with its formatting, photos, videos and threads. You can change, pin and delete them from here.

## Matrix

Matrix rooms get your text with its formatting, photos, videos and threads, from your own account on any server. What people write back comes to the inbox, and you can like and answer it. It takes your Matrix name and password; the password is used once and not kept. Encrypted rooms do not work.

## LINE

A post goes to everyone who has your LINE Official Account as a friend: a text of up to 5,000 characters, with up to four photos and videos. It takes the channel ID and secret that LINE Official Account Manager shows once you turn on its Messaging API, which is free. LINE counts each friend as one message of your plan, and sends to all of them or to nobody: when too few are left this month, the post says so. Photos and videos are shown from your server, so it needs a public https address and the files must stay in your library. Your friends are counted once a day, and Analytics shows how many opened a message and its links, from 20 people on. A message cannot be changed or taken back. What people write to you stays in LINE.

## Zalo

Zalo groups get your text, photos and videos through a free bot of your own. Zalo lets no bot change or delete a message. A free bot can be in three groups and send 3,000 messages a month. Each photo or video is a message, and a text has up to 2,000 characters. Write a message in the group that names the bot, and Wingpost finds the group.

## Viber

Your own Viber channel gets your text (up to 7,000 characters), photos, and videos of up to 3 minutes and 50 MB. It takes the token that Viber shows the superadmin of a channel under Developer Tools. The words go with the first photo when they have up to 768 characters, and every other file is a message of its own. Photos and videos are shown from your server, so the files must stay in your library. Viber takes posts only from a server with a public https address. It lets no app change or delete a message, or read what people answer.

## Anywhere else

For a place Wingpost cannot post to, add a Reminder channel: at the time of a post your phone gets a notification, with the text and files ready to share there yourself, now or tomorrow. Tell your AI assistant that you did, and it ticks the post off. Or let a flow of your own in n8n, Zapier or Make post it: add a Webhook channel, and at the time of a post your flow gets the text and links to the files.

## Options of one platform or a few

- Instagram: collaborators, tagged people, trial reels, reels kept off your grid, a prompt that asks people to answer in the comments (with the Facebook sign-in), songs, the text of a story shown on it, and comments turned off.
- X, Bluesky and Nostr: a long text as an article, with a title, headings, lists, quotes, tables and pictures (yours, or by their address), also on an account that has 280 characters for a post. X opened articles to everyone in December 2026, but may ask for Premium when an app sends one: the post then says so, and its draft waits on x.com. On Bluesky the article is kept in your account and shown by [Leaflet](https://leaflet.pub), a free reader that needs no account of its own; your post there has a card that leads to it. When you have a blog on Leaflet, the article goes in it (not when you have several). You can change the article at any time, and deleting the post takes both down.
- X, Threads and Bluesky: who can reply. What you chose on Bluesky for all your posts, quotes too, counts here as well.
- Instagram and Pixelfed: a post of only words, as a picture on a background you pick.
- Facebook and Instagram: where your shop is, on every post, from the address of your Facebook Page (Settings › Channels; an Instagram account connected through Facebook).
- Threads: a story of the post on the Instagram account linked to your profile, words alone too (turn it on under Permissions in the channel's setup, and connect again). A topic, and up to 10,000 characters where a post has words only: the rest of the text opens with a press.
- Facebook: a short text on a coloured background. In Facebook's own app a Page has only 2 posts a month with a link to another website, unless it pays for Meta One. As of January 2027, other schedulers report that posts from apps are not held to it.
- Pinterest: the board. YouTube and PeerTube: a playlist. WordPress, and YouTube through Buffer: the category. Ghost: also email the article as a newsletter. Google: what the button says.
- YouTube, PeerTube, Mastodon, Misskey, Pixelfed, LinkedIn and Ghost: who can see it, such as only your followers, or the members of your website.
- Mastodon, Misskey, Pixelfed, PeerTube, Threads, Telegram and Discord: content warnings.
- X, Bluesky, Mastodon, Misskey, Pixelfed, PeerTube, Threads, Telegram and Discord: photos and videos marked as sensitive.
- Telegram, Tumblr and LINE: the text above the photos if you like.
- Telegram: a channel, a group, or one topic of a group. A text can have 32,768 characters; over 4,096, readers need an app from June 2026 or later.
- Telegram, Discord, Slack, Matrix, Tumblr, Misskey, WordPress, Ghost, Blogger, Micropub, dev.to, listmonk and Buttondown: bold, italics, quotes, `code` and links behind words (also from text you paste). Telegram, Discord, WordPress, Ghost, Blogger, dev.to, listmonk and Buttondown: buttons with a link (“Shop now”) under the post.
- Discord: `@everyone` notifies the server when you say so, and `<@&ROLE_ID>` a role.
- Telegram, Discord and LINE: a post that arrives without a sound. YouTube: a video your subscribers get no notification of.
- Telegram, Discord, Slack, Bluesky, LinkedIn, Facebook and Tumblr: links without a preview.
- Bluesky: the fuller card for articles on blogs it knows, such as Leaflet or WordPress with its plugin.
- Quotes: any post on Bluesky, Mastodon and your own Misskey server, on Threads without a photo, and your own posts on LinkedIn.
- The “made with AI” and “paid partnership” labels, where there are any.
- An account on GoToSocial, Akkoma, Sharkey or Iceshrimp connects as a Mastodon one.
