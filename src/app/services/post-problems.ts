// Whether a post can go out on its channels as it is, and if not, why.
import type { Instance } from '../../core/instance'
import { shift } from '../../core/time'
import { andList } from '../../core/words'
import { type WordAnswer, wordings } from '../auto-answer'
import { BACKGROUND_MAX } from '../backgrounds'
import { fromChannel } from '../from-channel'
import { unfinishedLink } from '../markdown'
import { placesIn } from '../photo-places'
import { platform, platformFor } from '../platforms'
import {
  articleWords,
  askFor,
  bytesFor,
  countFor,
  filesPerPart,
  firstLink,
  letters,
  linkCount,
  longWords,
  onChannel,
  tagCount,
  textFor,
  warningLength,
  X_CASHTAG,
} from '../platforms/count'
import { needsPublicUrl, reachable } from '../platforms/meta'
import { BUTTON_NAMES, type Platform, type PostEvent } from '../platforms/types'
import { quotedIn } from '../quotes'
import { isDate, isTime, zoned } from '../time'
import { snip } from './audit'
import * as channels from './channels'
import { copyHelps, fileProblems } from './file-problems'
import { downloadable } from './lend'
import {
  madeWithAi,
  mediaRows,
  missingFile,
  NOT_IN_LIBRARY,
  once,
  outOn,
  quoting,
  row,
  type SaveInput,
  shownAs,
  storyOf,
  tooLong,
  withRest,
} from './post-rules'
import { general, tz } from './settings'

/** The longest title of an event on Google. */
const MAX_TITLE = 58
const YEAR = 366 * 24 * 3600_000

/** True when the post's files make a reel: one video, and nothing else. */
const isReel = (files: { kind: string }[]) => files.length === 1 && files[0].kind === 'video'

/** What is wrong with a text by itself: each goes out as its own post, with limits of its own. */
function textProblems(name: string, p: Platform, what: string, text: string, limit: number) {
  const out: string[] = []
  // The rest of a long text may have as many as it likes.
  const n = linkCount(p.longText ? longWords(text).words : text)
  if (p.maxLinks && n > p.maxLinks)
    out.push(`${what} has ${n} links; ${name} takes at most ${p.maxLinks}.`)
  // Emoji and some letters take several bytes, so a post can fit the characters but not the bytes.
  const look = p.look ?? p.id
  const b = p.maxBytes && countFor(look, text) <= limit ? bytesFor(look, text) : 0
  if (p.maxBytes && b > p.maxBytes)
    out.push(`${what} is ${b} bytes; ${name} takes at most ${p.maxBytes}. Use fewer emoji.`)
  const tags = tagCount(text)
  if (p.maxHashtags && tags > p.maxHashtags)
    out.push(`${what} has ${tags} hashtags; ${name} takes at most ${p.maxHashtags}.`)
  const stocks = new Set(text.toUpperCase().match(X_CASHTAG)).size
  if (p.maxCashtags && stocks > p.maxCashtags)
    out.push(
      `${what} names ${stocks} stocks with a $; ${name} takes at most ${p.maxCashtags} from an app. Write the others without the $.`,
    )
  const mentions = text.match(/(?<![\w@])@[\w.]+/g)?.length ?? 0
  if (p.maxMentions && mentions > p.maxMentions)
    out.push(`${what} mentions ${mentions} accounts; ${name} takes at most ${p.maxMentions}.`)
  return out
}

/** What is wrong with the answer to the word of a post, on a channel. */
export function answerProblems(
  inst: Instance,
  r: ReturnType<typeof channels.row>,
  plan: WordAnswer,
) {
  const p = platform(r.platform)
  const name = channels.nameOf(inst, r.id)
  const { commentLimit } = channels.limitsOf(inst, r)
  const what = 'The answer to the word'
  return wordings(plan).flatMap((answer) => {
    const over = countFor(p.look ?? p.id, answer) - commentLimit
    return [
      ...(over > 0 ? [`${tooLong(what, over)} for ${name}.`] : []),
      ...textProblems(name, p, what, answer, commentLimit),
    ]
  })
}

