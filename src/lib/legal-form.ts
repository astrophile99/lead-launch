/**
 * Reads a business's legal form from its own website.
 *
 * UK companies must show their registered name and number on their website
 * (Companies Act 2006, the trading disclosure rules), so a footer line such as
 * "Smile Dental Care Ltd, registered in England and Wales, company number
 * 01234567" is the business stating its own legal form. That is the evidence
 * this looks for, and nothing weaker:
 *
 *   - the web agency's credit ("Website by Pixel Ltd") is not the practice;
 *   - a name without Ltd, LLP or PLC proves nothing either way, so it returns
 *     null rather than guessing "sole trader".
 *
 * Pure and dependency-free, so it is tested against real footer wording.
 */

export type LegalEntityHit = {
  form: "limited" | "llp";
  /** The registered name as written, e.g. "Smile Dental Care Limited". */
  name: string | null;
  /** Normalised Companies House number, e.g. "01234567" or "SC123456". */
  companyNumber: string | null;
  /** The sentence it was read from, trimmed, for the evidence field. */
  evidence: string;
};

/** Lines that credit someone else: the site's builder, host or theme. */
const CREDIT =
  /\b(website|site|web\s*design|designed|developed|built|created|powered|hosted|marketing|seo|theme)\s*(by|:)|\bdesign\s+by\b|\bin partnership with\b/i;

const SUFFIX = String.raw`(Limited|Ltd\.?|L\.?L\.?P\.?|PLC|P\.L\.C\.)`;

/**
 * A registered name ending in a company suffix. The name is up to eight
 * capitalised-ish words, so "Copyright 2024 Smile Dental Care Ltd" yields
 * "Smile Dental Care Ltd" once the leading noise is stripped.
 */
const ENTITY = new RegExp(
  String.raw`((?:[A-Z0-9&][\w&'’.\-]*\s+){0,7}?[A-Z0-9&][\w&'’.\-]*)\s+${SUFFIX}(?![a-z])`,
  "g",
);

const NUMBER =
  /\b(?:company|registered|registration|reg\.?|co\.?|crn)\s*(?:no\.?|number|num\.?|#)?\s*(?:is|:|\.|-)?\s*((?:SC|NI|OC|SO|NC|R0|FC|GE|SE)?\s?\d{6,8})\b/i;

/** "Registered in England No. 01234567": the number after a bare "No.". */
const BARE_NUMBER = /\b(?:no\.?|number)\s*:?\s*((?:SC|NI|OC|SO|NC)?\s?\d{6,8})\b/i;

const NOISE =
  /^(?:copyright|©|\(c\)|all rights reserved|\d{4}(?:\s*[-–]\s*\d{4})?|registered office|trading name of|is a trading name of|t\/a|england|wales|scotland|northern ireland|united kingdom|uk)[,.:]?\s*/i;

export function normaliseCompanyNumber(raw: string): string | null {
  const compact = raw.replace(/\s+/g, "").toUpperCase();
  const m = /^([A-Z]{2})?(\d{6,8})$/.exec(compact);
  if (!m) return null;
  if (m[1]) return m[2].length === 6 ? `${m[1]}${m[2]}` : null;
  return m[2].padStart(8, "0");
}

function cleanName(raw: string, suffix: string): string {
  let name = raw.trim();
  // Peel leading noise words one at a time: "© 2025 Copyright".
  for (let i = 0; i < 4; i++) {
    const next = name.replace(NOISE, "").trim();
    if (next === name) break;
    name = next;
  }
  return `${name} ${suffix.replace(/\.$/, "")}`.replace(/\s+/g, " ").trim();
}

function formOf(suffix: string): "limited" | "llp" {
  return /l\.?l\.?p/i.test(suffix) ? "llp" : "limited";
}

/**
 * Other companies a dental site names in passing: finance brokers, brands,
 * regulators. A sentence like "Finance is provided by Tabeo UK Ltd, which is
 * authorised and regulated by the FCA" names a company, but not the practice,
 * and taking it as the practice's own legal form would let a sole trader be
 * emailed. So such sentences are never evidence.
 */
const THIRD_PARTY =
  /authori[sz]ed and regulated|financial conduct authority|\bFCA\b|credit broker|appointed representative|finance (?:is )?(?:provided|offered|arranged)|\bfinance\b.*\bby\b|trade ?marks?|™|®|registered trademark|in association with|partner(?:ed)? with|accredited by|member of the|sponsored by|insurance|insurer/i;

const GENERIC = new Set([
  "dental", "dentist", "dentists", "dentistry", "clinic", "clinics", "practice", "practices", "care",
  "centre", "center", "surgery", "surgeries", "health", "healthcare", "group", "studio", "services",
  "the", "and", "of", "in", "at", "on", "for", "uk", "ltd", "limited", "llp", "plc", "co", "company",
  "family", "smile", "smiles",
]);

function tokens(value: string): string[] {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9& ]/g, " ")
    .split(/\s+/)
    .filter(Boolean);
}

