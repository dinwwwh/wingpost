// Bun's toMatchObject takes any date for any other (1.5.0), so an object with a date in it is
// compared once more.
import { expect } from 'bun:test'

const matchers = Object.getPrototypeOf(expect({}))
const matchObject = matchers.toMatchObject

const hasDate = (x: unknown): boolean =>
  x instanceof Date || (!!x && typeof x === 'object' && Object.values(x).some(hasDate))
const containing = (x: unknown): unknown => {
  if (Array.isArray(x)) return x.map(containing)
  if (Object.prototype.toString.call(x) !== '[object Object]') return x
  return expect.objectContaining(
    Object.fromEntries(Object.entries(x as object).map(([k, v]) => [k, containing(v)])),
  )
}

matchers.toMatchObject = function (want: object) {
  const done = matchObject.call(this, want)
  if (!hasDate(want)) return done
  const dates = () => this.toEqual(containing(want))
  // After .resolves it is a promise.
  return done instanceof Promise ? done.then(dates) : dates()
}