/** What is wrong with a poll on a channel: its answers, its question and the text beside that. */
function pollProblems(
  name: string,
  { options, option, question = Infinity, rest = Infinity }: NonNullable<Platform['poll']>,
  poll: { options: string[] },
  ask: ReturnType<typeof askFor>,
  files: boolean,
) {
  const out: string[] = []
  if (poll.options.length > options) out.push(`${name} takes at most ${options} answers in a poll.`)
  const fits = (what: string, text: string, max: number) => {
    const over = letters(text) - max
    if (over > 0) out.push(`${tooLong(what, over)} for ${name}.`)
  }
  for (const o of poll.options) fits(`The poll answer “${o}”`, o, option)
  if (!ask.question && files)
    out.push(`The poll on ${name} needs a question. Write it as the text of the post.`)
  fits('The poll’s question (the last line of the post)', ask.question, question)
  fits('The text beside the poll’s question', ask.rest, rest)
  return out
}

/** Around a channel's name while problems are gathered, for `together` to find it. */
const MARK = '\0'
const VERBS: Record<string, string> = {
  takes: 'take',
  has: 'have',
  needs: 'need',
  gets: 'get',
  is: 'are',
  are: 'are',
}
const VERB = /^( |, which )(takes|has|needs|gets|is|are)\b/

/** What is wrong with the event or offer on Google a post is about, which goes out at `at`, as its clock shows. */
function eventProblems(
  { offer, title, from, start, to, end }: PostEvent,
  { button, repeat, repeatUntil }: SaveInput,
  at: { date: string; time: string },
): string[] {
  const it = offer ? 'offer' : 'event'
  const out: string[] = []
  if (!title) out.push(`Give the ${it} on Google a title.`)
  if (title.length > MAX_TITLE)
    out.push(`${tooLong(`The title of the ${it}`, title.length - MAX_TITLE)} for Google.`)
  if (offer && button)
    out.push(`An offer on Google has its own button. Take “${BUTTON_NAMES[button]}” off.`)
  if (!isDate(from) || !isDate(to))
    return [...out, `Give the ${it} on Google a first and a last day.`]
  if (!!start !== !!end || (start && !(isTime(start) && isTime(end))))
    out.push(`Give the ${it} on Google both times, or none.`)
  if (from > to || (from === to && start && start >= end))
    out.push(`The ${it} on Google ends before it starts.`)
  else if (`${to} ${end || '24:00'}` <= `${at.date} ${at.time}`)
    out.push(`The ${it} on Google is over before the post goes out.`)
  else if (repeat && (repeatUntil ?? '9') > to)
    out.push(`The ${it} on Google ends on ${to}. Let the post repeat until then at most.`)
  return out
}

/**
 * Says once what is wrong with several channels alike: "X and Bluesky have no polls." The same of
 * two files of one name, or two equal answers, is said once too.
 */
function together(found: string[]): string[] {
  const alike = new Map<string, Set<string>>()
  for (const x of found) {
    const [before, name, after, ...more] = x.split(MARK)
    // Where the name is not the one that "takes" or "has" ("The poll on X needs…"), it stays.
    const joins =
      !more.length && (after === '.' || (/^$|[:;] $| for $/.test(before) && VERB.test(after ?? '')))
    const key = joins ? before + MARK + after : x.replaceAll(MARK, '')
    const names = alike.get(key) ?? new Set()
    alike.set(key, joins ? names.add(name) : names)
  }
  return [...alike].map(([key, set]) => {
    const names = andList(set)
    if (set.size < 2) return key.replace(MARK, () => names)
    const [before, after] = key.split(MARK)
    const many = after.replace(VERB, (_, link, verb) => link + VERBS[verb])
    return before + names + many.replace(/\b(Take|Finish) it\b/, '$1 them')
  })
}

