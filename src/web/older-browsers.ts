// What the app uses that an iPhone or iPad which stops at iOS 16 (Safari 16.4 to 17.3) lacks: without
// it the app does not open there. Imported before anything else.

URL.parse ??= (url, base) => {
  try {
    return new URL(url, base)
  } catch {
    return null
  }
}
URL.canParse ??= (url, base) => !!URL.parse(url, base)

Map.groupBy ??= <K, T>(items: Iterable<T>, keyOf: (item: T, i: number) => K) => {
  const groups = new Map<K, T[]>()
  let i = 0
  for (const x of items) {
    const key = keyOf(x, i++)
    const group = groups.get(key)
    if (group) group.push(x)
    else groups.set(key, [x])
  }
  return groups
}

AbortSignal.any ??= (signals: Iterable<AbortSignal>) => {
  const either = new AbortController()
  for (const s of signals) {
    if (s.aborted) either.abort(s.reason)
    s.addEventListener('abort', () => either.abort(s.reason), { signal: either.signal })
  }
  return either.signal
}
