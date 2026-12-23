// Every user-visible name of the product lives here, so a rename is one edit.
import { version } from '../package.json'

export const BRAND = {
  name: 'Wingpost',
  bin: 'wingpost',
  envPrefix: 'WINGPOST',
  dbFile: 'wingpost.sqlite',
  /** From package.json, so a release bumps one file. */
  version,
  image: 'ghcr.io/dinwwwh/wingpost',
  privacy: 'https://github.com/dinwwwh/wingpost/blob/main/PRIVACY.md',
} as const