/**
 * Checks a post can go out on its channels; returns human-readable problems. `wordsOnly`: it is out,
 * files and all, and only gets other words.
 */
export const problems = (inst: Instance, input: SaveInput, wordsOnly = false) =>
  together(found(inst, input, wordsOnly))

/** Each file with the alt text written for this post, else its own, and the thread post it is on. */
const filesOf = (inst: Instance, input: SaveInput) =>
  mediaRows(inst, input.media ?? []).map((m) => {
    const { alt, part = 0, skip } = input.media!.find((r) => r.id === m.id)!
    return { ...m, alt: alt ?? m.alt, part, skip }
  })

/** What a channel gets: its platform, thread and files, and the files on each post of the thread. */
function getsOn(
  inst: Instance,
  input: Pick<SaveInput, 'thread' | 'overrides' | 'asArticle'>,
  media: ReturnType<typeof filesOf>,
  id: string,
) {
  const p = platformFor(channels.row(inst, id).platform, input)
  const { thread, files } = onChannel(id, input, media)
  const each = filesPerPart(p.threads)
    ? [undefined, ...thread].map((_, i) => files.filter((m) => m.part === i))
    : [files]
  return { p, thread, files, each }
}

/** The same, each channel by itself and its name marked. */
function found(inst: Instance, raw: SaveInput, wordsOnly = false): string[] {
  const was = raw.id ? row(inst, raw.id) : undefined
  const all = withRest(once(raw), was)
  const { likedComment } = all
  const twoComments = !!likedComment && !!all.firstComment?.trim()
  // What a comment may be is the same, whenever it goes out.
  const input =
    likedComment && !twoComments
      ? { ...all, firstComment: likedComment.text, likedComment: null }
      : all
  const done = outOn(inst, input.id)
  const due = input.channels.filter((c) => !done.has(c))
  const out: string[] = []
  if (!input.channels.length) out.push('Pick at least one channel.')
  const media = filesOf(inst, input)
  const gets = (id: string) => getsOn(inst, input, media, id)
  if (media.length !== (input.media?.length ?? 0)) out.push(NOT_IN_LIBRARY)
  for (const m of media) {
    const gone = missingFile(inst, m)
    if (gone) out.push(gone)
  }
  const names = channels.namesOf(inst, due)
  /** Its comment goes there. */
  const comments = (id: string) => {
    const r = channels.row(inst, id)
    return likedComment ? channels.countsLikes(inst, r) : platform(r.platform).firstComment
  }
  const theComment = likedComment ? 'The comment' : 'The first comment'
  if (input.story) {
    if (!input.media?.length) out.push('A story needs a photo or video.')
    if (
      input.firstComment?.trim() ||
      [...(input.thread ?? []), ...Object.values(input.overrides ?? {})].some((t) => t?.trim())
    )
      out.push('A story takes no thread, first comment or per-channel text. Leave them empty.')
    if (input.collaborators?.length) out.push('A story takes no collaborators. Leave them out.')
  }
  const { poll, warning } = input
  if (poll) {
    if (input.story) out.push('A story takes no poll.')
    if (media.length) {
      const without = due.flatMap((id, i) => {
        const { p, each } = gets(id)
        return p.poll && !p.poll.files && each[0].length ? [names[i]] : []
      })
      if (without.length)
        out.push(
          `A poll on ${andList(without)} takes no photos or video. Take them off, or turn off the poll.`,
        )
    }
    if (poll.options.length < 2) out.push('A poll needs at least two answers.')
    if (new Set(poll.options).size < poll.options.length)
      out.push('Two answers of the poll are the same.')
  }
  if (input.trial && due.some((id) => gets(id).p.trial)) {
    if (input.story || due.map(gets).some((x) => x.p.trial && !isReel(x.files)))
      out.push('A trial reel needs one video and no other file, and is not a story.')
    if (input.collaborators?.length)
      out.push('A trial reel takes no collaborators. Leave them out.')
  }
  if (input.reelsOnly && due.some((id) => gets(id).p.reelsOnly)) {
    if (input.story || due.map(gets).some((x) => x.p.reelsOnly && !isReel(x.files)))
      out.push('“Reels tab only” needs one video and no other file, and is not for a story.')
    if (input.trial)
      out.push('A trial reel is not on your grid either. Turn off “Reels tab only” or the trial.')
  }
  const prompted = input.commentPrompt && due.some((id) => gets(id).p.commentPrompt)
  if (prompted && (input.story || poll))
    out.push(
      `A ${input.story ? 'story' : 'post with a poll'} takes no comment prompt. Turn it off.`,
    )
  if (input.igStory && !input.story)
    for (const id of due) {
      const off = gets(id).p.igStory && channels.cannot(inst, id, 'story')
      if (off) out.push(off)
    }
  if (input.music && due.map(gets).some((x) => x.p.music && (input.story || !isReel(x.files))))
    out.push('Music needs one video and no other file, and is not for a story.')
  if (input.sound && input.finish && due.map(gets).some((x) => x.p.sound))
    out.push('A post you finish in the TikTok app gets its music there. Take the song off.')
  if (
    input.visibility === 'private' &&
    input.firstComment?.trim() &&
    due.some((id) => gets(id).p.noPrivateComments)
  )
    out.push(
      'A private video on YouTube takes no comments. Take the first comment off, or make the video unlisted.',
    )
  // Words changed once it is out leave it as it is.
  if (input.event && !wordsOnly && due.some((id) => gets(id).p.event)) {
    const at = input.action === 'schedule' && (input.scheduledAt ?? was?.scheduledAt)
    out.push(...eventProblems(input.event, input, zoned(at || inst.now(), tz(inst))))
  }
  if (/[.&]/.test(input.topic ?? '') && due.some((id) => gets(id).p.topic))
    out.push('A topic on Threads takes no “.” or “&”. Leave them out.')
  // Nothing written for any channel: say it once, not once per channel.
  const blank =
    !input.story &&
    !media.length &&
    ![input.text, ...(input.thread ?? []), ...Object.values(input.overrides ?? {})].some((t) =>
      t?.trim(),
    )
  if (blank && input.channels.length) out.push('Write the post first.')
  const texts = [input.text, ...Object.values(input.overrides ?? {}), ...(input.thread ?? [])]
  for (const t of [...texts, input.firstComment]) {
    const open = t && unfinishedLink(t)
    if (open && !out.includes(open)) out.push(open)
  }
  // One that is out keeps its photos, which are not known here.
  const noPhoto = texts
    .flatMap((t) => [...placesIn(t ?? '')])
    .find((n) => media[n - 1]?.kind !== 'image')
  if (noPhoto !== undefined && !wordsOnly)
    out.push(`The text says [photo ${noPhoto}], but the post has no such photo.`)
  // These are the same words on every channel, so they cannot hold a link of each.
  if ([...(input.thread ?? []), input.firstComment ?? ''].some((t) => quotedIn(t).length))
    out.push('A link to a post of yours here works in the first post only. Move it there.')
  // When it goes out at the latest, as far as known: the look a day before knows a queued one's time.
  const by =
    input.action === 'now'
      ? inst.now()
      : (input.action === 'schedule' && (input.scheduledAt ?? was?.scheduledAt)) ||
        shift(inst.now(), YEAR)
  const own = general(inst)
  for (const [n, id] of due.entries()) {
    const r = channels.row(inst, id)
    const { p, files, each, ...rest } = gets(id)
    const name = MARK + names[n] + MARK
    const { text: words, late } = quoting(inst, id, input.overrides?.[id] ?? input.text, by)
    const wait = `The post you quote will not be out on ${late} by then. Publish it first, or take its link out.`
    // Said once, though several channels may get the link of one video.
    if (late && !input.story && !out.includes(wait)) out.push(wait)
    const as = shownAs({ story: !!input.story, carousel: input.carousel ?? false }, files)
    const look = p.look ?? p.id
    // Every text as the channel gets it.
    const said = (words: string) => fromChannel(words, look, own)
    const text = said(words)
    const thread = rest.thread.map(said)
    const count = (text: string) => countFor(look, text)
    // One under an article is no article.
    const under = platform(p.id)
    const firstComment = fromChannel(input.firstComment ?? '', under.look ?? under.id, own)
    const { media: takes, ...most } = channels.limitsOf(inst, r, as, input)
    // Every part goes out with the warning, whose words count too.
    const warned = p.warning && warning ? warningLength(p.look ?? p.id, warning) : 0
    if (p.maxWarning && warned > p.maxWarning)
      out.push(`${tooLong('The content warning', warned - p.maxWarning)} for ${name}.`)
    const wordsAlone = !files.length && !thread.length && !poll && !warned
    const photos = files.length > 0 && files.every((f) => f.kind !== 'video')
    const roomier = (wordsAlone && p.longText) || (photos && p.photoText)
    const limit = (roomier || most.limit) - warned
    const commentLimit = most.commentLimit - warned
    if (p.button && input.button && input.button !== 'call' && !input.story && !firstLink(text))
      out.push(`“${BUTTON_NAMES[input.button]}” on ${name} needs a link in the text to lead to.`)
    const status = channels.statusOf(inst, r)
    if (status === 'off') out.push(`${name} is turned off.`)
    // An expired sign-in may be renewed before the time, so only a channel never set up is refused.
    if (status === 'need') out.push(`${name} is not set up yet. Finish it in Settings › Channels.`)
    const unticked = status === 'need' ? [] : channels.notGranted(inst, r)
    if (unticked.length)
      out.push(
        `${name} was not given ${andList(unticked)}. Connect it again and allow every permission it asks for.`,
      )
    if (input.story && !p.story) {
      out.push(`${name} has no stories. Take it off, or send this as a normal post.`)
      continue
    }
    if (input.story && media.length && !files.length)
      out.push(`${name} gets no photo or video, and a story needs one.`)
    if (poll && !input.story) {
      if (!p.poll) {
        out.push(
          p.look?.endsWith('-article')
            ? `An article on ${name} takes no poll. Turn one of them off.`
            : `${name} has no polls. Take it off, or turn off the poll.`,
        )
        continue
      }
      if (warning && p.warning === 'covers')
        out.push(`${name} cannot hide a poll. Turn off the content warning or the poll.`)
      const more = !!thread.length || !!input.firstComment?.trim()
      if (p.poll.alone && more)
        out.push(
          `${name} takes no thread or first comment after a poll. Leave them out, or turn off the poll.`,
        )
      const over = p.poll.alone && limit > p.poll.alone ? count(text) - p.poll.alone : 0
      if (over > 0) out.push(`${tooLong('The text of the poll', over)} for ${name}.`)
      out.push(...pollProblems(name, p.poll, poll, askFor(p.threads, text, thread), !!files.length))
    }
    const [t] = !input.story
      ? textFor(p.threads, text, thread)
      : [p.storyText && input.storyText ? text : '']
    if (takes.needed && !files.length && !wordsOnly)
      out.push(`${name} needs a ${takes.maxImages ? 'photo or video' : 'video'}.`)
    else if (!blank && !input.story && !t.trim() && !each[0].length)
      out.push(`The ${name} version is empty.`)
    const bare = p.look?.endsWith('-article') && t.trim() && !articleWords(t).body
    // One that is out keeps its photos, which are not known here.
    if (bare && files.length < 2 && !wordsOnly)
      out.push(`An article on ${name} needs more than its title. Write on below the first line.`)
    if (count(t) > limit) out.push(`${tooLong(`The ${name} version`, count(t) - limit)}.`)
    if (prompted && p.commentPrompt && !input.story) {
      if (!t.trim()) out.push(`The comment prompt on ${name} needs a text that people can answer.`)
      if (input.replyFrom === 'nobody')
        out.push(`A comment prompt on ${name} needs comments. Let people reply, or turn it off.`)
    }
    if (p.background && !input.story && input.background) {
      if (files.length)
        out.push(
          `A background on ${name} takes no photos or video. Take them off, or turn off the background.`,
        )
      const over = count(t) - BACKGROUND_MAX
      if (over > 0) out.push(`${tooLong('The text on the background', over)} for ${name}.`)
    }
    out.push(...textProblems(name, p, 'The text', t, limit))
    // Thread posts and the first comment go out as replies or comments, which may be shorter.
    if (p.threads && !input.story)
      for (const [i, part] of thread.entries()) {
        if (count(part) > commentLimit)
          out.push(`${tooLong(`Thread post ${i + 2}`, count(part) - commentLimit)} for ${name}.`)
        out.push(...textProblems(name, p, `Thread post ${i + 2}`, part, commentLimit))
      }
    if (comments(id) && !input.story && firstComment.trim()) {
      const over = countFor(under.look ?? under.id, firstComment) - commentLimit
      if (over > 0) out.push(`${tooLong(theComment, over)} for ${name}.`)
      out.push(...textProblems(name, under, theComment, firstComment, commentLimit))
      if (p.replyFrom?.length === 1 && input.replyFrom === 'nobody')
        out.push(
          `With comments off, ${name} hides ${theComment.toLowerCase()} too. Leave it empty, or let people reply.`,
        )
    }
    if (input.wordAnswer && channels.answersWords(inst, r))
      out.push(...answerProblems(inst, r, input.wordAnswer))
    // Found out now, not when the post is due.
    if (takes.byUrl === 'lasting') {
      if (files.length && !(reachable(inst.baseUrl) && inst.baseUrl.protocol === 'https:'))
        out.push(
          `${name} shows ${takes.noVideo ? 'photos' : 'photos and videos'} from this server, so it needs a public address that starts with https. Set the public URL in Settings, General.`,
        )
    } else if (takes.byUrl === 'photos' && !downloadable(inst)) {
      // A video goes there itself, but not the photo picked as its cover.
      if (files.some((m) => m.kind === 'image')) out.push(needsPublicUrl(name, 'Photos'))
      else if (isReel(files) && files[0].coverPhoto && !input.story)
        out.push(needsPublicUrl(name, 'Photos (also the cover of a video)'))
    } else if (takes.byUrl && files.length && !downloadable(inst)) out.push(needsPublicUrl(name))
    const ai = madeWithAi(input, files)
    for (const own of each) out.push(...fileProblems(name, p, takes, own, as, ai))
  }
  // The app hides the field then; an agent would see its comment quietly left out.
  // One already out with it (X) keeps it: the rest go out without.
  if (input.firstComment?.trim() && due.length && !input.channels.some(comments))
    out.push(
      likedComment
        ? `No comment can follow once a post is liked on ${andList(names)}. Take it off.`
        : `${andList(names)} ${names.length > 1 ? 'take' : 'takes'} no first comment. Leave it empty.`,
    )
  if (
    input.wordAnswer &&
    due.length &&
    !input.channels.some((id) => channels.answersWords(inst, channels.row(inst, id)))
  )
    out.push(`Comments on ${andList(names)} cannot be answered by themselves. Take the answer off.`)
  if (twoComments)
    out.push('A post takes one comment: a first comment, or one once it is liked. Take one off.')
  // Known now, not once the post is out and its story fails.
  if (!input.story && input.storyToo) {
    // On the channels the post is out on already too: the story comes once it is out on all.
    const story = storyOf(inst, input.channels, input)
    const { ai, tags, action } = input
    if (story.channels.length)
      out.push(
        ...found(inst, { ...story, text: '', story: true, ai, tags, action })
          // What is wrong with the channel is said already.
          .filter((x) => !out.includes(x))
          .map((x) => `As a story: ${x}`),
      )
    else if (due.some((id) => gets(id).p.story))
      out.push('To go out as a story too, the post needs a photo or video.')
    if (input.storyAfter && input.removeAfter && input.storyAfter >= input.removeAfter)
      out.push('Its story would follow once the post is deleted. Let it follow sooner.')
  }
  // Found out now, not at one of its next times, which go to every channel again.
  if (input.repeat && input.repeatTexts) {
    const next = { ...input, id: undefined, repeatTexts: null }
    const same = found(inst, next, wordsOnly)
    for (const text of input.repeatTexts)
      out.push(
        ...found(inst, { ...next, text }, wordsOnly)
          .filter((x) => !same.includes(x) && !out.includes(x))
          .map((x) => `“${snip(text)}”: ${x}`),
      )
  }
  return out
}

