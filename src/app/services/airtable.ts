// A plan kept in Airtable: the rows of a table as the cells of a spreadsheet.
import { unparse } from 'papaparse'

import { errMsg, UserError } from '../../core/errors'
import type { Instance } from '../../core/instance'
import { FILES, isOver, LINK_TO_IT, named, OUT, ROW, STATUS, TICKED } from '../plan/columns'
import type { InAirtable } from '../plan/links'
import { jsonOrThrow } from '../platforms/types'

const API = 'https://api.airtable.com/v0'
const DAY = 24 * 3600_000
/** More than anyone plans. */
const MOST_ROWS = 5000

type Field = {
  id: string
  name: string
  type: string
  options?: { choices?: { name: string }[]; linkedTableId?: string }
}
type Table = { id: string; name: string; primaryFieldId: string; fields: Field[] }
type Row = { id: string; fields: Record<string, unknown> }

/** What says nothing about a post, such as who made the row. */
const NOT_SAID =
  /^((created|lastModified)(Time|By)|(single|multiple)Collaborators?|autoNumber|button|count)$/

/** Kept for a while, as its free plan allows 1,000 requests a month. */
const bases = new Map<string, Base>()
type Base = {
  at: number
  tables: Table[]
  /** The names of rows that others link to, such as your channels. */
  names: Map<string, string>
}

function asker(inst: Instance, key: string) {
  const ask = async (path: string, fields?: object, tries = 2): Promise<any> => {
    const res = await inst.fetch(`${API}/${path}`, {
      method: fields ? 'PATCH' : 'GET',
      headers: { 'authorization': `Bearer ${key}`, 'content-type': 'application/json' },
      body: fields && JSON.stringify({ fields }),
    })
    if (res.status === 429) {
      if ((await res.clone().text()).includes('BILLING_LIMIT'))
        throw new UserError(
          'Airtable takes no more requests this month: its free plan allows 1,000. Wingpost goes on next month.',
        )
      if (tries > 1) {
        await Bun.sleep(Math.min(+(res.headers.get('retry-after') ?? 30) || 30, 60) * 1000)
        return ask(path, fields, tries - 1)
      }
    }
    if (res.status === 401)
      throw new UserError(
        'Airtable does not know this token. Copy it again, or make a new one there.',
        'FORBIDDEN',
      )
    if (!fields && (res.status === 403 || res.status === 404))
      throw new UserError(
        'Airtable does not show this table to your token. Edit the token there: add this base under Access, and the scopes data.records:read and schema.bases:read.',
        'FORBIDDEN',
      )
    return jsonOrThrow(res, 'Airtable')
  }
  return ask
}
type Ask = ReturnType<typeof asker>

async function lookAt(ask: Ask, base: string, table: string, anew = false) {
  let now = bases.get(base)
  if (!now || anew || Date.now() - now.at > DAY) {
    const { tables } = await ask(`meta/bases/${base}/tables`)
    now = { at: Date.now(), tables, names: new Map() }
    bases.set(base, now)
  }
  return { ...now, its: now.tables.find((t) => t.id === table) }
}

async function rowsOf(ask: Ask, path: string, query: Record<string, string | undefined>) {
  const rows: Row[] = []
  const q = new URLSearchParams(Object.entries(query).flatMap(([k, v]) => (v ? [[k, v]] : [])))
  for (;;) {
    const page: { records: Row[]; offset?: string } = await ask(`${path}?${q}`)
    rows.push(...page.records)
    if (!page.offset || rows.length >= MOST_ROWS) return rows
    q.set('offset', page.offset)
  }
}

/** A formula for the rows that may still go out: each hundred rows is a request. */
function notOut(fields: Field[]) {
  const quoted = (name: string) => `"${name.replace(/[\\"]/g, '\\$&')}"`
  const field = (f: Field) => `{${f.name.replace(/[\\}]/g, '\\$&')}}`
  const over = fields.flatMap((f) =>
    f.type === 'singleSelect' && STATUS.test(named(f.name))
      ? (f.options?.choices ?? [])
          .filter((o) => isOver(named(f.name), o.name))
          .map((o) => `${field(f)}!=${quoted(o.name)}`)
      : f.type === 'checkbox' && TICKED.test(named(f.name))
        ? [`NOT(${field(f)})`]
        : [],
  )
  const days = fields.filter((f) => /^date(Time)?$/.test(f.type))
  const old = days.map(
    (f) => `IF(${field(f)},IS_BEFORE(${field(f)},DATEADD(TODAY(),-30,"days")),0)`,
  )
  // Of several dates, one may be when its photos were due.
  if (old.length) over.push(`NOT(AND(${old.join()}))`)
  return over.length ? `AND(${over.join()})` : undefined
}

