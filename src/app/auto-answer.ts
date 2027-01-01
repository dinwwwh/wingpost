/** Comments that say `word` get `answer`, or one of the `others` in turn. */
export interface WordAnswer {
  word: string
  answer: string
  others?: string[]
}

/** Every wording of the answer, the first one first. */
export const wordings = ({ answer, others = [] }: WordAnswer) => [answer, ...others]