/** The channels that cannot take the post, for others to have it. Too long is no reason: it can be cut. */
export function toLeaveOut(inst: Instance, input: SaveInput): string[] {
  const due = input.channels.filter((id) => !outOn(inst, input.id).has(id))
  const out = due.filter((id) => {
    // One that takes no comment goes out without it.
    const r = channels.row(inst, id)
    const firstComment = platform(r.platform).firstComment ? input.firstComment : null
    const likedComment = channels.countsLikes(inst, r) ? input.likedComment : null
    const wordAnswer = channels.answersWords(inst, r) ? input.wordAnswer : null
    const alone = { ...input, channels: [id], firstComment, likedComment, wordAnswer }
    return problems(inst, alone).some((x) => !x.includes('too long'))
  })
  // On every channel, something else is wrong.
  return out.length < due.length ? out : []
}

/** As much as a browser holds in memory. */
const MOST = 500_000_000
/** The most files a story has on Instagram and Facebook. */
const STORY_FILES = 10

/**
 * The videos and GIFs some channels refuse as they are, but take as a copy the composer can make:
 * those channels, the most bytes it may have, and the most `seconds` for those it is too long for.
 * `still`: those that take a GIF, but show it still. `parts`: how many short enough ones it makes, for a
 * story, which shows its files one after another.
 */
