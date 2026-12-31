import { firstLink } from './platforms/count'

/**
 * Where a post leads to on the links page: the address given for that, else the first link in what
 * it says on any channel.
 */
export const pageLinkOf = (p: {
  bioLink: string | null
  text: string
  overrides: Record<string, string | null>
}) =>
  p.bioLink ?? [p.text, ...Object.values(p.overrides)].flatMap((t) => firstLink(t ?? '') ?? [])[0]
