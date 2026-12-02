/**
 * No platform asks for a longer wait than 25 h: a wait stored further off was set while the clock
 * ran ahead, and is over.
 */
export const LONGEST_WAIT_MS = 26 * 3600_000

/** `d` moved by `ms` milliseconds (negative for earlier). */
export const shift = (d: Date, ms: number) => new Date(d.getTime() + ms)
