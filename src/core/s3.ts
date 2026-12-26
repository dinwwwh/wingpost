// Talking to S3-compatible storage: every step in time, and files of any size.
import type { S3Client, S3File } from 'bun'

import { UserError } from './errors'

/** How long a platform or storage may take to answer (an Instance has it). */
type Patience = { upstreamTimeoutMs: number }

/**
 * Storage that stops answering fails the backup instead of holding it, and every one after it,
 * forever (Bun's S3 writer has no timeout). Each step may take five times the usual wait: a part
 * is 8 MB, which a slow line takes a while to send.
 */
export function inTime<T>(p: Patience, step: T | Promise<T>): T | Promise<T> {
  // Most writes only buffer and answer at once; only a pending one needs a timer.
  if (!(step instanceof Promise)) return step
  let timer: Timer | undefined
  const stalled = new Promise<never>((_, fail) => {
    timer = setTimeout(
      () => fail(new UserError('The backup storage stopped answering. Try again later.')),
      p.upstreamTimeoutMs * 5,
    )
  })
  return Promise.race([step, stalled]).finally(() => clearTimeout(timer))
}

/** A download from storage that stops answering fails too, instead of waiting forever. */
export function watched(p: Patience, src: ReadableStream<Uint8Array>): ReadableStream<Uint8Array> {
  let timer: Timer | undefined
  const arm = (c: TransformStreamDefaultController<Uint8Array>) => {
    clearTimeout(timer)
    timer = setTimeout(
      () => c.error(new UserError('The backup storage stopped answering. Nothing was changed.')),
      p.upstreamTimeoutMs * 5,
    )
    timer.unref() // a refused file never ends: the restore command must not wait for it
  }
  return src.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      start: arm,
      transform(chunk, c) {
        arm(c)
        c.enqueue(chunk)
      },
      flush: () => clearTimeout(timer),
    }),
  )
}

/** Everything in a folder of the storage (its own files with `delimiter: '/'`), page after page. */
export async function* listAll(
  p: Patience,
  s3: S3Client,
  what: { prefix: string; delimiter?: string },
) {
  let token: string | undefined
  do {
    const r = await inTime(p, s3.list({ ...what, continuationToken: token }))
    yield* r.contents ?? []
    token = r.isTruncated ? r.nextContinuationToken : undefined
  } while (token)
}

const MB = 1024 * 1024

/** Stores `body`, of about `bytes`, and returns how many bytes it was. */
export async function send(
  p: Patience,
  to: S3File,
  body: ReadableStream<Uint8Array>,
  bytes: number,
): Promise<number> {
  // In pieces, so a large file never has to fit in memory. S3 takes at most 10,000 of them, so
  // they are larger than 8 MB once it is over some 70 GB.
  const part = Math.max(8, Math.ceil(bytes / 9000 / MB)) * MB
  const w = to.writer({ partSize: part, retry: 3 })
  let size = 0
  let held = 0
  for await (const chunk of body) {
    size += chunk.length
    held += chunk.length
    await inTime(p, w.write(chunk))
    // write() only buffers: wait for each part to go out before reading more (two parts held
    // at once doubled the memory a backup takes).
    if (held >= part) {
      await inTime(p, w.flush())
      held = 0
    }
  }
  // A failed multipart upload can still end, with nothing stored.
  if ((await inTime(p, w.end())) !== size)
    throw new UserError('The backup storage did not keep the whole backup. Try again later.')
  return size
}
