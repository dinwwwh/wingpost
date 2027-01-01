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

/** What one has after labels are put on and taken off. */
export const relabelled = (had: string[], put: string[], off: string[]) =>
  labelsIn([...had.filter((l) => !off.some((x) => sameLabel(x, l))), ...put].join())

/** What a file in the library is found by. */
export const fileWords = (m: { name: string; alt: string; labels: string[] }) =>
  [m.name, m.alt, ...m.labels].join(' ')

const plain = (s: string) => s.normalize('NFC').toLowerCase()
export const sameLabel = (a: string, b: string) => plain(a) === plain(b)
