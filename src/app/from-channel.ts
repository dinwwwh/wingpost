import { LINK_RE } from './platforms/count'

/**
 * Links to your own `sites` say which channel they are on, as visitor counters read it:
 * "?utm_source=x&utm_medium=social". One that has a source already stays as it is. Shared by the
 * server and the composer.
 */
export function fromChannel(text: string, platform: string, sites: string[]) {
  // Nobody can press a link in the words of an Instagram post.
  if (!sites.length || platform === 'instagram') return text
  return text.replace(LINK_RE, (link) => {
    const u = URL.parse(link)
    if (!u || u.searchParams.has('utm_source')) return link
    if (!sites.some((s) => u.hostname === s || u.hostname.endsWith(`.${s}`))) return link
    const at = link.search(/#|$/)
    const page = link.slice(0, at)
    const join = page.includes('?') ? '&' : /:\/\/[^/]*$/.test(page) ? '/?' : '?'
    return `${page}${join}utm_source=${platform}&utm_medium=social${link.slice(at)}`
  })
}
