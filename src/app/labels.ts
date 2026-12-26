export const MAX_LABELS = 10
export const MAX_LABEL = 40

/** Labels as typed ("Tips, Launch"), each once: "tips" is "Tips". */
export function labelsIn(typed: string): string[] {
  const all = typed.split(/[,\n]/).map((s) => s.trim().replace(/\s+/g, ' '))
  return all.filter((s, i) => s && all.findIndex((x) => sameLabel(x, s)) === i)
}

export const sameLabel = (a: string, b: string) => a.toLowerCase() === b.toLowerCase()
