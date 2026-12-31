import { tzLabel } from '../lib'

// Chrome's list leaves out UTC, so it is put first.
const ZONES: string[] = (() => {
  try {
    return ['UTC', ...Intl.supportedValuesOf('timeZone').filter((z) => z !== 'UTC')]
  } catch {
    return ['UTC']
  }
})()
const ZONE_OPTIONS = ZONES.map((z) => (
  <option key={z} value={z}>
    {tzLabel(z)}
  </option>
))

/** The time zones of the world, for a select. `now`: the one picked, which this browser may not know. */
export function ZoneOptions({ now }: { now: string | null }) {
  return (
    <>
      {now && !ZONES.includes(now) && <option value={now}>{tzLabel(now)}</option>}
      {ZONE_OPTIONS}
    </>
  )
}
