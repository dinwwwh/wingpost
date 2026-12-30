// A post shown in the chat of an AI app (MCP Apps: Claude, ChatGPT and others): a page of ours,
// opened by the AI app in a frame of its own, which it then hands what a tool answered.
// Claude often lets such a page load nothing from here, whatever it asks for: so it is one file, and
// asks for the photos through the AI app when they do not come.
import { BRAND } from '../../brand'
import type { Instance } from '../../core/instance'

const MIME = 'text/html;profile=mcp-app'
/** Said to the AI app at the start. */
export const EXTENSIONS = { 'io.modelcontextprotocol/ui': { mimeTypes: [MIME] } }

const NAME = `ui://${BRAND.bin}/post`
/** The page's name. Another one after an update: an AI app may keep a page it had. */
const nameOf = (html: string) => `${NAME}/${Bun.hash(html).toString(36)}`

/** For a tool that shows a post, and for its answer. */
export const shownBy = (html: string) => {
  const resourceUri = nameOf(html)
  // Some apps still look for its older name.
  return { 'ui': { resourceUri }, 'ui/resourceUri': resourceUri }
}
export const listed = (html: string) => ({
  uri: nameOf(html),
  name: 'A post as it will look',
  mimeType: MIME,
})
/** An older name is the page as it is now. */
export const isPage = (uri: unknown) => typeof uri === 'string' && uri.startsWith(`${NAME}/`)

export function page(inst: Instance, html: string, uri: string) {
  const { origin, href } = inst.baseUrl
  return {
    uri,
    mimeType: MIME,
    text: html.replace(
      '<head>',
      () => `<head><meta name="home" content="${Bun.escapeHTML(href)}">`,
    ),
    // The frame may load the photos from here, and nothing else.
    _meta: { ui: { csp: { resourceDomains: [origin] }, prefersBorder: true } },
  }
}
