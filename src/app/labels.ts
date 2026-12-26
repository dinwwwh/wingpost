export const MAX_LABELS = 10
export const MAX_LABEL = 40

/** Labels as typed ("Tips, Launch"), each once: "tips" is "Tips". */
export function labelsIn(typed: string): string[] {
  const all = new Map<string, string>()
  for (const s of typed.split(/[,\n]/).map((s) => s.trim().replace(/\s+/g, ' ')))
    if (s && !all.has(s.toLowerCase())) all.set(s.toLowerCase(), s)
  return [...all.values()]
}

export const sameLabel = (a: string, b: string) => a.toLowerCase() === b.toLowerCase()
