/**
 * The languages that the server can write a date or a price in. The build keeps only these, and
 * one it does not have would end the program: so never give `Intl` a language without `known`.
 */
export const LANGUAGES =
  'ar bg bn ca cs da de el en es et eu fa fi fil fr gl he hi hr hu id it ja ko lt lv ms nb nl no pl pt ro ru sk sl sr sv ta th tr uk ur vi zh'.split(
    ' ',
  )

/** A language such as `fr-CA`, or English if it is not one of these. */
export const known = (lang = 'en') =>
  /^[a-z]{2,3}(-[a-z]{4})?(-([a-z]{2}|\d{3}))?$/i.test(lang) &&
  LANGUAGES.includes(lang.split('-', 1)[0].toLowerCase())
    ? lang
    : 'en'
