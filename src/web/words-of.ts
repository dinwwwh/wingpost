/** The words in a text file. Windows also keeps them as UTF-16 ("Unicode"), and says so at the start. */
export async function wordsOf(file: Blob) {
  const bytes = await file.arrayBuffer()
  const [a, b] = new Uint8Array(bytes)
  const as = a === 0xff && b === 0xfe ? 'utf-16le' : a === 0xfe && b === 0xff ? 'utf-16be' : 'utf-8'
  return new TextDecoder(as).decode(bytes)
}
