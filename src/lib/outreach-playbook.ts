import type { AuditSignals } from "@/types";

/**
 * The problems a cold email can name, each with what it costs the business
 * and what the studio would do about it.
 *
 * Built only from what was observed: an audit signal, a crawled fact, a stored
 * finding. Each item is a problem a recipient can check for themselves in a
 * minute, because an email that names a checkable problem reads as someone
 * who looked, and one that names a vague one reads as a mail merge. The model
 * picks one item and writes it in its own words; the mock composer uses the
 * first. Ordered strongest first.
 */

export type PlaybookItem = {
  id: string;
  /** The observation, as a fact about their site. */
  problem: string;
  /** What it costs them, in patients or bookings. Never a number we do not have. */
  cost: string;
  /** What the mockup would show instead. */
  fix: string;
  /** Higher is a stronger opener. */
  weight: number;
};

export type PlaybookInput = {
  businessName: string;
  website: string | null;
  rating: number | null;
  reviewCount: number | null;
  signals: AuditSignals | null;
  site: {
    adTags?: string[];
    bookingSystems?: string[];
    privateTreatments?: string[];
    copyrightYear?: number | null;
    brokenLinks?: { url: string; status: number }[];
    hasBooking?: boolean;
  } | null;
  findings: { title: string; whatIsWrong: string; whyItMatters: string; severity: string }[];
  currentYear: number;
};

export function buildPlaybook(input: PlaybookInput): PlaybookItem[] {
  const out: PlaybookItem[] = [];
  const s = input.signals;
  const site = input.site ?? {};
  const ads = site.adTags ?? [];
  const treatments = site.privateTreatments ?? [];
  const bookingSystems = site.bookingSystems ?? [];
  const onlineBooking = bookingSystems.length > 0;

  if (!input.website) {
    out.push({
      id: "no-website",
      problem: "There is no website on record, only a map listing.",
      cost: "People comparing practices click through to a site before they call; with none, they call the practice that has one.",
      fix: "a homepage with your treatments, reviews and a booking button",
      weight: 70,
    });
  }

  if (ads.includes("Google Ads") && !onlineBooking) {
    out.push({
      id: "paid-clicks-no-booking",
      problem: "The site carries Google Ads tracking, so some visits are paid for, but there is no way to book online.",
      cost: "Paid visitors who want an appointment have to call in opening hours or send a form and wait; evening browsers leave, and the click is paid for either way.",
      fix: "online booking built into the homepage, so a paid click can become a booked appointment at any hour",
      weight: 95,
    });
  } else if (ads.length && s && !s.conversion.ctaAboveFold) {
    out.push({
      id: "paid-clicks-no-cta",
      problem: `The site runs ${ads[0]} tracking, but there is no booking or contact button near the top of the homepage.`,
      cost: "Visitors you pay for land on a page that does not ask them to book, and many leave before they scroll.",
      fix: "a booking button in the header and the first screen",
      weight: 85,
    });
  }

  if (s && s.fetch.httpStatus === 200 && !s.html.viewport) {
    out.push({
      id: "not-mobile",
      problem: "The homepage has no mobile viewport, so on a phone it shows the desktop layout shrunk down.",
      cost: "Most people look for a dentist on their phone; when they have to pinch and zoom, many go back to the results and pick the next practice.",
      fix: "a mobile-first homepage with a tap-to-book button",
      weight: 80,
    });
  }

  if (!onlineBooking && s && s.conversion.bookingKeywords.length === 0 && input.website) {
    out.push({
      id: "no-online-booking",
      problem: "There is no way to book an appointment online.",
      cost: "Anyone browsing in the evening, when reception is closed, has to remember to come back, and some book somewhere else instead.",
      fix: "online booking built in",
      weight: 75,
    });
  }

  const broken = site.brokenLinks?.length ?? 0;
  if (broken >= 2) {
    out.push({
      id: "broken-links",
      problem: `${broken} links on the site lead to pages that do not load.`,
      cost: "A patient reading about a treatment who hits a dead page assumes the practice is not looking after things, and stops there.",
      fix: "treatment pages that all work",
      weight: 70,
    });
  }

  if (treatments.some((t) => ["Implants", "Invisalign", "Clear aligners", "Veneers", "Composite bonding"].includes(t)) && s && !s.conversion.ctaAboveFold) {
    const top = treatments.filter((t) => ["Implants", "Invisalign", "Clear aligners", "Veneers", "Composite bonding"].includes(t)).slice(0, 2);
    out.push({
      id: "treatments-no-path",
      problem: `You offer ${top.join(" and ").toLowerCase()}, but the homepage does not lead anyone towards booking a consultation for them.`,
      cost: "Those are the treatments where one new patient is worth thousands; someone researching them wants a clear next step, and leaves without one.",
      fix: `a ${top[0].toLowerCase()} page with a consultation booking button`,
      weight: 78,
    });
  }

  if (s && s.fetch.httpStatus === 200 && s.conversion.phoneLinks === 0) {
    out.push({
      id: "phone-not-tappable",
      problem: "The phone number is not tappable on a phone.",
      cost: "Someone ready to call has to copy the number by hand, and a share of them do not bother.",
      fix: "tap-to-call and tap-to-book buttons",
      weight: 55,
    });
  }

  if (s && s.fetch.loadMs > 4000) {
    out.push({
      id: "slow",
      problem: `The homepage took about ${(s.fetch.loadMs / 1000).toFixed(1)} seconds to respond when I checked.`,
      cost: "On mobile data, a slow first screen loses visitors before they see anything, including any you paid for.",
      fix: "a fast, lightweight homepage",
      weight: 60,
    });
  }

  if (s && !s.fetch.https) {
    out.push({
      id: "not-secure",
      problem: 'The site is served without HTTPS, so browsers label it "Not secure".',
      cost: "A health provider marked not secure loses the trust it needs before anyone fills in a form.",
      fix: "a secure site",
      weight: 65,
    });
  }

  if (site.copyrightYear && input.currentYear - site.copyrightYear >= 3) {
    out.push({
      id: "stale",
      problem: `The footer still says © ${site.copyrightYear}.`,
      cost: "Small signs of an unattended site make people wonder whether the practice itself is up to date.",
      fix: "a refreshed homepage",
      weight: 35,
    });
  }

  for (const f of input.findings) {
    if (out.length >= 8) break;
    if (!["critical", "high"].includes(f.severity)) continue;
    out.push({
      id: `finding:${f.title.toLowerCase().replace(/[^a-z0-9]+/g, "-").slice(0, 40)}`,
      problem: f.whatIsWrong,
      cost: f.whyItMatters,
      fix: "a homepage that fixes this",
      weight: f.severity === "critical" ? 50 : 40,
    });
  }

  // De-duplicate by id, strongest first.
  const seen = new Set<string>();
  return out
    .sort((a, b) => b.weight - a.weight)
    .filter((i) => (seen.has(i.id) ? false : (seen.add(i.id), true)))
    .slice(0, 6);
}

/** A strength worth opening with, if there is one. Facts only. */
export function strengthFor(input: { rating: number | null; reviewCount: number | null; adTags?: string[] }): string | null {
  if (input.rating != null && input.reviewCount != null && input.rating >= 4.5 && input.reviewCount >= 50) {
    return `${input.rating.toFixed(1)} stars from ${input.reviewCount} Google reviews`;
  }
  if (input.reviewCount != null && input.reviewCount >= 150 && input.rating != null && input.rating >= 4.2) {
    return `${input.reviewCount} Google reviews at ${input.rating.toFixed(1)} stars`;
  }
  return null;
}
