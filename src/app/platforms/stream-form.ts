// Quotes and line breaks in a name are sent escaped, as browsers do.
const esc = (s: string) => s.replace(/"/g, '%22').replace(/\r/g, '%0D').replace(/\n/g, '%0A')

/**
 * A form as a request body that reads its files from disk while it is sent. Bun's own form body
 * holds every file in memory first, at about 1.3 times its size. The length is known, so it
 * goes without chunked encoding.
 */
export function streamForm(fd: FormData) {
  const boundary = `----wingpost${crypto.randomUUID().replaceAll('-', '')}`
  const enc = new TextEncoder()
  const parts: (Uint8Array | Blob)[] = []
  for (const [name, v] of fd) {
    const file = typeof v === 'string' ? null : v
    // A file on disk is named by its path: send only its last part (see `named`).
    const head = file
      ? `; filename="${esc(file.name.split('/').pop()!)}"\r\nContent-Type: ${file.type || 'application/octet-stream'}`
      : // Tumblr takes the words of a post so, before its files.
        name === 'json'
        ? '\r\nContent-Type: application/json'
        : ''
    parts.push(
      enc.encode(
        `--${boundary}\r\nContent-Disposition: form-data; name="${esc(name)}"${head}\r\n\r\n`,
      ),
      file ?? enc.encode(v as string),
      enc.encode('\r\n'),
    )
  }
  parts.push(enc.encode(`--${boundary}--\r\n`))
  const length = parts.reduce((n, p) => n + (p instanceof Uint8Array ? p.byteLength : p.size), 0)
  let file: ReadableStreamDefaultReader<Uint8Array> | null = null
  const body = new ReadableStream<Uint8Array>({
    // One piece at a time, when the connection takes it.
    async pull(out) {
      for (;;) {
        if (file) {
          const r = await file.read()
          if (!r.done) return out.enqueue(r.value)
          file = null
        }
        const p = parts.shift()
        if (!p) return out.close()
        if (p instanceof Uint8Array) return out.enqueue(p)
        file = p.stream().getReader()
      }
    },
    cancel: () => void file?.cancel(),
  })
  return {
    body,
    headers: {
      'content-type': `multipart/form-data; boundary=${boundary}`,
      'content-length': String(length),
    },
  }
}
