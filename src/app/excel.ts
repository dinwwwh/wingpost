import { unparse } from 'papaparse'
import read, { type CellValue } from 'read-excel-file/universal-single-thread'

/** One sheet of a spreadsheet, or all there is. */
export type Tab = { name: string; csv: string }

/** What a cell shows. Excel keeps a time as one on the last day of 1899, and has no time zones. */
function shown(c: CellValue | null) {
  if (!(c instanceof Date)) return typeof c === 'boolean' ? (c ? 'TRUE' : 'FALSE') : `${c ?? ''}`
  // Kept as part of a day, so 8:00 can come a moment early.
  const [date, time] = new Date(Math.round(+c / 60_000) * 60_000).toISOString().split(/T|:00\./)
  return c.getUTCFullYear() < 1905 ? time : time === '00:00' ? date : `${date} ${time}`
}

/** The sheets of an Excel file (.xlsx). */
export async function tabsIn(file: Blob): Promise<Tab[]> {
  const sheets = await read(file)
  return sheets.map((s) => ({
    name: s.sheet,
    csv: unparse(s.data.map((r) => r.map(shown))),
  }))
}
