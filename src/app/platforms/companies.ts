/** A company you tag in posts on LinkedIn: its exact name there, and the number or name of its page. */
export type Company = { name: string; page: string }

/**
 * A company as typed or kept: its name, then the address of its page, or of the list of who works
 * there, which has its number.
 */
export function companyIn(typed = ''): Company | null {
  const [, name, at] = /^(.*\S)\s+(https:\/\/\S+)$/.exec(typed.trim()) ?? []
  const u = URL.parse(at ?? '')
  if (!u || !/(^|\.)linkedin\.com$/.test(u.hostname)) return null
  const page =
    /^\/(?:company|school|showcase)\/([^/]+)/.exec(u.pathname)?.[1] ??
    /\d+/.exec(u.searchParams.get('currentCompany') ?? '')?.[0]
  return page ? { name, page } : null
}
export const companyText = ({ name, page }: Company) =>
  `${name} https://www.linkedin.com/company/${page}`
/** LinkedIn itself knows a company by its number only. */
export const isNumber = (page: string) => /^\d+$/.test(page)

/** The text in pieces, each with the company it names, if any. */
export function byCompany(
  text: string,
  companies: Company[],
): { text: string; company?: Company }[] {
  if (!companies.length) return [{ text }]
  const names = companies
    .map((c) => c.name)
    // "Bun Bakery" before "Bun".
    .toSorted((a, b) => b.length - a.length)
    // Not RegExp.escape: the app runs this too, also on older phones.
    .map((n) => n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
  const re = new RegExp(`(?<![\\p{L}\\p{N}])(${names.join('|')})(?![\\p{L}\\p{N}])`, 'u')
  return text.split(re).map((said, i) => ({
    text: said,
    company: i % 2 ? companies.find((c) => c.name === said) : undefined,
  }))
}
