import { type Look, marked } from '../app/markdown'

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

/**
 * The `text` someone pastes with **bold**, _italic_ and [links](https://...) marked as its `html`
 * has them.
 */
export function withMarks(text: string, html: string) {
  if (!html || text.length > 20_000) return text
  const runs: Look[] = []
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
  return marked(text, runs)
}

/** What the words alone do not show. */
const PARTS =
  'h1, h2, h3, h4, h5, h6, ul, ol, table, blockquote, pre, hr, img[src^="http"], [style*="mso-list"]'
/** What Word copies of the comments in a document: their marks ("[AB1]"), and their words at its end. */
export const COMMENTS = '.msocomanchor, [style*="mso-element:comment-list" i]'
/** What says only how words look, which each app writes in its own way. */
const LOOKS = 'b, strong, i, em, u, span, font'

/**
 * The `html` someone pastes as a plain article: what is bold or italic is said by its tags alone,
 * and a list is a list. Nothing where it has only words.
 */
export function articleIn(html: string) {
  const { body } = new DOMParser().parseFromString(html, 'text/html')
  for (const x of body.querySelectorAll(
    `style, script, colgroup, img:not([src^="http"]), ${COMMENTS}`,
  ))
    x.remove()
  if (!body.querySelector(PARTS)) return
  listsOfWord(body)
  // Google Docs puts a list within a list beside its item.
  for (const x of body.querySelectorAll(':is(ul, ol) > :is(ul, ol)'))
    x.previousElementSibling?.append(x)
  for (const x of body.querySelectorAll('[title]')) x.removeAttribute('title')
  // One to another place on its page leads nowhere here.
  for (const x of body.querySelectorAll('a:not([href^="http"], [href^="mailto:"], [href^="tel:"])'))
    x.replaceWith(...x.childNodes)
  // The first row names the columns: no other app says so.
  for (const t of body.querySelectorAll('table'))
    if (!t.querySelector('th') && t.rows.length > 1)
      for (const cell of t.rows[0].cells) {
        const head = document.createElement('th')
        head.append(...cell.childNodes)
        cell.replaceWith(head)
      }

  const looks = new Map<Node, string>()
  const nodes = document.createTreeWalker(body, NodeFilter.SHOW_TEXT)
  while (nodes.nextNode()) {
    const el = nodes.currentNode.parentElement!
    const { bold, italic } = look(el)
    const isPlain = el.closest('h1, h2, h3, h4, h5, h6, th, pre, code')
    const gone = el.closest('[style*="line-through"], s, del, strike')
    const all = [!isPlain && bold && 'strong', !isPlain && italic && 'em', gone && 's']
    looks.set(nodes.currentNode, all.filter(Boolean).join())
  }
  for (const x of body.querySelectorAll(`${LOOKS}, s, del, strike`)) x.replaceWith(...x.childNodes)
  for (const [node, how] of looks) {
    if (!how || !node.nodeValue!.trim()) continue
    const words = [node]
    for (let next = node.nextSibling; next && looks.get(next) === how; next = next.nextSibling)
      words.push(next)
    const [outer, ...inner] = how.split(',').map((tag) => document.createElement(tag))
    node.parentNode!.insertBefore(outer, node)
    let last = outer
    for (const el of inner) {
      last.append(el)
      last = el
    }
    last.append(...words)
    for (const w of words) looks.set(w, '')
  }
  return body.innerHTML
}

/** Word writes the items of a list as paragraphs, each with its sign in front. */
function listsOfWord(body: HTMLElement) {
  const open: HTMLElement[] = []
  let before: Element | null = null
  for (const p of body.querySelectorAll('p[style*="mso-list"]')) {
    const level = Number(/mso-list:[^;]*level(\d)/.exec(p.getAttribute('style')!)?.[1] ?? 1)
    const sign = p.querySelector('[style*="mso-list:Ignore" i]')
    const tag = /^\s*\(?(?:\d+|[a-z]{1,4})[.)]/i.test(sign?.textContent ?? '') ? 'ol' : 'ul'
    sign?.remove()
    // Something stood between: another list.
    if (p.previousElementSibling !== before) open.length = 0
    open.length = Math.min(open.length, level)
    if (open.length === level && open.at(-1)!.localName !== tag) open.pop()
    while (open.length < level) {
      const list = document.createElement(tag)
      const item = open.at(-1)?.lastElementChild
      if (item) item.append(list)
      else if (open.length) open.at(-1)!.append(list)
      else p.before(list)
      open.push(list)
    }
    const item = document.createElement('li')
    item.append(...p.childNodes)
    open.at(-1)!.append(item)
    p.remove()
    before = open[0]
  }
}
