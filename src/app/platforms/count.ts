// Character counts the way each platform counts them. Shared by the server and the composer.

const seg = new Intl.Segmenter();
export const graphemes = (s: string) => { let n = 0; for (const _ of seg.segment(s)) n++; return n; };

// twitter-text v3: these ranges weigh 1, everything else 2 (so CJK, Vietnamese letters like ế or ộ,
// and most symbols count double). Each emoji counts 2 whatever its length; each link counts 23.
const LIGHT: [number, number][] = [[0, 4351], [8192, 8205], [8208, 8223], [8242, 8247]];
const TLDS = "com|net|org|io|co|app|dev|me|vn|info|ai|gg|tv|ly|xyz|so|to|us|uk|de|fr|jp|edu|gov|blog|news|shop|site|link|page";
const LINK = new RegExp(`(?:https?://\\S+)|(?:\\b(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\\.)+(?:${TLDS})\\b(?:/\\S*)?)`, "giu");
const EMOJI = /\p{Extended_Pictographic}|\p{Regional_Indicator}|⃣/u;

function weigh(text: string): number {
  let n = 0;
  for (const { segment } of seg.segment(text)) {
    if (EMOJI.test(segment)) { n += 2; continue; }
    for (const ch of segment) {
      const c = ch.codePointAt(0)!;
      n += LIGHT.some(([a, b]) => c >= a && c <= b) ? 1 : 2;
    }
  }
  return n;
}

export function countX(text: string): number {
  const t = text.normalize("NFC");
  let n = 0, last = 0;
  for (const m of t.matchAll(LINK)) { n += weigh(t.slice(last, m.index)) + 23; last = m.index! + m[0].length; }
  return n + weigh(t.slice(last));
}

export function countFor(id: string, text: string) {
  return id === "x" ? countX(text) : graphemes(text);
}
