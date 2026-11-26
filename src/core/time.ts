/** `d` moved by `ms` milliseconds (negative for earlier). */
export const shift = (d: Date, ms: number) => new Date(d.getTime() + ms)
