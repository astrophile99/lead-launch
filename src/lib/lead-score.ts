/**
 * How likely a lead is to become a paying client, 0-100, with the breakdown.
 *
 * Different from the opportunity score, which asks "how much could a new
 * website do for this business". This asks the sales question: of the leads
 * prepared today, which ones should get one of today's few emails? The answer
 * leans on what predicts a "yes" for a studio selling revenue, not pages:
 *
 *   - they sell treatments worth thousands (implants, Invisalign), so one extra
 *     patient pays for the work;
 *   - they already pay for growth (ads, a booking system), so the conversation
 *     is about return, not about whether to spend;
 *   - there is a specific, checkable problem to name in the first line;
 *   - they are reachable at an address someone reads.
 *
 * Pure: everything it needs is passed in, so the ranking can be tested and
 * every point explained.
 */

export type LeadSignals = {
  rating: number | null;
  reviewCount: number | null;
  hasEmail: boolean;
  emailOnOwnDomain: boolean;
  hasPhone: boolean;
  /** Research has run on the site; without it most signals are unknown. */
  researched: boolean;
  privateTreatments: string[];
  privateOnly: boolean;
  nhsMentions: number;
  adTags: string[];
  bookingSystems: string[];
  /** An audit has run. */
  audited: boolean;
  /** 0-100 overall site quality from the audit, higher is better. */
  siteScore: number | null;
  criticalFindings: number;
  highFindings: number;
  hasWebsite: boolean;
  agencyCredit: string | null;
  copyrightYear: number | null;
  currentYear: number;
};

export type LeadFactor = {
  key: "revenue" | "spend" | "reputation" | "problem" | "headroom" | "reach" | "agency";
  label: string;
  points: number;
  max: number;
  why: string;
};

export type LeadScore = { score: number; breakdown: LeadFactor[] };

const HIGH_VALUE = new Set(["Implants", "Invisalign", "Clear aligners", "Veneers", "Composite bonding", "Cosmetic dentistry", "Facial aesthetics"]);

export function scoreLead(s: LeadSignals): LeadScore {
  const factors: LeadFactor[] = [];

  // Revenue potential (25): what one new patient is worth to them.
  {
    const high = s.privateTreatments.filter((t) => HIGH_VALUE.has(t));
    let pts = 0;
    let why: string;
    if (!s.researched) {
      pts = 8;
      why = "Not researched yet, so treatments are unknown.";
    } else {
      pts = Math.min(18, high.length * 6) + Math.min(3, (s.privateTreatments.length - high.length) * 1);
      if (s.privateOnly) pts += 4;
      if (s.nhsMentions >= 6 && !s.privateOnly) pts -= 5;
      pts = Math.max(0, Math.min(25, pts));
      why = high.length
        ? `Sells ${high.slice(0, 3).join(", ").toLowerCase()}${s.privateOnly ? ", private only" : ""}.`
        : s.nhsMentions >= 6
          ? "Mostly NHS work: smaller private spend per patient."
          : "No high-value private treatments found on the site.";
    }
    factors.push({ key: "revenue", label: "Revenue per patient", points: pts, max: 25, why });
  }

  // Already paying for growth (15).
  {
    let pts = 0;
    if (s.adTags.includes("Google Ads")) pts += 9;
    else if (s.adTags.length) pts += 6;
    if (s.bookingSystems.length) pts += 4;
    if (s.adTags.length && !s.bookingSystems.length) pts += 2;
    pts = Math.min(15, pts);
    const why = !s.researched
      ? "Not researched yet."
      : s.adTags.length
        ? `Runs ${s.adTags.join(" and ")}: they pay for clicks, so a page that converts them is worth money to them.`
        : s.bookingSystems.length
          ? `Uses ${s.bookingSystems[0]} for bookings.`
          : "No ads or booking system found.";
    factors.push({ key: "spend", label: "Already pays for growth", points: pts, max: 15, why });
  }

  // Reputation (15): demand that a better site turns into bookings.
  {
    let pts = 0;
    let why = "No rating on record.";
    if (s.rating != null) {
      pts += s.rating >= 4.5 ? 8 : s.rating >= 4 ? 6 : s.rating >= 3.5 ? 3 : 0;
      why = `${s.rating.toFixed(1)}★`;
    }
    if (s.reviewCount != null) {
      pts += s.reviewCount >= 200 ? 7 : s.reviewCount >= 80 ? 5 : s.reviewCount >= 25 ? 3 : 1;
      why = `${why === "No rating on record." ? "" : `${why}, `}${s.reviewCount} reviews.`;
    }
    if (s.rating == null && s.reviewCount == null) pts = 5;
    factors.push({ key: "reputation", label: "Reputation", points: Math.min(15, pts), max: 15, why });
  }

  // A specific problem to name (25): the first line of the email.
  {
    let pts = 0;
    let why: string;
    if (!s.hasWebsite) {
      pts = 12;
      why = "No website: the problem is obvious, but so is a small budget.";
    } else if (!s.audited) {
      pts = 8;
      why = "Not audited yet.";
    } else {
      pts = Math.min(25, s.criticalFindings * 8 + s.highFindings * 4);
      const stale = s.copyrightYear != null && s.currentYear - s.copyrightYear >= 3;
      if (stale) pts = Math.min(25, pts + 3);
      why =
        s.criticalFindings + s.highFindings > 0
          ? `${s.criticalFindings} critical and ${s.highFindings} high-severity problems to point at${stale ? `; footer still says ${s.copyrightYear}` : ""}.`
          : "No serious problems found: harder to open with something specific.";
    }
    factors.push({ key: "problem", label: "A problem to name", points: pts, max: 25, why });
  }

  // Site headroom (10).
  {
    const pts = !s.hasWebsite ? 6 : s.siteScore == null ? 5 : Math.round(((100 - s.siteScore) / 100) * 10);
    factors.push({
      key: "headroom",
      label: "Site headroom",
      points: pts,
      max: 10,
      why: s.siteScore == null ? "No site score yet." : `Site scores ${s.siteScore}/100.`,
    });
  }

  // Reachable (10).
  {
    let pts = 0;
    if (s.hasEmail) pts += s.emailOnOwnDomain ? 7 : 4;
    if (s.hasPhone) pts += 3;
    factors.push({
      key: "reach",
      label: "Reachable",
      points: Math.min(10, pts),
      max: 10,
      why: s.hasEmail
        ? s.emailOnOwnDomain
          ? "Email on their own domain."
          : "Email on a free mailbox: a smaller practice."
        : "No email found yet.",
    });
  }

  // An agency already looks after the site (penalty).
  {
    const recent = s.copyrightYear != null && s.currentYear - s.copyrightYear <= 1;
    const pts = s.agencyCredit ? (recent ? -8 : -3) : 0;
    factors.push({
      key: "agency",
      label: "Has an agency",
      points: pts,
      max: 0,
      why: s.agencyCredit
        ? `Site credits ${s.agencyCredit}${recent ? ", recently" : ""}: they may be locked in.`
        : "No agency credit on the site.",
    });
  }

  const total = factors.reduce((n, f) => n + f.points, 0);
  return { score: Math.max(0, Math.min(100, Math.round(total))), breakdown: factors };
}
