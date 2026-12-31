// Every user-visible name of the product lives here, so a rename is one edit.
import { version } from '../package.json'

const repo = 'dinwwwh/wingpost'
const site = `https://github.com/${repo}`

export const BRAND = {
  name: 'Wingpost',
  bin: 'wingpost',
  envPrefix: 'WINGPOST',
  dbFile: 'wingpost.sqlite',
  /** From package.json, so a release bumps one file. */
  version,
  image: 'ghcr.io/dinwwwh/wingpost',
  site,
  /** Answers with the newest release. */
  latest: `https://api.github.com/repos/${repo}/releases/latest`,
  privacy: `${site}/blob/main/PRIVACY.md`,
  docs: `${site}/blob/main/docs`,
} as const
