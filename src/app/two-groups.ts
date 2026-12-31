/** Two groups that these channels are in, when they have none in common: two clients, say. */
export function twoGroups<G extends { channels: string[] }>(all: G[], ids: string[]) {
  const grouped = ids
    .map((id) => all.filter((g) => g.channels.includes(id)))
    .filter((gs) => gs.length)
  const other = grouped.find((gs) => !gs.some((g) => grouped[0].includes(g)))
  return other && [grouped[0][0], other[0]]
}
