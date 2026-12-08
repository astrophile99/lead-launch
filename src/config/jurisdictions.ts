/**
 * Cold B2B email, country by country.
 *
 * Client-safe: the discovery wizard shows the rule for the country being
 * searched before a single lead is fetched, so nobody collects a list they
 * are not allowed to write to.
 *
 * These are plain-language summaries of each country's rules as they apply to
 * a small studio emailing a business it found online. They are a guard rail,
 * not legal advice: the source is linked beside each one, and a country can be
 * switched on or off in Settings once its rules have been checked.
 *
 * The verdict is deliberately strict. Where a rule depends on something the
 * app cannot see, the email is held until a person confirms it; where a
 * country is not listed, email there is held until it is allowed by hand.
 */

export const LEGAL_FORMS = [
  "limited",
  "llp",
  "public_body",
  "sole_trader",
  "partnership",
  "unknown",
] as const;

export type LegalForm = (typeof LEGAL_FORMS)[number];

export const LEGAL_FORM_LABEL: Record<LegalForm, string> = {
  limited: "Limited company",
  llp: "LLP",
  public_body: "Public body (e.g. NHS)",
  sole_trader: "Sole trader",
  partnership: "Partnership",
  unknown: "Not checked",
};

/** Forms that are a "corporate subscriber" under UK and Irish rules. */
export const CORPORATE_FORMS: LegalForm[] = ["limited", "llp", "public_body"];

export type EmailRule =
  /** Opt-out model: allowed with identification and a working opt-out. */
  | "allowed"
  /** Allowed to companies and LLPs; sole traders and partnerships need consent. */
  | "corporate-only"
  /** Allowed only where the business published the address itself, and the email is relevant to its work. */
  | "published-and-relevant"
  /** Prior consent needed, businesses included. No cold email. */
  | "consent";

export type Jurisdiction = {
  code: string;
  name: string;
  /** Lower-case names a campaign or a business record might use. */
  aliases: string[];
  law: string;
  rule: EmailRule;
  /** One sentence a non-lawyer can act on. */
  summary: string;
  /** What every email there must carry. */
  mustInclude: string[];
  /** A postal address in the email is required (US, Canada) or expected. */
  needsPostalAddress: boolean;
  /** The national company register, where checking legal form is the test. */
  registerUrl?: string;
  sourceUrl: string;
  /** Telephone rules, for the "call instead" path. */
  callNote?: string;
};

