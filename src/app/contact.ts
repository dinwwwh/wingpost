// A phone number, an email address or a profile in a text, as people write them.

/**
 * With the 0 or + it starts with (0912 345 678, +84 912.345.678), or as in America
 * ((555) 123-4567). Not a price (10.500.000) or a date.
 */
const PHONE =
  /(?<![\d.,/-])(?:\(?(?:\+|00?)(?:[\s().-]{0,2}\d){8,14}|(?:1[\s.-])?\(?\d{3}\)?[\s.-]{1,2}\d{3}[\s.-]\d{4})(?!\d)/
const EMAIL = /(?<![\w.+-])[\w.+-]+@[\w-]+(?:\.[\w-]+)*\.[a-z]{2,}/i
const SOCIAL =
  /(?<![\w.@-])(?:[\w-]+\.)*(?:facebook|instagram|tiktok|twitter|x|youtube|linkedin|threads|pinterest)\.(?:com|net)(?![\w.-])/i

/** 𝗙𝗮𝗻𝗰𝘆 letters and 0️⃣9️⃣ as plain ones: spam is written with them to get past such words. */
export const plain = (text: string) => text.normalize('NFKC').replace(/[\u{FE0F}\u{20E3}]/gu, '')

export const hasPhone = (text: string) => PHONE.test(plain(text))

/** What Google may take a post down for since October 2026: anyone could have put these there. */
export const contactsIn = (text: string) =>
  [
    hasPhone(text) && 'a phone number',
    EMAIL.test(text) && 'an email address',
    SOCIAL.test(text) && 'a link to social media',
  ].filter((x) => x !== false)
