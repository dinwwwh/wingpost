import type { Actor } from '../../core/auth/provider'
import type { Instance } from '../../core/instance'

/** What every service function gets: the instance (its db, files, jobs) and who is acting. */
export type Svc = { inst: Instance; actor: Actor }
