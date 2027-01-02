import { BRAND } from '../../brand'
import type { Instance } from '../../core/instance'
import * as askForFiles from './ask-for-files'
import { from } from './client-brand'
import { asker } from './settings'
import { planOf } from './share'
import { isReport, reportOf } from './share-report'
import * as signInLink from './sign-in-link'

const on = (g: { name: string } | null) => (g ? ` for ${g.name}` : '')

/** What a link you send says of itself. Never what is in the post: a chat shows this to all in it. */
function said(inst: Instance, path: string) {
  const [kind, link = ''] = path.split('/')
  const asks = `${asker(inst)} asks to post for you.`
  if (kind === 'c' && signInLink.isAll(link)) {
    signInLink.aboutAll(inst, link)
    return ['Connect your accounts', `${asks} The link works for a day.`]
  }
  if (kind === 'c') {
    const { platformName } = signInLink.about(inst, link)
    return [`Connect your ${platformName} account`, `${asks} The link works once, for a day.`]
  }
  if (kind === 'u') {
    const { by } = askForFiles.about(inst, link)
    return [
      'Add photos and videos',
      `They go straight to the media library. ${by} asks for them. No sign-in needed.`,
    ]
  }
  if (kind !== 'p') return null
  if (isReport(link))
    return [
      `How posts did${on(reportOf(inst, link))}`,
      `${asker(inst)} shares these numbers with you. No sign-in needed.`,
    ]
  const plan = planOf(inst, link)
  return [
    plan ? `What is planned for ${plan}` : 'A post to look over',
    `${asker(inst)} asks what you think. No sign-in needed.`,
  ]
}

/**
 * The title of a page behind a link you send, and what WhatsApp, Slack and others show of that
 * link: without it, only the app's name.
 */
export function titleOf(inst: Instance, path: string) {
  let words
  try {
    words = said(inst, path)
  } catch {} // it does not work any more
  if (!words) return null
  const [title, about] = words.map((w) => Bun.escapeHTML(w))
  const by = from(inst)
  const name = Bun.escapeHTML(by.name ?? BRAND.name)
  const tags = {
    title,
    description: about,
    site_name: name,
    image: Bun.escapeHTML(inst.url(by.logo?.src ?? 'icon-512.png')),
  }
  return `<title>${title} · ${name}</title>${Object.entries(tags)
    .map(([k, v]) => `<meta property="og:${k}" content="${v}">`)
    .join('')}`
}