function said(v: unknown, names: Base['names']): string {
  if (Array.isArray(v))
    return v
      .map((x) => said(x, names))
      .filter(Boolean)
      .join(', ')
  if (v === true) return 'Yes'
  if (typeof v === 'string') return names.get(v) ?? v
  if (typeof v === 'number') return `${v}`
  // Words an AI wrote there, or a barcode.
  const { value, text } = (v ?? {}) as { value?: unknown; text?: unknown }
  return [value, text].find((x) => typeof x === 'string') ?? ''
}

/** The name and the rows of a table, asked with a token of the person's own. */
export async function fromAirtable(inst: Instance, { base, table, view }: InAirtable, key: string) {
  const ask = asker(inst, key)
  try {
    let at = await lookAt(ask, base, table)
    if (!at.its) at = await lookAt(ask, base, table, true)
    if (!at.its) throw new UserError('Airtable has no such table any more.')
    const path = `${base}/${table}`
    const planned = (fields: Field[]) =>
      rowsOf(ask, path, { view, filterByFormula: notOut(fields) })
    let rows = await planned(at.its.fields).catch(async (e) => {
      // A column it asks for may have another name now.
      if (e instanceof UserError) throw e
      at = await lookAt(ask, base, table, true)
      if (!at.its) throw e
      return planned(at.its.fields)
    })
    // All are out: that is not the same as an empty table.
    if (!rows.length) rows = await rowsOf(ask, path, { view, maxRecords: '100' })
    // A column is new, or has another name now.
    const known = new Set(at.its.fields.map((f) => f.name))
    if (rows.some((r) => Object.keys(r.fields).some((name) => !known.has(name))))
      at = await lookAt(ask, base, table, true)
    const { its, tables, names } = at
    if (!its) throw new UserError('Airtable has no such table any more.')

    for (const { name, type, options } of its.fields) {
      if (type !== 'multipleRecordLinks' || !options?.linkedTableId) continue
      const ids = rows.flatMap((r) => (r.fields[name] as string[] | undefined) ?? [])
      if (ids.every((id) => names.has(id))) continue
      const other = tables.find((t) => t.id === options.linkedTableId)
      const title = other?.fields.find((f) => f.id === other.primaryFieldId)?.name
      if (!other || !title) continue
      const linked = await rowsOf(ask, `${base}/${other.id}`, { 'fields[]': title })
      for (const r of linked) names.set(r.id, said(r.fields[title], names))
      // Gone meanwhile, or without a name.
      for (const id of ids) if (!names.has(id)) names.set(id, '')
    }

    const fields = its.fields.filter(
      ({ name, type }) =>
        !NOT_SAID.test(type) &&
        (type !== 'multipleAttachments' || !/thumb|cover|preview/i.test(name)),
    )
    const heads = fields.map(({ name, type }) =>
      type === 'multipleAttachments' && !FILES.test(named(name)) ? `Media (${name})` : name,
    )
    const lines = rows.map((r) => [
      ...fields.map(({ name, type }) =>
        type === 'multipleAttachments'
          ? // The links are new ones each time: the id tells whether it is the same file.
            ((r.fields[name] as { id: string; url: string }[] | undefined) ?? [])
              .map((f) => `${f.url}#${f.id}`)
              .join('\n')
          : said(r.fields[name], names),
      ),
      r.id,
    ])
    return { name: its.name, tabs: [{ name: its.name, csv: unparse([[...heads, ROW], ...lines]) }] }
  } catch (e) {
    throw e instanceof UserError ? e : new UserError(errMsg(e), 'BAD_REQUEST', undefined, e)
  }
}

/** Says on a row that its post is out, where it has a status or a box for that, and a place for the link. */
export async function markInAirtable(
  inst: Instance,
  { base, table }: InAirtable,
  key: string,
  row: string,
  link: string | null,
) {
  const ask = asker(inst, key)
  const { its } = await lookAt(ask, base, table)
  const { fields: now }: Row = await ask(`${base}/${table}/${row}`)
  const set: Record<string, unknown> = {}
  for (const { name, type, options } of its?.fields ?? []) {
    const out = options?.choices?.find((o) => OUT.test(o.name))
    if (type === 'singleSelect' && STATUS.test(named(name)) && out) set[name] = out.name
    else if (type === 'checkbox' && TICKED.test(named(name))) set[name] = true
    else if (type === 'url' && !now[name] && link && LINK_TO_IT.test(named(name))) set[name] = link
  }
  if (Object.keys(set).length) await ask(`${base}/${table}/${row}`, set)
}
