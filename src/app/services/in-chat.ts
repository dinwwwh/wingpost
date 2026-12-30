// A post shown in the chat of an AI app (MCP Apps: Claude, ChatGPT and others): the app's own page,
// opened by the AI app in a frame of its own, which it then hands what a tool answered.
import type { Instance } from '../../core/instance'
import { VIEW } from '../in-chat'

export function page(inst: Instance, html: string) {
  const { origin, href } = inst.baseUrl
  return {
    uri: VIEW,
    mimeType: 'text/html;profile=mcp-app',
    text: html
      // What installs the app has no place there.
      .replaceAll(/<link rel="(manifest|icon|apple-touch-icon)"[^>]*>/g, '')
      .replace('<head>', `<head><meta name="home" content="${Bun.escapeHTML(href)}">`)
      .replaceAll(/(src|href)="\.\//g, (_, k) => `${k}="${Bun.escapeHTML(href)}`),
    // The frame may load the app and the photos from here, and nothing else.
    _meta: { ui: { csp: { resourceDomains: [origin] }, prefersBorder: true } },
  }
}
