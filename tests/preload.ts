import { afterAll } from 'bun:test'

import { stopAll } from './harness'

afterAll(stopAll)