export function toCopy(inst: Instance, input: SaveInput) {
  const done = outOn(inst, input.id)
  const media = filesOf(inst, input)
  const due = input.channels
    .filter((id) => !done.has(id))
    .flatMap((id) => {
      const { p, files } = getsOn(inst, input, media, id)
      const as = shownAs({ story: !!input.story, carousel: input.carousel ?? false }, files)
      const { media: takes } = channels.limitsOf(inst, channels.row(inst, id), as, input)
      return files.flatMap((m) => {
        // A GIF beside photos would be a video beside photos.
        if (m.kind === 'image' && files.length > 1 && !takes.mixed) return []
        const copy = copyHelps(p, takes, m, as)
        const most = takes.maxVideoBytes ?? MOST
        return copy ? [{ id, of: m.id, length: m.seconds ?? 0, most, ...copy }] : []
      })
    })
  // The person picks what stays of one that is too long, so those are asked about by themselves.
  return [...Map.groupBy(due, (c) => `${c.of} ${!!c.seconds}`).values()].map((on) => {
    const seconds = on[0].seconds && Math.min(...on.map((c) => c.seconds!))
    // A cut ends a moment later than asked.
    const { length } = on[0]
    const parts = seconds && input.story ? Math.ceil(length / (seconds - 0.1)) : 0
    return {
      id: on[0].of,
      channels: on.map((c) => c.id),
      most: Math.min(MOST, ...on.map((c) => c.most)),
      still: on.filter((c) => c.still).map((c) => c.id),
      seconds,
      length,
      parts: media.length - 1 + parts > STORY_FILES ? 0 : parts,
    }
  })
}
