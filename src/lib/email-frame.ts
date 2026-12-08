/**
 * The fixed frame around every outreach email: greeting, call to action,
 * sign-off, opt-out line and, where the law asks for one, a postal address.
 *
 * The model writes only what has to differ between businesses: the problem,
 * what it costs them, and the offer for this practice. The frame is the
 * sender's own words, added here word for word, so it is never paraphrased,
 * never invented, and never left out.
 */

export type EmailFrame = {
  /** "Dr Smith"; null greets with "Hi there,". */
  greetingName: string | null;
  /** The ask (first email) or the closing line (follow-up). */
  cta: string | null;
  senderName: string;
  /** "Northwind Studio · northwind.example"; empty on a follow-up. */
  companyLine: string;
  optOutLine: string | null;
  postalAddress: string | null;
};

export const FOLLOW_UP_CLOSING =
  "If now isn't the right time, no problem. Just let me know and I'll leave it there.";

const GREETING = /^(hi|hello|dear|hey|good (morning|afternoon|evening))\b[^\n]{0,60}[,.!:]?\s*$/i;
const SIGN_OFF =
  /^(best|best regards|kind regards|regards|warm regards|many thanks|thanks|thank you|cheers|all the best|best wishes|sincerely|yours sincerely|speak soon)[,.!]?\s*$/i;

const norm = (s: string) =>
  s
    .toLowerCase()
    .replace(/[’']/g, "'")
    .replace(/[^a-z0-9' ]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();

/** Every line of the frame, for removing them from text a model or a person wrote. */
export function frameLines(f: EmailFrame): string[] {
  return [
    f.cta,
    f.senderName,
    f.companyLine,
    f.optOutLine,
    ...(f.postalAddress ?? "").split(/\r?\n/),
    FOLLOW_UP_CLOSING,
  ]
    .map((l) => (l ?? "").trim())
    .filter(Boolean);
}

/**
 * The part of an email that belongs to this business alone: greeting,
 * sign-off and every frame line removed. Used on model output (which sometimes
 * adds its own "Hi" and "Best,") and on a whole email being refined.
 */
export function coreOf(text: string, lines: string[]): string {
  const drop = new Set(lines.map(norm).filter(Boolean));
  let rows = text.replace(/\r\n?/g, "\n").split("\n").map((l) => l.replace(/\s+$/, ""));
  while (rows.length && !rows[0].trim()) rows.shift();
  if (rows.length && GREETING.test(rows[0].trim())) rows.shift();
  const cut = rows.findIndex((l) => SIGN_OFF.test(l.trim()));
  if (cut >= 0) rows = rows.slice(0, cut);
  rows = rows.filter((l) => !drop.has(norm(l)));
  return rows
    .join("\n")
    .replace(/\s+[—–]\s+/g, ", ")
    .replace(/—/g, ", ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

export function assembleEmail(core: string, f: EmailFrame): string {
  const signature = [f.senderName, f.companyLine]
    .map((s) => s.trim())
    .filter(Boolean)
    .join("\n");
  return [
    `Hi ${f.greetingName?.trim() || "there"},`,
    core.trim(),
    f.cta?.trim(),
    signature,
    f.optOutLine?.trim(),
    f.postalAddress?.trim(),
  ]
    .filter((s): s is string => Boolean(s))
    .join("\n\n");
}

/** A contact name fit for a greeting, or null. */
export function greetingNameFrom(name: string | null | undefined): string | null {
  const v = (name ?? "").replace(/\s+/g, " ").trim();
  if (!v || v.length > 40 || /[@<>{}]/.test(v)) return null;
  return v;
}