/**
 * True when a registered name plausibly belongs to this business: one name
 * contains the other, or they share a word that is not generic.
 * "Trinity House Dental Care" and "Trinity Dental Limited" share "trinity";
 * "Smile Dental Care" and "Align Technology Ltd" share nothing.
 */
export function namesMatch(entityName: string, businessName: string): boolean {
  const e = tokens(entityName).filter((t) => !["ltd", "limited", "llp", "plc"].includes(t));
  const b = tokens(businessName);
  const ej = e.join(" ");
  const bj = b.join(" ");
  if (ej.length > 3 && bj.length > 3 && (ej.includes(bj) || bj.includes(ej))) return true;
  const distinctive = new Set(b.filter((t) => t.length >= 3 && !GENERIC.has(t)));
  return e.some((t) => distinctive.has(t));
}

/**
 * The practice's own legal entity, if its site states one.
 *
 * A registered name counts only with corroboration: a company number in the
 * same sentence, the words of a registration statement ("registered in
 * England", "registered office", "company number", "data controller"), or a
 * name that matches the business's own. A bare "Something Ltd" elsewhere on
 * the page is far more often a supplier than the practice.
 */
export function findLegalEntity(text: string, businessName?: string | null): LegalEntityHit | null {
  const sentences = text
    .replace(/\s+/g, " ")
    // Sentence ends, but not the dot of "No." or "Co.", which would cut a
    // company number off from the words that introduce it.
    .split(/(?<=[.!?|·•])(?<!\b(?:No|Co|Reg|Nos|St|Dr)\.)\s+|\s{2,}|\s[|·•]\s/i)
    .map((s) => s.trim())
    .filter((s) => s.length > 3 && s.length < 400);

  const hits: (LegalEntityHit & { score: number })[] = [];
  const numbers: string[] = [];
  const REGISTRATION = /registered (?:in|office|number|no|company)|company (?:no|number|registration|reg)|registration (?:no|number)|data controller|trading name of|trading as/i;

  for (const whole of sentences) {
    // Keep what comes before an agency credit: "© 2025 Smile Ltd Website by
    // Pixel Ltd" still names the practice, and only the practice.
    const creditAt = whole.search(CREDIT);
    const sentence = (creditAt >= 0 ? whole.slice(0, creditAt) : whole).trim();
    if (sentence.length < 4 || THIRD_PARTY.test(sentence)) continue;

    const numberMatch =
      NUMBER.exec(sentence) ?? (/registered|company/i.test(sentence) ? BARE_NUMBER.exec(sentence) : null);
    const companyNumber = numberMatch ? normaliseCompanyNumber(numberMatch[1]) : null;
    if (companyNumber) numbers.push(companyNumber);
    const registration = REGISTRATION.test(sentence);

    ENTITY.lastIndex = 0;
    let m: RegExpExecArray | null;
    let found = false;
    while ((m = ENTITY.exec(sentence))) {
      const name = cleanName(m[1], m[2]);
      if (name.split(" ").length < 2) continue;
      const matches = businessName ? namesMatch(name, businessName) : false;
      if (!companyNumber && !registration && !matches) continue;
      found = true;
      let score = 1;
      if (companyNumber) score += 2;
      if (registration) score += 1;
      if (matches) score += 3;
      hits.push({ form: formOf(m[2]), name, companyNumber, evidence: sentence.slice(0, 300), score });
    }

    // "Company number 01234567" with no suffixed name in the same sentence is
    // still a company: only companies and LLPs have one.
    if (!found && companyNumber && /company|registered/i.test(sentence)) {
      hits.push({
        form: /^(OC|SO|NC)/.test(companyNumber) ? "llp" : "limited",
        name: null,
        companyNumber,
        evidence: sentence.slice(0, 300),
        score: 2,
      });
    }
  }

  if (hits.length === 0) return null;
  hits.sort((a, b) => b.score - a.score);
  const best = hits[0];
  // A number found elsewhere on the page can complete a name found alone.
  const number = best.companyNumber ?? numbers[0] ?? null;
  return { form: best.form, name: best.name, companyNumber: number, evidence: best.evidence };
}
