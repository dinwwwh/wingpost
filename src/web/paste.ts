import { styled } from '../app/markdown'

type Run = { at: number; end: number; bold: boolean; italic: boolean; to?: string }

/** How the words in `el` look: what is nearest to them decides. */
function look(el: Element | null) {
  let bold: boolean | undefined
  let italic: boolean | undefined
  let to: string | undefined
  for (let e = el; e; e = e.parentElement) {
    // Google Docs puts everything in a <b> that is not bold.
    const { fontWeight, fontStyle } = (e as HTMLElement).style ?? {}
    if (fontWeight) bold ??= /^bold|^[6-9]00$/.test(fontWeight)
    else if (/^(B|STRONG|H[1-6])$/.test(e.tagName)) bold ??= true
    if (fontStyle) italic ??= fontStyle === 'italic'
    else if (/^(I|EM)$/.test(e.tagName)) italic ??= true
    if (e.tagName === 'A') to ??= e.getAttribute('href')?.trim()
  }
  return {
    bold: !!bold,
    italic: !!italic,
    to: to && /^https?:/.test(to) ? to : undefined,
  }
}

/** The words as they show. Google Docs writes a list with stars, which show as dashes. */
const shown = (text: string) => styled(text).text.replace(/^( *)\* +/gm, '$1- ')

/**
 * The `text` someone pastes with **bold**, _italic_ and [links](https://...) marked as its `html`
 * has them. The words are always those of `text`: a mark that would not be read as one is left out.
 */
export function withMarks(text: string, html: string) {
  if (!html || text.length > 20_000) return text
  const runs: Run[] = []
  const { body } = new DOMParser().parseFromString(html, 'text/html')
  for (const x of body.querySelectorAll('style, script')) x.remove()
  const nodes = document.createTreeWalker(body, NodeFilter.SHOW_TEXT)
  let from = 0
  while (nodes.nextNode()) {
    const node = nodes.currentNode
    const how = look(node.parentElement)
    for (const word of node.nodeValue!.match(/\S+/g) ?? []) {
      const at = text.indexOf(word, from)
      // Only list numbers, bullets and spaces are in the text alone.
      if (at < 0 || /\p{L}/u.test(text.slice(from, at))) continue
      const last = runs.at(-1)
      const end = (from = at + word.length)
      const same =
        last && last.bold === how.bold && last.italic === how.italic && last.to === how.to
      if (same && !/\S|\n/.test(text.slice(last.end, at))) last.end = end
      else runs.push({ at, end, ...how })
    }
  }
  let out = text
  for (const { at, end, bold, italic, to } of runs.toReversed()) {
    if (!bold && !italic && !to) continue
    let words = text.slice(at, end)
    if (to && !/^https?:/.test(words)) words = `[${words}](${to})`
    if (italic) words = `_${words}_`
    if (bold) words = `**${words}**`
    const next = out.slice(0, at) + words + out.slice(end)
    if (shown(next) === shown(text)) out = next
  }
  return out
}
