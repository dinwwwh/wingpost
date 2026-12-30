export const MAX_LABELS = 10
export const MAX_LABEL = 40

/** Labels as typed ("Tips, Launch"), each once: "tips" is "Tips", in whichever way its accents are written. */
export function labelsIn(typed: string): string[] {
  const all = new Map<string, string>()
  for (const s of typed
    .normalize('NFC')
    .split(/[,\n]/)
    .map((s) => s.trim().replace(/\s+/g, ' ')))
    if (s && !all.has(s.toLowerCase())) all.set(s.toLowerCase(), s)
  return [...all.values()]
}

const plain = (s: string) => s.normalize('NFC').toLowerCase()
export const sameLabel = (a: string, b: string) => plain(a) === plain(b)