export const JURISDICTIONS: Jurisdiction[] = [
  {
    code: "GB",
    name: "United Kingdom",
    aliases: ["uk", "united kingdom", "great britain", "britain", "england", "scotland", "wales", "northern ireland", "gb"],
    law: "PECR (regulation 22), ICO guidance",
    rule: "corporate-only",
    summary:
      "Cold email is allowed to limited companies, LLPs and public bodies. Sole traders and ordinary partnerships need prior consent, so call or write to them instead.",
    mustInclude: ["Who you are", "A simple way to opt out, honoured for good"],
    needsPostalAddress: false,
    registerUrl: "https://find-and-update.company-information.service.gov.uk/",
    sourceUrl: "https://ico.org.uk/for-organisations/direct-marketing-and-privacy-and-electronic-communications/",
    callNote: "Before calling, check the number against TPS and CTPS (tpsonline.org.uk). Letters are outside these rules.",
  },
  {
    code: "IE",
    name: "Ireland",
    aliases: ["ireland", "ie", "republic of ireland", "eire"],
    law: "S.I. 336/2011 (regulation 13)",
    rule: "corporate-only",
    summary:
      "Cold email is allowed to companies, with an opt-out in every message. A sole trader is a natural person and needs prior consent.",
    mustInclude: ["Who you are", "A valid address to opt out to"],
    needsPostalAddress: false,
    registerUrl: "https://core.cro.ie/",
    sourceUrl: "https://www.dataprotection.ie/en/organisations/rules-electronic-and-direct-marketing",
    callNote: "Check the National Directory Database opt-out register before calling.",
  },
  {
    code: "US",
    name: "United States",
    aliases: ["us", "usa", "united states", "united states of america", "america"],
    law: "CAN-SPAM Act",
    rule: "allowed",
    summary:
      "Cold B2B email is allowed with honest headers and subject, your postal address, and an opt-out honoured within 10 business days.",
    mustInclude: ["Who you are", "Your valid postal address", "A clear way to opt out"],
    needsPostalAddress: true,
    sourceUrl: "https://www.ftc.gov/business-guidance/resources/can-spam-act-compliance-guide-business",
  },
  {
    code: "CA",
    name: "Canada",
    aliases: ["canada", "ca"],
    law: "CASL",
    rule: "published-and-relevant",
    summary:
      "Allowed only where the business published the address itself, with no notice refusing email, and the message is about its business. Every email needs your postal address and an unsubscribe.",
    mustInclude: ["Who you are", "Your mailing address", "An unsubscribe that works for 60 days"],
    needsPostalAddress: true,
    sourceUrl: "https://crtc.gc.ca/eng/com500/faq500.htm",
  },
  {
    code: "AU",
    name: "Australia",
    aliases: ["australia", "au"],
    law: "Spam Act 2003",
    rule: "published-and-relevant",
    summary:
      "Allowed where the business published the address, with no notice refusing email, and the message relates to its work. Identify yourself and include an unsubscribe.",
    mustInclude: ["Who you are", "How to contact you", "A working unsubscribe"],
    needsPostalAddress: false,
    sourceUrl: "https://www.acma.gov.au/avoid-sending-spam",
  },
  {
    code: "NZ",
    name: "New Zealand",
    aliases: ["new zealand", "nz", "aotearoa"],
    law: "Unsolicited Electronic Messages Act 2007",
    rule: "published-and-relevant",
    summary:
      "Allowed where the business published the address and the message relates to its business. Identify yourself and include a functional unsubscribe.",
    mustInclude: ["Who you are", "A functional unsubscribe"],
    needsPostalAddress: false,
    sourceUrl: "https://www.dia.govt.nz/Unsolicited-Electronic-Messages",
  },
  {
    code: "IN",
    name: "India",
    aliases: ["india", "in", "bharat"],
    law: "No email-specific statute; DPDP Act 2023 for personal data",
    rule: "allowed",
    summary:
      "There is no cold-email statute. Write to business addresses, keep personal data to what the email needs, and honour every opt-out.",
    mustInclude: ["Who you are", "A way to opt out"],
    needsPostalAddress: false,
    sourceUrl: "https://www.meity.gov.in/data-protection-framework",
    callNote: "Calls and SMS fall under TRAI's TCCCPR; check the DND registry before calling.",
  },
  {
    code: "FR",
    name: "France",
    aliases: ["france", "fr"],
    law: "CNIL guidance on B2B prospecting",
    rule: "allowed",
    summary:
      "B2B email to a professional address is allowed without consent when the offer relates to the recipient's profession, with an opt-out in every message.",
    mustInclude: ["Who you are", "A simple opt-out"],
    needsPostalAddress: false,
    sourceUrl: "https://www.cnil.fr/fr/la-prospection-commerciale-par-courrier-electronique",
  },
  {
    code: "DE",
    name: "Germany",
    aliases: ["germany", "de", "deutschland"],
    law: "UWG section 7",
    rule: "consent",
    summary: "Marketing email needs prior consent, including to businesses. Write a letter instead.",
    mustInclude: [],
    needsPostalAddress: false,
    sourceUrl: "https://www.gesetze-im-internet.de/uwg_2004/__7.html",
  },
  {
    code: "AT",
    name: "Austria",
    aliases: ["austria", "at", "osterreich", "österreich"],
    law: "TKG 2021 section 174",
    rule: "consent",
    summary: "Marketing email needs prior consent, including to businesses. Write a letter instead.",
    mustInclude: [],
    needsPostalAddress: false,
    sourceUrl: "https://www.rtr.at/TKP/was_wir_tun/telekommunikation/konsumentenservice/information/informationen_fuer_konsumenten/spam.de.html",
  },
  {
    code: "ES",
    name: "Spain",
    aliases: ["spain", "es", "espana", "españa"],
    law: "LSSI article 21",
    rule: "consent",
    summary: "Commercial email needs prior express consent, businesses included. Write a letter instead.",
    mustInclude: [],
    needsPostalAddress: false,
    sourceUrl: "https://www.boe.es/buscar/act.php?id=BOE-A-2002-13758",
  },
  {
    code: "IT",
    name: "Italy",
    aliases: ["italy", "it", "italia"],
    law: "Privacy Code article 130",
    rule: "consent",
    summary: "Marketing email needs prior consent, and the regulator applies this to businesses too.",
    mustInclude: [],
    needsPostalAddress: false,
    sourceUrl: "https://www.garanteprivacy.it/",
  },
  {
    code: "NL",
    name: "Netherlands",
    aliases: ["netherlands", "nl", "the netherlands", "holland", "nederland"],
    law: "Telecommunicatiewet article 11.7",
    rule: "consent",
    summary:
      "Unsolicited commercial email needs prior consent, and since 2009 that covers businesses as well. Write a letter instead.",
    mustInclude: [],
    needsPostalAddress: false,
    sourceUrl: "https://www.acm.nl/en/consumers/telephone-internet-and-tv/unsolicited-communications",
  },
  {
    code: "DK",
    name: "Denmark",
    aliases: ["denmark", "dk", "danmark"],
    law: "Marketing Practices Act section 10",
    rule: "consent",
    summary: "Marketing email needs prior consent, including to businesses.",
    mustInclude: [],
    needsPostalAddress: false,
    sourceUrl: "https://www.consumerombudsman.dk/",
  },
  {
    code: "PL",
    name: "Poland",
    aliases: ["poland", "pl", "polska"],
    law: "Electronic Communications Law; electronic services act",
    rule: "consent",
    summary: "Unsolicited commercial email needs prior consent, businesses included.",
    mustInclude: [],
    needsPostalAddress: false,
    sourceUrl: "https://uodo.gov.pl/",
  },
];

