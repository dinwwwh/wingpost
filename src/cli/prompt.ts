// Tiny interactive prompts on raw stdin: select (arrow keys), text and confirm.
// Prompts run only in a real terminal; scripts, CI and pipes get the defaults or flags.

const ESC = "\x1b[";
const dim = (s: string) => `${ESC}2m${s}${ESC}22m`;
const bold = (s: string) => `${ESC}1m${s}${ESC}22m`;
const accent = (s: string) => `${ESC}38;5;166m${s}${ESC}39m`;
const out = (s: string) => process.stdout.write(s);

/** True when we can ask: both ends are a terminal and the user did not pass --yes / --no-input. */
export const canPrompt = (flags: Record<string, unknown> = {}) =>
  !!process.stdin.isTTY && !!process.stdout.isTTY && !flags.yes && !flags["no-input"] && !process.env.CI;

/** Reads keypresses until `onKey` returns a value other than undefined. */
function keys<T>(onKey: (k: string) => T | undefined): Promise<T> {
  return new Promise((resolve) => {
    const stdin = process.stdin;
    stdin.setRawMode(true);
    stdin.resume();
    const done = (v: T) => { stdin.off("data", onData); stdin.setRawMode(false); stdin.pause(); resolve(v); };
    const onData = (buf: Buffer) => {
      const s = buf.toString("utf8");
      if (s === "\x03") { out(`${ESC}?25h\n`); process.exit(130); } // Ctrl-C
      // A paste can bring several keys at once; feed them one by one.
      for (const k of s.match(/\x1b\[[0-9;]*[A-Za-z~]|\x1bO[A-Z]|[\s\S]/gu) ?? []) {
        const v = onKey(k);
        if (v !== undefined) return done(v);
      }
    };
    stdin.on("data", onData);
  });
}

export type Choice<T extends string> = { value: T; label: string; hint?: string };

export async function select<T extends string>(question: string, choices: Choice<T>[], initial?: T): Promise<T> {
  let i = Math.max(0, choices.findIndex((c) => c.value === initial));
  const lines = choices.length + 1;
  const draw = (first = false) => {
    if (!first) out(`${ESC}${lines}A`);
    out(`${ESC}2K${accent("?")} ${bold(question)} ${dim("(↑/↓, Enter)")}\n`);
    choices.forEach((c, j) => out(`${ESC}2K${j === i ? accent("❯ " + c.label) : "  " + c.label}${c.hint ? "  " + dim(c.hint) : ""}\n`));
  };
  out(`${ESC}?25l`);
  draw(true);
  const v = await keys<T>((k) => {
    if (k === `${ESC}A` || k === "k" || k === "\x1bOA") i = (i - 1 + choices.length) % choices.length;
    else if (k === `${ESC}B` || k === "j" || k === "\x1bOB" || k === "\t") i = (i + 1) % choices.length;
    else if (/^[1-9]$/.test(k) && Number(k) <= choices.length) i = Number(k) - 1;
    else if (k === "\r" || k === "\n") return choices[i].value;
    else return undefined;
    draw();
    return undefined;
  });
  out(`${ESC}${lines}A${ESC}0J${accent("✔")} ${bold(question)} ${choices[i].label}\n${ESC}?25h`);
  return v;
}

export async function text(question: string, opts: { initial?: string; placeholder?: string; validate?: (s: string) => string | null } = {}): Promise<string> {
  let s = "";
  let err = "";
  const draw = () => {
    out(`\r${ESC}0J${accent("?")} ${bold(question)} ${s || dim(opts.initial ?? opts.placeholder ?? "")}`);
    if (err) out(`\n${ESC}31m  ${err}${ESC}39m${ESC}1A\r${ESC}${4 + question.length + s.length}C`);
  };
  draw();
  const v = await keys<string>((k) => {
    if (k === "\r" || k === "\n") {
      const val = s || opts.initial || "";
      const e = opts.validate?.(val) ?? null;
      if (e) { err = e; draw(); return undefined; }
      return val;
    }
    if (k === "\x7f" || k === "\b") s = s.slice(0, -1);
    else if (k === "\x15") s = ""; // Ctrl-U
    else if (k.length === 1 && k >= " ") s += k;
    else return undefined;
    err = "";
    draw();
    return undefined;
  });
  out(`\r${ESC}0J${accent("✔")} ${bold(question)} ${v}\n`);
  return v;
}

export async function confirm(question: string, initial = false): Promise<boolean> {
  out(`${accent("?")} ${bold(question)} ${dim(initial ? "(Y/n)" : "(y/N)")} `);
  const v = await keys<boolean>((k) => {
    if (k === "y" || k === "Y") return true;
    if (k === "n" || k === "N") return false;
    if (k === "\r" || k === "\n") return initial;
    return undefined;
  });
  out(`${v ? "yes" : "no"}\n`);
  return v;
}
