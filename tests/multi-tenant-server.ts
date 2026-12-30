// Proof that swapping only the auth/provider layer makes Wingpost multi-tenant.
// Every tenant gets its own Instance and its own data folder under ROOT, served at /t/<id>/.
// No app or core code changes; this file only implements AuthProvider differently.
import { join } from 'node:path'

import { wingpostApp } from '../src/app'
import { appRoutes } from '../src/app/http'
import { router } from '../src/app/router'
import { titleOf } from '../src/app/services/link-titles'
import { actorFromRequest, type AuthProvider } from '../src/core/auth/provider'
import { Instance } from '../src/core/instance'
import { createFetchHandler } from '../src/core/server'
import { loadWebAssets } from '../src/web/assets'

const ROOT = process.env.MT_ROOT!
const PORT = Number(process.env.MT_PORT)
const origin = `http://127.0.0.1:${PORT}`
const tenants = new Map<string, Instance>()

function tenant(id: string) {
  let inst = tenants.get(id)
  if (!inst) {
    inst = new Instance({
      dataDir: join(ROOT, id),
      baseUrl: `${origin}/t/${id}/`,
      app: wingpostApp,
      quiet: true,
    })
    inst.jobs.start(200)
    tenants.set(id, inst)
  }
  return inst
}

const provider: AuthProvider = {
  route(req) {
    const m = new URL(req.url).pathname.match(/^\/t\/([a-z0-9-]+)(\/.*)?$/)
    if (!m) return null
    return { inst: tenant(m[1]), path: (m[2] ?? '/').slice(1) }
  },
  actor: (inst, req) => actorFromRequest(inst, req),
}

const app = createFetchHandler({
  provider,
  router,
  routes: appRoutes,
  web: await loadWebAssets(),
  titleOf,
})

Bun.serve({
  port: PORT,
  hostname: '127.0.0.1',
  fetch(req) {
    const u = new URL(req.url)
    // Stand-in for a paid edition's sign-up flow: mint a code for a tenant.
    if (u.pathname === '/_admin/code') {
      const { code } = tenant(u.searchParams.get('tenant')!).auth.createCode(
        (u.searchParams.get('scope') as any) ?? 'full',
        'Owner',
      )
      return Response.json({ code })
    }
    return app(req)
  },
})
console.log('ready')