const BY_ALIAS = new Map<string, Jurisdiction>();
for (const j of JURISDICTIONS) {
  BY_ALIAS.set(j.code.toLowerCase(), j);
  BY_ALIAS.set(j.name.toLowerCase(), j);
  for (const a of j.aliases) BY_ALIAS.set(a, j);
}

/** The jurisdiction for a country as written on a record, or null if unknown. */
export function jurisdictionFor(country: string | null | undefined): Jurisdiction | null {
  if (!country) return null;
  const key = country
    .trim()
    .toLowerCase()
    .replace(/[.]/g, "")
    .replace(/\s+/g, " ");
  return BY_ALIAS.get(key) ?? null;
}

export type EmailVerdict = {
  allowed: boolean;
  /** Short label for a badge. */
  label: string;
  /** Why, in a sentence. */
  reason: string;
  /** What to do instead, when it is not allowed. */
  remedy: string | null;
  /** Held only until a fact is checked (legal form unknown), not refused. */
  needsCheck: boolean;
  /** A call or letter is the right channel instead. */
  suggestCall: boolean;
  jurisdiction: Jurisdiction | null;
};

/**
 * Whether a cold email to this business is allowed, and why.
 *
 * Pure: the caller supplies the country, the legal form and the workspace's
 * own overrides. "allow" in Settings means the operator has checked that
 * country's rules; it never overrides a missing legal form in a
 * corporate-only country, because that is a fact about one business, not a
 * judgement about a country.
 */
export function coldEmailVerdict(input: {
  country: string | null | undefined;
  legalForm: string | null | undefined;
  overrides?: Record<string, "allow" | "block">;
  hasPostalAddress?: boolean;
}): EmailVerdict {
  const j = jurisdictionFor(input.country);
  const form = (LEGAL_FORMS as readonly string[]).includes(input.legalForm ?? "")
    ? (input.legalForm as LegalForm)
    : "unknown";
  const override = j ? input.overrides?.[j.code] : input.overrides?.[(input.country ?? "").trim().toUpperCase()];

  if (override === "block") {
    return {
      allowed: false,
      label: "Blocked in Settings",
      reason: `Email to ${j?.name ?? input.country ?? "this country"} is switched off in Settings.`,
      remedy: "Call or write instead, or change the country rule in Settings.",
      needsCheck: false,
      suggestCall: true,
      jurisdiction: j,
    };
  }

  if (!j) {
    if (override === "allow") {
      return {
        allowed: true,
        label: "Allowed in Settings",
        reason: `You allowed email to ${input.country} in Settings after checking its rules.`,
        remedy: null,
        needsCheck: false,
        suggestCall: false,
        jurisdiction: null,
      };
    }
    return {
      allowed: false,
      label: "Rules unknown",
      reason: `There is no cold-email rule on file for ${input.country || "this business's country"}.`,
      remedy: "Check the law there, then allow the country in Settings → Compliance.",
      needsCheck: true,
      suggestCall: false,
      jurisdiction: null,
    };
  }

  if (j.needsPostalAddress && input.hasPostalAddress === false) {
    return {
      allowed: false,
      label: "Needs your address",
      reason: `${j.law} requires your postal address in every email to ${j.name}.`,
      remedy: "Add your postal address in Settings → Sending; it is added to every email there.",
      needsCheck: true,
      suggestCall: false,
      jurisdiction: j,
    };
  }

  if (j.rule === "consent" && override !== "allow") {
    return {
      allowed: false,
      label: "Consent needed",
      reason: `${j.name}: ${j.summary}`,
      remedy: "Write a letter, or meet them another way. Cold email is not allowed there.",
      needsCheck: false,
      suggestCall: false,
      jurisdiction: j,
    };
  }

  if (j.rule === "corporate-only") {
    if (CORPORATE_FORMS.includes(form)) {
      return {
        allowed: true,
        label: LEGAL_FORM_LABEL[form],
        reason: `${j.name} allows cold email to a ${LEGAL_FORM_LABEL[form].toLowerCase()} (${j.law}).`,
        remedy: null,
        needsCheck: false,
        suggestCall: false,
        jurisdiction: j,
      };
    }
    if (form === "unknown") {
      return {
        allowed: false,
        label: "Check legal form",
        reason: `${j.name} allows cold email only to companies and LLPs, and this business's legal form is not confirmed.`,
        remedy:
          "Confirm it on the prospect page: Companies House, the CQC record (\"Provided and run by\"), or the site footer.",
        needsCheck: true,
        suggestCall: false,
        jurisdiction: j,
      };
    }
    return {
      allowed: false,
      label: `${LEGAL_FORM_LABEL[form]}: call`,
      reason: `${j.name} needs prior consent to email a ${LEGAL_FORM_LABEL[form].toLowerCase()} (${j.law}).`,
      remedy: `Call or write instead.${j.callNote ? ` ${j.callNote}` : ""}`,
      needsCheck: false,
      suggestCall: true,
      jurisdiction: j,
    };
  }

  return {
    allowed: true,
    label: j.rule === "published-and-relevant" ? "Published address" : "Allowed",
    reason: `${j.name}: ${j.summary}`,
    remedy: null,
    needsCheck: false,
    suggestCall: false,
    jurisdiction: j,
  };
}

