import type { Migration } from '../core/db'
// Written by `bun run db:generate` from ./schema.ts. Add each new file here, in order.
import init from './drizzle/0000_init.sql' with { type: 'text' }
import sending from './drizzle/0001_post_target_sending.sql' with { type: 'text' }
import metricsFk from './drizzle/0002_metrics_post_fk.sql' with { type: 'text' }
import mediaIndexes from './drizzle/0003_media_indexes.sql' with { type: 'text' }
import dropStatsJobs from './drizzle/0004_drop_stats_jobs.sql' with { type: 'text' }
import accounts from './drizzle/0005_accounts_and_apps.sql' with { type: 'text' }
import groups from './drizzle/0006_channel_groups.sql' with { type: 'text' }
import videoSeconds from './drizzle/0007_video_seconds.sql' with { type: 'text' }
import retryAt from './drizzle/0008_target_retry_at.sql' with { type: 'text' }
import seeThrough from './drizzle/0009_media_see_through.sql' with { type: 'text' }
import exactSeconds from './drizzle/0010_video_exact_seconds.sql' with { type: 'text' }
import inboxUnread from './drizzle/0011_inbox_unread_index.sql' with { type: 'text' }
import postSaveKey from './drizzle/0012_post_save_key.sql' with { type: 'text' }
import replyLookup from './drizzle/0013_reply_lookup_indexes.sql' with { type: 'text' }
import takedown from './drizzle/0014_post_takedown.sql' with { type: 'text' }
import targetAccount from './drizzle/0015_target_account.sql' with { type: 'text' }
import xNewSignIn from './drizzle/0016_x_new_sign_in.sql' with { type: 'text' }
import replySuggestion from './drizzle/0017_reply_suggestion.sql' with { type: 'text' }
import problemsOnly from './drizzle/0018_problems_only.sql' with { type: 'text' }
import stories from './drizzle/0019_stories.sql' with { type: 'text' }
import videoCover from './drizzle/0020_video_cover.sql' with { type: 'text' }
import madeWithAi from './drizzle/0021_made_with_ai.sql' with { type: 'text' }
import carousel from './drizzle/0022_linkedin_carousel.sql' with { type: 'text' }
import polls from './drizzle/0023_polls.sql' with { type: 'text' }
import collaborators from './drizzle/0024_collaborators.sql' with { type: 'text' }
import trialReel from './drizzle/0025_trial_reel.sql' with { type: 'text' }
import inboxLiked from './drizzle/0026_inbox_liked.sql' with { type: 'text' }
import contentWarning from './drizzle/0027_content_warning.sql' with { type: 'text' }
import repeat from './drizzle/0028_repeat.sql' with { type: 'text' }
import tags from './drizzle/0029_tags.sql' with { type: 'text' }
import music from './drizzle/0030_music.sql' with { type: 'text' }
import replyFrom from './drizzle/0031_reply_from.sql' with { type: 'text' }
import repeatFrom from './drizzle/0032_repeat_from.sql' with { type: 'text' }
import paid from './drizzle/0033_paid_partnership.sql' with { type: 'text' }
import topic from './drizzle/0034_topic.sql' with { type: 'text' }
import coverPhoto from './drizzle/0035_cover_photo.sql' with { type: 'text' }
import followers from './drizzle/0036_followers.sql' with { type: 'text' }
import repost from './drizzle/0037_repost.sql' with { type: 'text' }
import threadFiles from './drizzle/0038_thread_files.sql' with { type: 'text' }
import skipFiles from './drizzle/0039_skip_files.sql' with { type: 'text' }
import noThread from './drizzle/0040_no_thread.sql' with { type: 'text' }
import silent from './drizzle/0041_silent.sql' with { type: 'text' }
import sharedPost from './drizzle/0042_shared_post.sql' with { type: 'text' }
import hears from './drizzle/0043_hears.sql' with { type: 'text' }
import asSent from './drizzle/0044_as_sent.sql' with { type: 'text' }
import sentAt from './drizzle/0045_sent_at.sql' with { type: 'text' }
import mastodonSignIn from './drizzle/0046_mastodon_sign_in.sql' with { type: 'text' }
import filesWere from './drizzle/0047_files_were.sql' with { type: 'text' }
import sites from './drizzle/0048_sites.sql' with { type: 'text' }
import labels from './drizzle/0049_labels.sql' with { type: 'text' }
import outside from './drizzle/0050_outside.sql' with { type: 'text' }
import hidden from './drizzle/0051_hidden.sql' with { type: 'text' }
import replyFiles from './drizzle/0052_reply_files.sql' with { type: 'text' }
import saves from './drizzle/0053_saves.sql' with { type: 'text' }
import subtitles from './drizzle/0054_subtitles.sql' with { type: 'text' }
import storyToo from './drizzle/0055_story_too.sql' with { type: 'text' }
import background from './drizzle/0056_background.sql' with { type: 'text' }
import brands from './drizzle/0057_brands.sql' with { type: 'text' }
import note from './drizzle/0058_note.sql' with { type: 'text' }
import reelsOnly from './drizzle/0059_reels_only.sql' with { type: 'text' }
import repeatUntil from './drizzle/0060_repeat_until.sql' with { type: 'text' }
import visibilityPlaylist from './drizzle/0061_visibility_playlist.sql' with { type: 'text' }
import storyText from './drizzle/0062_story_text.sql' with { type: 'text' }
import sensitive from './drizzle/0063_sensitive.sql' with { type: 'text' }
import repeatTexts from './drizzle/0064_repeat_texts.sql' with { type: 'text' }
import people from './drizzle/0065_people.sql' with { type: 'text' }
import hevc from './drizzle/0066_hevc.sql' with { type: 'text' }
import noCard from './drizzle/0067_no_card.sql' with { type: 'text' }
import ping from './drizzle/0068_ping.sql' with { type: 'text' }
import removeAfter from './drizzle/0069_remove_after.sql' with { type: 'text' }
import remarks from './drizzle/0070_remarks.sql' with { type: 'text' }
import sharedPlan from './drizzle/0071_shared_plan.sql' with { type: 'text' }
import before from './drizzle/0072_before.sql' with { type: 'text' }
import repostId from './drizzle/0073_repost_id.sql' with { type: 'text' }
import textAbove from './drizzle/0074_text_above.sql' with { type: 'text' }
import pin from './drizzle/0075_pin.sql' with { type: 'text' }
import likedGoOut from './drizzle/0076_liked_go_out.sql' with { type: 'text' }
import groupNotes from './drizzle/0077_group_notes.sql' with { type: 'text' }
import channelZone from './drizzle/0078_channel_zone.sql' with { type: 'text' }
import watchTime from './drizzle/0079_watch_time.sql' with { type: 'text' }
import board from './drizzle/0080_board.sql' with { type: 'text' }
import button from './drizzle/0081_button.sql' with { type: 'text' }
import event from './drizzle/0082_event.sql' with { type: 'text' }
import finish from './drizzle/0083_finish.sql' with { type: 'text' }
import bioLink from './drizzle/0084_bio_link.sql' with { type: 'text' }
import linkVisits from './drizzle/0085_link_visits.sql' with { type: 'text' }
import storyAfter from './drizzle/0086_story_after.sql' with { type: 'text' }
import sound from './drizzle/0087_sound.sql' with { type: 'text' }
import category from './drizzle/0088_category.sql' with { type: 'text' }
import newsletter from './drizzle/0089_newsletter.sql' with { type: 'text' }
import original from './drizzle/0090_original.sql' with { type: 'text' }
import likedComment from './drizzle/0091_liked_comment.sql' with { type: 'text' }
import wordAnswer from './drizzle/0092_word_answer.sql' with { type: 'text' }
import xArticle from './drizzle/0093_x_article.sql' with { type: 'text' }
import inboxPost from './drizzle/0094_inbox_post.sql' with { type: 'text' }
import foundBy from './drizzle/0095_found_by.sql' with { type: 'text' }
import countedLinks from './drizzle/0096_counted_links.sql' with { type: 'text' }
import summary from './drizzle/0097_summary.sql' with { type: 'text' }
import mediaLabels from './drizzle/0098_media_labels.sql' with { type: 'text' }
import invite from './drizzle/0099_invite.sql' with { type: 'text' }
import commentPrompt from './drizzle/0100_comment_prompt.sql' with { type: 'text' }
import igStory from './drizzle/0101_ig_story.sql' with { type: 'text' }

