import { BRAND } from '../../brand'
import type { Scope } from '../../core/scopes'

/**
 * Ready-made asks for an assistant. Clients with MCP prompts list them (Claude Code under "/");
 * for the others, Settings › MCP has them to copy.
 */
export type Prompt = {
  id: string
  title: string
  desc: string
  /** What its tools need: a token with less does not get it. */
  scope: Scope
  text: string
  /** What the person can add, put after `text`. */
  arg?: { name: string; desc: string; required?: true; before: string }
}

const TELL =
  'Before you write, read some of my published posts (list_posts), to sound like me, and look at my saved texts (list_saved_texts), such as my usual hashtags.'

export const PROMPTS: Prompt[] = [
  {
    id: 'plan_week',
    title: 'Plan my week',
    desc: 'Ideas for the days with no post yet, then drafts',
    scope: 'draft',
    text: `Plan my posts for the next 7 days in ${BRAND.name}. Look at my channels (list_channels), what is planned already and which holidays or events those days have (list_posts, with from and to) and what did well lately (get_analytics). If I have not said what is new this week, ask me first. Then suggest one post for each day that has none. ${TELL} Once I agree, save each as a draft for its day, at one of my posting times (create_draft, or all of them in one call with draft_a_plan), and show me all of them (show_posts).`,
    arg: { name: 'news', desc: 'What is new this week', before: 'New this week' },
  },
  {
    id: 'plan_launch',
    title: 'Plan a launch',
    desc: 'Posts before, on and after the day of a release, an opening or an event',
    scope: 'draft',
    text: `Plan the posts for something I launch, with ${BRAND.name}. If I have not said what it is and on which day, ask me first. Look at my channels (list_channels) and what is planned already (list_posts, with from and to). Then suggest a plan: a hint or two, the announcement about two weeks before, the day itself, and the two or three weeks after it, when many go quiet (how it was made, what people say). Do not make up facts or quotes: ask me. ${TELL} Once I agree, save each as a draft for its day (create_draft, or all of them in one call with draft_a_plan), all with the same label, so that I can move them together if the day changes, and show me all of them (show_posts).`,
    arg: { name: 'what', desc: 'What it is, and the day', before: 'What I launch' },
  },
  {
    id: 'bring_in_plan',
    title: 'Make drafts of my plan',
    desc: 'All posts of a plan you keep in Google Sheets, a document or this chat',
    scope: 'draft',
    text: `Make a draft in ${BRAND.name} of each post in the plan I give you below, all in one call (draft_a_plan). Keep my words as they are. Then tell me in short how many there are, what was left out and why, and what is wrong with any of them, and show me all of them (show_posts). Do not schedule them before I say so.`,
    arg: {
      name: 'source',
      desc: 'Its link, or the plan itself',
      required: true,
      before: 'My plan',
    },
  },
  {
    id: 'turn_into_posts',
    title: 'Turn this into a post',
    desc: 'A draft for all your channels, from a link or a text',
    scope: 'draft',
    text: `Make a post for my channels in ${BRAND.name} from what I give you below. ${TELL} Look at what each channel takes (list_channels), and give one its own version where that helps. Save it as one draft (create_draft), and show me how it looks (show_posts).`,
    arg: { name: 'source', desc: 'A link or a text', required: true, before: 'Make it from this' },
  },
  {
    id: 'week_from_article',
    title: 'A week of posts from one article',
    desc: 'Several drafts, each on one point of an article, a video or a talk',
    scope: 'draft',
    text: `Make about five posts for my channels in ${BRAND.name} from what I give you below. If you cannot read all of it, ask me for its text. Each post makes one point of it, and is worth reading without it: a tip, a number, a story, a mistake to avoid, a question. Use only what it says. Do not start two of them alike, and link to it in one or two of them only. ${TELL} Look at what each channel takes (list_channels) and what is planned already (list_posts, with from and to). Show me the points first. Once I agree, save each as a draft for a day of its own from tomorrow on, at one of my posting times (create_draft, or all of them in one call with draft_a_plan), all with the same label, and show me all of them (show_posts).`,
    arg: {
      name: 'source',
      desc: 'A link or the text',
      required: true,
      before: 'Make them from this',
    },
  },
  {
    id: 'answer_inbox',
    title: 'Answer my inbox',
    desc: 'A reply to look over for each conversation that needs one',
    scope: 'draft',
    text: `Go through my open conversations in ${BRAND.name} (read_inbox). For each that needs an answer, write a short one that sounds like me and keeps to what list_channels says on how to write for me (draft_reply), for me to look over and send. Do not guess a fact: ask me. At the end, list the conversations that need no answer, and mark them as done (mark_done) only if I say so.`,
  },
  {
    id: 'what_worked',
    title: 'What worked?',
    desc: 'The last 30 days, or any others, in plain words, and what to try next',
    scope: 'read',
    text: `Look at how my posts did in ${BRAND.name} (get_analytics, list_posts). Take the last 30 days, unless I name others below. Tell me in a few plain sentences what did well, what did not, and three things to try next. Say so where there are too few posts to tell.`,
    arg: { name: 'days', desc: 'Such as all of 2026', before: 'The days to look at' },
  },
  {
    id: 'describe_photos',
    title: 'Describe my photos',
    desc: 'Alt text for files that have none',
    scope: 'draft',
    text: `Find the photos and videos in my ${BRAND.name} library that have no alt text (list_media). Look at each (view_media) and describe what it shows in a sentence or two, for people who cannot see it (set_alt_text). Then tell me how many you did.`,
  },
  {
    id: 'sort_photos',
    title: 'Sort my photos',
    desc: 'Labels for photos and videos, to find them by',
    scope: 'draft',
    text: `Sort the photos and videos in my ${BRAND.name} library that have no label yet (list_media). Look at them (view_media) and suggest a few labels that would help me find them, such as a place, a product or a season. Use those I have where they fit. Show me which files would get which. Once I agree, put them on (label_media).`,
  },
  {
    id: 'connect_account',
    title: 'Connect an account',
    desc: 'Every step on Instagram, X or another platform, one at a time',
    scope: 'read',
    text: `Help me connect a social media account to ${BRAND.name}. If I have not said on which platform, show me which there are and ask me. Then go through its steps with me (how_to_connect), one at a time: wait until I say that one is done, and help me where I am stuck. I type keys and passwords in ${BRAND.name} myself, so do not ask me for them. At the end, check that it is connected (list_channels).`,
    arg: { name: 'platform', desc: 'Such as Instagram', before: 'Connect this' },
  },
]

/** The words of a prompt, with what the person added. */
export const asked = (p: Prompt, added = '') =>
  p.arg && added.trim() ? `${p.text}\n\n${p.arg.before}:\n${added.trim()}` : p.text

/** The same to copy, with a place for what is needed. */
export const toCopy = (p: Prompt) => (p.arg?.required ? `${p.text}\n\n${p.arg.before}:\n` : p.text)