/** What the discovery wizard shows before anything is fetched. */
export function discoveryRuleFor(country: string | null | undefined): {
  tone: "ok" | "warn" | "danger";
  title: string;
  body: string;
  sourceUrl: string | null;
} {
  const j = jurisdictionFor(country);
  if (!j) {
    return {
      tone: "warn",
      title: `No cold-email rule on file for ${country || "this country"}`,
      body: "Leads will be collected, but email to them is held until you check the law there and allow the country in Settings → Compliance.",
      sourceUrl: null,
    };
  }
  const tone = j.rule === "consent" ? "danger" : j.rule === "allowed" ? "ok" : "warn";
  const title =
    j.rule === "consent"
      ? `${j.name}: cold email needs consent`
      : j.rule === "corporate-only"
        ? `${j.name}: email companies only`
        : j.rule === "published-and-relevant"
          ? `${j.name}: published addresses, relevant offers`
          : `${j.name}: cold B2B email allowed`;
  const extra =
    j.rule === "corporate-only"
      ? " Each lead's legal form is checked (site footer, Companies House) before it can be emailed; the rest get a call task."
      : j.rule === "consent"
        ? " Searching still works, for letters and calls, but no email will be drafted."
        : "";
  return { tone, title, body: `${j.summary}${extra} (${j.law}.)`, sourceUrl: j.sourceUrl };
}

/**
 * Whether leads may be collected in a country at all.
 *
 * Collecting a list of businesses you may not email is wasted money (Scavio
 * and Google bill per page) and an invitation to email them anyway. So a
 * campaign in a consent-only country, or one with no rule on file, is refused
 * before anything is fetched, until the country is allowed in Settings.
 */
export function prospectingVerdict(
  country: string | null | undefined,
  overrides: Record<string, "allow" | "block"> = {},
): { ok: true; jurisdiction: Jurisdiction | null } | { ok: false; reason: string; remedy: string } {
  const j = jurisdictionFor(country);
  const code = j?.code ?? (country ?? "").trim().toUpperCase();
  const override = overrides[code];
  if (override === "block") {
    return {
      ok: false,
      reason: `Prospecting in ${j?.name ?? country} is switched off in Settings.`,
      remedy: "Change the country rule in Settings → Compliance.",
    };
  }
  if (override === "allow") return { ok: true, jurisdiction: j };
  if (!j) {
    return {
      ok: false,
      reason: `There is no cold-email rule on file for ${country || "that country"}, so its leads could not be emailed.`,
      remedy: `Check the law there, then allow "${code || country}" in Settings → Compliance and run the campaign again.`,
    };
  }
  if (j.rule === "consent") {
    return {
      ok: false,
      reason: `${j.name}: ${j.summary}`,
      remedy:
        "Nothing was fetched or charged. If you have consent, or will only write letters, allow the country in Settings → Compliance.",
    };
  }
  return { ok: true, jurisdiction: j };
}
