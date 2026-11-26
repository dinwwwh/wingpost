// Every user-visible name of the product lives here, so a rename is one edit.
export const BRAND = {
  name: "Wingpost",
  bin: "wingpost",
  envPrefix: "WINGPOST",
  dbFile: "wingpost.sqlite",
  version: "0.1.0",
} as const;

export const env = (key: string): string | undefined => process.env[`${BRAND.envPrefix}_${key}`];
