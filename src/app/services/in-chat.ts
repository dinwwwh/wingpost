// A post shown in the chat of an AI app (MCP Apps: Claude, ChatGPT and others): the app's own page,
// opened by the AI app in a frame of its own, which it then hands what a tool answered.
import { BRAND } from '../../brand'
import type { Instance } from '../../core/instance'

const MIME = 'text/html;profile=mcp-app'
/** Said to the AI app at the start. */
export const EXTENSIONS = { 'io.modelcontextprotocol/ui': { mimeTypes: [MIME] } }

const NAME = `ui://${BRAND.bin}/post`
/** The page's name. Another one after an update: an AI app may keep a page it had. */
const nameOf = (html: string) => `${NAME}/${Bun.hash(html).toString(36)}`

/** For a tool that shows a post, and for its answer. */
export const shownBy = (html: string) => ({ ui: { resourceUri: nameOf(html) } })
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
    text: html
      // What installs the app has no place there.
      .replaceAll(/<link rel="(manifest|icon|apple-touch-icon)"[^>]*>/g, '')
      .replace('<head>', `<head><meta name="home" content="${Bun.escapeHTML(href)}">`)
      .replaceAll(/(src|href)="\.\//g, (_, k) => `${k}="${Bun.escapeHTML(href)}`),
    // The frame may load the app and the photos from here, and nothing else.
    _meta: { ui: { csp: { resourceDomains: [origin] }, prefersBorder: true } },
  }
}