export const appMigrations: Migration[] = [
  { id: 'app:0000_init', up: init },
  { id: 'app:0001_post_target_sending', up: sending },
  { id: 'app:0002_metrics_post_fk', up: metricsFk },
  { id: 'app:0003_media_indexes', up: mediaIndexes },
  { id: 'app:0004_drop_stats_jobs', up: dropStatsJobs },
  { id: 'app:0005_accounts_and_apps', up: accounts },
  { id: 'app:0006_channel_groups', up: groups },
  { id: 'app:0007_video_seconds', up: videoSeconds },
  { id: 'app:0008_target_retry_at', up: retryAt },
  { id: 'app:0009_media_see_through', up: seeThrough },
  { id: 'app:0010_video_exact_seconds', up: exactSeconds },
  { id: 'app:0011_inbox_unread_index', up: inboxUnread },
  { id: 'app:0012_post_save_key', up: postSaveKey },
  { id: 'app:0013_reply_lookup_indexes', up: replyLookup },
  { id: 'app:0014_post_takedown', up: takedown },
  { id: 'app:0015_target_account', up: targetAccount },
  { id: 'app:0016_x_new_sign_in', up: xNewSignIn },
  { id: 'app:0017_reply_suggestion', up: replySuggestion },
  { id: 'app:0018_problems_only', up: problemsOnly },
  { id: 'app:0019_stories', up: stories },
  { id: 'app:0020_video_cover', up: videoCover },
  { id: 'app:0021_made_with_ai', up: madeWithAi },
  { id: 'app:0022_linkedin_carousel', up: carousel },
  { id: 'app:0023_polls', up: polls },
  { id: 'app:0024_collaborators', up: collaborators },
  { id: 'app:0025_trial_reel', up: trialReel },
  { id: 'app:0026_inbox_liked', up: inboxLiked },
  { id: 'app:0027_content_warning', up: contentWarning },
  { id: 'app:0028_repeat', up: repeat },
  { id: 'app:0029_tags', up: tags },
  { id: 'app:0030_music', up: music },
  { id: 'app:0031_reply_from', up: replyFrom },
  { id: 'app:0032_repeat_from', up: repeatFrom },
  { id: 'app:0033_paid_partnership', up: paid },
  { id: 'app:0034_topic', up: topic },
  { id: 'app:0035_cover_photo', up: coverPhoto },
  { id: 'app:0036_followers', up: followers },
  { id: 'app:0037_repost', up: repost },
  { id: 'app:0038_thread_files', up: threadFiles },
  { id: 'app:0039_skip_files', up: skipFiles },
  { id: 'app:0040_no_thread', up: noThread },
  { id: 'app:0041_silent', up: silent },
  { id: 'app:0042_shared_post', up: sharedPost },
  { id: 'app:0043_hears', up: hears },
  { id: 'app:0044_as_sent', up: asSent },
  { id: 'app:0045_sent_at', up: sentAt },
  { id: 'app:0046_mastodon_sign_in', up: mastodonSignIn },
  { id: 'app:0047_files_were', up: filesWere },
  { id: 'app:0048_sites', up: sites },
  { id: 'app:0049_labels', up: labels },
  { id: 'app:0050_outside', up: outside },
  { id: 'app:0051_hidden', up: hidden },
  { id: 'app:0052_reply_files', up: replyFiles },
  { id: 'app:0053_saves', up: saves },
  { id: 'app:0054_subtitles', up: subtitles },
  { id: 'app:0055_story_too', up: storyToo },
  { id: 'app:0056_background', up: background },
  { id: 'app:0057_brands', up: brands },
  { id: 'app:0058_note', up: note },
  { id: 'app:0059_reels_only', up: reelsOnly },
  { id: 'app:0060_repeat_until', up: repeatUntil },
  { id: 'app:0061_visibility_playlist', up: visibilityPlaylist },
  { id: 'app:0062_story_text', up: storyText },
  { id: 'app:0063_sensitive', up: sensitive },
  { id: 'app:0064_repeat_texts', up: repeatTexts },
  { id: 'app:0065_people', up: people },
  { id: 'app:0066_hevc', up: hevc },
  { id: 'app:0067_no_card', up: noCard },
  { id: 'app:0068_ping', up: ping },
  { id: 'app:0069_remove_after', up: removeAfter },
  { id: 'app:0070_remarks', up: remarks },
  { id: 'app:0071_shared_plan', up: sharedPlan },
  { id: 'app:0072_before', up: before },
  { id: 'app:0073_repost_id', up: repostId },
  { id: 'app:0074_text_above', up: textAbove },
  { id: 'app:0075_pin', up: pin },
  { id: 'app:0076_liked_go_out', up: likedGoOut },
  { id: 'app:0077_group_notes', up: groupNotes },
  { id: 'app:0078_channel_zone', up: channelZone },
  { id: 'app:0079_watch_time', up: watchTime },
  { id: 'app:0080_board', up: board },
  { id: 'app:0081_button', up: button },
  { id: 'app:0082_event', up: event },
  { id: 'app:0083_finish', up: finish },
  { id: 'app:0084_bio_link', up: bioLink },
  { id: 'app:0085_link_visits', up: linkVisits },
  { id: 'app:0086_story_after', up: storyAfter },
  { id: 'app:0087_sound', up: sound },
  { id: 'app:0088_category', up: category },
  { id: 'app:0089_newsletter', up: newsletter },
  { id: 'app:0090_original', up: original },
  { id: 'app:0091_liked_comment', up: likedComment },
  { id: 'app:0092_word_answer', up: wordAnswer },
  { id: 'app:0093_x_article', up: xArticle },
  { id: 'app:0094_inbox_post', up: inboxPost },
  { id: 'app:0095_found_by', up: foundBy },
  { id: 'app:0096_counted_links', up: countedLinks },
  { id: 'app:0097_summary', up: summary },
  { id: 'app:0098_media_labels', up: mediaLabels },
  { id: 'app:0099_invite', up: invite },
  { id: 'app:0100_comment_prompt', up: commentPrompt },
  { id: 'app:0101_ig_story', up: igStory },
]
