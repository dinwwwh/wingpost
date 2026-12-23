/** As people search: any case, and accents may be left out ("ca phe" finds "Cà phê", "do" "đỏ"). */
const plain = (s: string) =>
  s
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replaceAll('đ', 'd')
/** Each word of `q` is in `text`, in any order. */
export function hasWords(text: string, q: string) {
  const t = plain(text)
  return plain(q)
    .split(/\s+/)
    .every((w) => t.includes(w))
}
