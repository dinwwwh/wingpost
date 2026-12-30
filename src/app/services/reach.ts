import { isIP } from 'node:net'

import type { Instance } from '../../core/instance'
import { isPrivateAddress } from '../../core/public-fetch'

/**
 * Where the public URL leads, as this server sees it: a name the internet can ask for may still lead
 * into your own network (Tailscale, or a DNS server at home, which may answer only here so).
 */
export async function reach(inst: Instance) {
  const host = inst.baseUrl.hostname
  const addrs = isIP(host) ? [host] : await inst.lookup(host).catch(() => [])
  return {
    host,
    /** The address inside your own network, if it has one. */
    inside: addrs.find(isPrivateAddress) ?? null,
    /** Claude connects to nothing else: https://claude.com/docs/connectors/building/troubleshooting */
    ipv4: addrs.some((a) => isIP(a) === 4),
  }
}
