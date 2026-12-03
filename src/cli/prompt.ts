// Interactive prompts, on @clack/prompts. They run only in a real terminal;
// scripts, CI and pipes get the defaults or flags instead.
import * as p from '@clack/prompts'

/** True when we can ask: both ends are a terminal and the user did not pass --yes. */
export const canPrompt = (flags: { yes?: unknown } = {}) =>
  process.stdin.isTTY &&
  process.stdout.isTTY &&
  !flags.yes &&
  // CI=false (or 0) is not a CI run.
  ['', 'false', '0'].includes(process.env.CI ?? '')

/** Thrown when Ctrl-C or Esc ends a prompt: the command stops, after its clean-up runs. */
export class Cancelled extends Error {
  constructor() {
    super('Nothing changed.')
  }
}

/** Ctrl-C or Esc in a prompt ends the command without changing anything. */
function answer<T>(v: T | symbol): T {
  if (p.isCancel(v)) throw new Cancelled()
  return v as T
}

type Choice<T extends string> = { value: T; label: string; hint?: string }

export async function select<T extends string>(
  message: string,
  choices: Choice<T>[],
  initial?: T,
): Promise<T> {
  return answer<T>(await p.select<T>({ message, options: choices as any, initialValue: initial }))
}

export async function text(
  message: string,
  opts: { initial?: string; placeholder?: string; validate?: (s: string) => string | null } = {},
): Promise<string> {
  const v = answer<string>(
    await p.text({
      message,
      placeholder: opts.initial ?? opts.placeholder,
      defaultValue: opts.initial,
      validate: opts.validate
        ? (s) => opts.validate!((s || opts.initial) ?? '') ?? undefined
        : undefined,
    }),
  )
  return (v || opts.initial) ?? ''
}

export async function confirm(message: string, initial = false): Promise<boolean> {
  return answer<boolean>(await p.confirm({ message, initialValue: initial }))
}

export async function password(message: string): Promise<string> {
  return answer<string>(await p.password({ message }))
}
