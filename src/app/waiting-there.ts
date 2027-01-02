type File = { url: string; alt: string | null }

/** A post that waits in another scheduler, to become a draft here. */
export type WaitingThere = {
  text: string
  at: Date | null
  /** The platform, as named there. */
  on: string
  files: File[]
  labels: string[]
  firstComment: string | null
  note?: string | null
  /** The later posts of its thread. */
  thread: { text: string; files: File[] }[]
}
