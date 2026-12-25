// Every user-visible name of the product lives here, so a rename is one edit.
import { version } from '../package.json'

const site = 'https://github.com/dinwwwh/wingpost'

export const BRAND = {
  name: 'Wingpost',
  bin: 'wingpost',
  envPrefix: 'WINGPOST',
  dbFile: 'wingpost.sqlite',
  /** From package.json, so a release bumps one file. */
  version,
  image: 'ghcr.io/dinwwwh/wingpost',
  site,
  privacy: `${site}/blob/main/PRIVACY.md`,
} as const
