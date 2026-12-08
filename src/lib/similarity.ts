/**
 * How alike two emails are, ignoring the parts that are meant to be the same.
 *
 * Every email shares a sign-off, an opt-out line, an offer and a call to
 * action, by design. What must differ is everything else: the observation,
 * what it costs this practice, and how that is said. So those shared lines
 * are removed first, and what is left is compared as overlapping three-word
 * runs (shingles): two emails written from the same template share most of
 * their runs, two written for different businesses share few.
 */

export const SIMILARITY_LIMIT = 0.5;

const normalise = (s: string) =>
  s
    .toLowerCase()
    .replace(/[’']/g, "'")
    .replace(/[^a-z0-9' ]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();

/** The email's own words: boilerplate lines and greetings removed. */
export function distinctiveWords(text: string, boilerplate: string[] = []): string[] {
  const drop = new Set(boilerplate.map(normalise).filter((b) => b.length > 0));
  const lines = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
    .filter((l) => !/^(hi|hello|dear|hey)\b[^.!?]{0,40},?$/i.test(l))
    .filter((l) => !drop.has(normalise(l)));
  let body = normalise(lines.join(" "));
  // A boilerplate sentence woven into a paragraph is removed too.
  for (const b of drop) {
    if (b.split(" ").length >= 4) body = body.split(b).join(" ");
  }
  return body.split(" ").filter(Boolean);
}

export function shingles(words: string[], size = 3): Set<string> {
  const out = new Set<string>();
  if (words.length < size) {
    if (words.length) out.add(words.join(" "));
    return out;
  }
  for (let i = 0; i + size <= words.length; i++) out.add(words.slice(i, i + size).join(" "));
  return out;
}

export function jaccard(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 && b.size === 0) return 0;
  let shared = 0;
  for (const x of a) if (b.has(x)) shared += 1;
  return shared / (a.size + b.size - shared);
}

/** 0 (nothing alike) to 1 (the same words), boilerplate excluded. */
export function similarity(a: string, b: string, boilerplate: string[] = []): number {
  return jaccard(shingles(distinctiveWords(a, boilerplate)), shingles(distinctiveWords(b, boilerplate)));
}

/** The runs two emails share, longest-lived first: what to tell a model to avoid. */
export function sharedPhrases(a: string, b: string, boilerplate: string[] = [], limit = 12): string[] {
  const sa = shingles(distinctiveWords(a, boilerplate));
  const sb = shingles(distinctiveWords(b, boilerplate));
  return [...sa].filter((x) => sb.has(x)).slice(0, limit);
}
