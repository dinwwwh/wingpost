import { siteOf } from '../../app/platforms/count'
import type { KeyField } from '../../app/platforms/types'
import { Icon } from '../ui'

/** Where the other keys are made, once the address it is a page of is typed. */
export function KeyPage({
  fields,
  typed,
}: {
  fields: Pick<KeyField, 'key' | 'page'>[]
  typed: Record<string, string | null>
}) {
  const f = fields.find((x) => x.page)
  const at = f && siteOf(typed[f.key] ?? '')
  if (!at) return null
  return (
    <a
      className="ghost key-page"
      href={new URL(f.page!.path, at).href}
      target="_blank"
      rel="noreferrer"
    >
      {f.page!.label} on {at.host} <Icon n="ext" />
    </a>
  )
}
