import { BRAND } from '../../brand'
import type { Actor } from '../../core/auth/provider'
import { errMsg } from '../../core/errors'
import type { Instance } from '../../core/instance'
import { notify } from './push'

const LATEST = 'updates.latest'
const CHECKS = 'updates.check'

const newer = (version: string) => Bun.semver.order(version, BRAND.version) > 0

/** Whether it looks for new versions, and the newer one that is out, if any. */
export function status(inst: Instance) {
  const latest = inst.settings.get<string | null>(LATEST, null)
  return {
    checks: inst.settings.get(CHECKS, true),
    newer: latest && newer(latest) ? latest : null,
  }
}

/**
 * Asks GitHub for the newest release and tells of a newer one once. Platforms change what they
 * take, so a server nobody upgrades stops posting one day.
 */
export async function check(inst: Instance) {
  if (!status(inst).checks) return
  try {
    const res = await inst.fetch(BRAND.latest, {
      headers: { 'accept': 'application/vnd.github+json', 'user-agent': BRAND.bin },
    })
    // None is out yet.
    if (res.status === 404) return
    if (!res.ok) throw new Error(`GitHub answered with an error (${res.status}).`)
    const { tag_name } = (await res.json()) as { tag_name?: string }
    const version = /^v?(\d+\.\d+\.\d+)$/.exec(tag_name ?? '')?.[1]
    // Turned off while it was asked.
    if (!version || version === status(inst).newer || !status(inst).checks) return
    inst.settings.set(LATEST, version)
    if (!newer(version)) return
    await notify(inst, {
      title: `${BRAND.name} ${version} is out`,
      body: `You run ${BRAND.version}. See what is new and how to upgrade.`,
      url: inst.url('settings/backup'),
      tag: 'new-version',
      about: 'news',
    })
  } catch (e) {
    inst.log.warn('Could not look for a new version', errMsg(e))
  }
}

export function setChecks(inst: Instance, actor: Actor, on: boolean) {
  if (on !== status(inst).checks) {
    inst.settings.set(CHECKS, on)
    if (!on) inst.settings.delete(LATEST)
    const said = on ? 'Turned on the look for new versions' : 'Turned off the look for new versions'
    inst.audit.add(actor, 'settings.updates', said)
  }
  void check(inst)
  return { ok: true }
}
