import { describe, expect, it } from "vitest";
import { coldEmailVerdict, discoveryRuleFor, jurisdictionFor, prospectingVerdict } from "@/config/jurisdictions";
import { DEFAULT_SENDING_POLICY, type SendingPolicy } from "@/config/sending";
import { assembleEmail, coreOf, frameLines, greetingNameFrom, type EmailFrame } from "@/lib/email-frame";
import { scoreLead, type LeadSignals } from "@/lib/lead-score";
import { findLegalEntity, namesMatch } from "@/lib/legal-form";
import { buildPlaybook } from "@/lib/outreach-playbook";
import { capForDate, evaluateSend, normalisePolicy, pacedGapMs } from "@/lib/sending-policy";
import { SIMILARITY_LIMIT, similarity } from "@/lib/similarity";
import { workingDaysBefore, zonedDateKey, zonedTimeToUtc } from "@/lib/zoned-time";
import { MockAIProvider } from "@/providers/ai/mock";
import { mapScavioPlace, scavioCreditsFor } from "@/providers/business-data/scavio";
import { buildMail, newMessageId } from "@/providers/messaging/smtp";
import type { InboundMail } from "@/providers/messaging/imap-inbox";
import { priceFromBands } from "@/services/opportunity";
import { isOptOutText, matchInbound } from "@/services/replies";
import type { AuditSignals } from "@/types";

/* ------------------------------------------------------------- the law */

describe("cold email by country", () => {
  it("allows a UK limited company and holds an unknown legal form", () => {
    expect(coldEmailVerdict({ country: "United Kingdom", legalForm: "limited" }).allowed).toBe(true);
    const unknown = coldEmailVerdict({ country: "UK", legalForm: "unknown" });
    expect(unknown.allowed).toBe(false);
    expect(unknown.needsCheck).toBe(true);
  });

  it("refuses a UK sole trader and points at a call instead", () => {
    const v = coldEmailVerdict({ country: "England", legalForm: "sole_trader" });
    expect(v.allowed).toBe(false);
    expect(v.suggestCall).toBe(true);
  });

  it("refuses a consent-only country, and an unknown one until allowed", () => {
    expect(coldEmailVerdict({ country: "Germany", legalForm: "limited" }).allowed).toBe(false);
    expect(coldEmailVerdict({ country: "Atlantis", legalForm: "limited" }).allowed).toBe(false);
    expect(
      coldEmailVerdict({ country: "Atlantis", legalForm: "limited", overrides: { ATLANTIS: "allow" } }).allowed,
    ).toBe(true);
  });

  it("holds US email until the sender has a postal address", () => {
    expect(coldEmailVerdict({ country: "United States", legalForm: "unknown", hasPostalAddress: false }).allowed).toBe(
      false,
    );
    expect(coldEmailVerdict({ country: "USA", legalForm: "unknown", hasPostalAddress: true }).allowed).toBe(true);
  });

  it("never lets a country override stand in for a missing UK legal form", () => {
    const v = coldEmailVerdict({ country: "UK", legalForm: "unknown", overrides: { GB: "allow" } });
    expect(v.allowed).toBe(false);
  });

  it("refuses to prospect where email is not allowed, before anything is fetched", () => {
    expect(prospectingVerdict("United Kingdom").ok).toBe(true);
    expect(prospectingVerdict("Germany").ok).toBe(false);
    expect(prospectingVerdict("Germany", { DE: "allow" }).ok).toBe(true);
    expect(discoveryRuleFor("United Kingdom").title).toMatch(/companies only/i);
    expect(jurisdictionFor("scotland")?.code).toBe("GB");
  });
});

/* ----------------------------------------------------------- legal form */

describe("reading the legal form from a site footer", () => {
  it("finds a limited company with its number", () => {
    const hit = findLegalEntity(
      "© 2025 Smile Dental Care Limited. Registered in England and Wales, company no. 01234567.",
      "Smile Dental Care",
    );
    expect(hit?.form).toBe("limited");
    expect(hit?.companyNumber).toBe("01234567");
  });

  it("ignores a finance partner's FCA line", () => {
    const hit = findLegalEntity(
      "Smile Dental is an appointed representative. Finance is provided by Tabeo Ltd, authorised by the FCA.",
      "Smile Dental",
    );
    expect(hit).toBeNull();
  });

  it("matches names with the trading words removed", () => {
    expect(namesMatch("SMILE DENTAL CARE LIMITED", "Smile Dental Care")).toBe(true);
    expect(namesMatch("RIVERSIDE HOLDINGS LIMITED", "Smile Dental Care")).toBe(false);
  });
});

/* -------------------------------------------------------------- sending */

const policy: SendingPolicy = normalisePolicy({
  ...DEFAULT_SENDING_POLICY,
  schedule: [{ from: "2026-12-01", cap: 5 }],
});
const counts = { sentToday: 0, lastSentAt: null, sentLastHour: 0, hourlyLimit: null };
// Tuesday 8 December 2026, 09:30 in London (GMT in winter).
const tuesdayInWindow = new Date("2026-12-08T09:30:00Z");

describe("the daily cap counts sends, inside the window", () => {
  it("allows a send in the window on a sending day", () => {
    expect(evaluateSend(policy, tuesdayInWindow, counts).ok).toBe(true);
  });

  it("refuses before the window opens and after it closes", () => {
    const early = evaluateSend(policy, new Date("2026-12-08T08:59:00Z"), counts);
    const late = evaluateSend(policy, new Date("2026-12-08T10:00:00Z"), counts);
    expect(early.ok || late.ok).toBe(false);
    if (!early.ok) expect(early.code).toBe("outside-window");
    if (!late.ok) expect(late.code).toBe("outside-window");
  });

  it("refuses on a day that is not a sending day", () => {
    const monday = evaluateSend(policy, new Date("2026-12-07T09:30:00Z"), counts);
    expect(monday.ok).toBe(false);
    if (!monday.ok) expect(monday.code).toBe("not-sending-day");
  });

  it("stops at the cap and enforces the gap", () => {
    const full = evaluateSend(policy, tuesdayInWindow, { ...counts, sentToday: 5 });
    expect(full.ok).toBe(false);
    if (!full.ok) expect(full.code).toBe("cap-reached");
    const soon = evaluateSend(policy, tuesdayInWindow, {
      ...counts,
      sentToday: 1,
      lastSentAt: new Date(tuesdayInWindow.getTime() - 2 * 60_000),
    });
    expect(soon.ok).toBe(false);
    if (!soon.ok) {
      expect(soon.code).toBe("too-soon");
      expect(soon.nextAllowedAt?.getTime()).toBe(tuesdayInWindow.getTime() + 3 * 60_000);
    }
  });

  it("follows the warm-up ramp", () => {
    const ramp = normalisePolicy({
      ...DEFAULT_SENDING_POLICY,
      schedule: [
        { from: "2026-12-08", cap: 7 },
        { from: "2026-12-21", cap: 0, note: "Christmas pause" },
      ],
    });
    expect(capForDate(ramp, "2026-12-07").cap).toBe(0);
    expect(capForDate(ramp, "2026-12-15").cap).toBe(7);
    expect(capForDate(ramp, "2026-12-22").cap).toBe(0);
  });

  it("paces sends between the gaps", () => {
    expect(pacedGapMs(policy, () => 0)).toBe(policy.minGapMinutes * 60_000);
    expect(pacedGapMs(policy, () => 1)).toBe(policy.maxGapMinutes * 60_000);
  });
});

describe("zoned time", () => {
  it("converts a London clock to UTC in winter and summer", () => {
    expect(zonedTimeToUtc("2026-12-08", "09:00", "Europe/London").toISOString()).toBe("2026-12-08T09:00:00.000Z");
    expect(zonedTimeToUtc("2026-07-07", "09:00", "Europe/London").toISOString()).toBe("2026-07-07T08:00:00.000Z");
  });

  it("counts working days back over a weekend", () => {
    // Four working days before Monday 14 Dec is Tuesday 8 Dec.
    const d = workingDaysBefore(new Date("2026-12-14T10:00:00Z"), 4, "Europe/London");
    expect(zonedDateKey(d, "Europe/London")).toBe("2026-12-08");
  });
});

/* ---------------------------------------------------------- the email */

const frame: EmailFrame = {
  greetingName: "Dr Smith",
  cta: "If it's worth a look, reply with a day and time next week that suits you.",
  senderName: "Sam",
  companyLine: "Northwind Studio · northwind.example",
  optOutLine: 'Not relevant? Just reply "no thanks" and I won\'t email again.',
  postalAddress: null,
};

describe("the email frame is the sender's own words", () => {
  it("assembles greeting, core, ask, sign-off and opt-out in order", () => {
    const email = assembleEmail("You have no online booking.\n\nThat costs evening bookings.", frame);
    expect(email.startsWith("Hi Dr Smith,\n\nYou have no online booking.")).toBe(true);
    expect(email).toContain("\n\nSam\nNorthwind Studio · northwind.example\n\n");
    expect(email.endsWith(frame.optOutLine!)).toBe(true);
  });

  it("strips a greeting, sign-off and repeated frame lines a model added", () => {
    const raw = `Hi there,\n\nThe site has no booking button — visitors leave.\n\n${frame.cta}\n\nBest,\nSam`;
    const core = coreOf(raw, frameLines(frame));
    expect(core).toBe("The site has no booking button, visitors leave.");
  });

  it("refuses a greeting name that is not a name", () => {
    expect(greetingNameFrom("someone@example.com")).toBeNull();
    expect(greetingNameFrom("  Dr  Ly ")).toBe("Dr Ly");
  });
});

describe("every email is written for one business", () => {
  const boiler = frameLines(frame);
  const a = assembleEmail(
    "I had a look at smiledental.co.uk. There is no way to book online.\n\nAnyone browsing in the evening has to remember to call back.",
    frame,
  );
  const sameTemplate = assembleEmail(
    "I had a look at brightsmile.co.uk. There is no way to book online.\n\nAnyone browsing in the evening has to remember to call back.",
    frame,
  );
  const different = assembleEmail(
    "You have 4.9 stars from 230 reviews, but your implant page has no way to ask for a consultation.\n\nPeople researching implants want a clear next step, and leave without one.",
    { ...frame, greetingName: "Deborah" },
  );

  it("flags two emails built from one template", () => {
    expect(similarity(a, sameTemplate, boiler)).toBeGreaterThan(SIMILARITY_LIMIT);
  });

  it("passes two emails about different problems, sign-off and all", () => {
    expect(similarity(a, different, boiler)).toBeLessThan(0.2);
  });
});

describe("problems worth naming", () => {
  const signals = {
    fetch: { httpStatus: 200, https: true, loadMs: 1200 },
    html: { viewport: true },
    conversion: { ctaAboveFold: false, phoneLinks: 1, bookingKeywords: [] },
  } as unknown as AuditSignals;

  it("leads with paid clicks that cannot book", () => {
    const items = buildPlaybook({
      businessName: "Smile Dental",
      website: "https://smile.example",
      rating: 4.8,
      reviewCount: 120,
      signals,
      site: { adTags: ["Google Ads"], bookingSystems: [], privateTreatments: ["Implants"] },
      findings: [],
      currentYear: 2026,
    });
    expect(items[0]?.id).toBe("paid-clicks-no-booking");
    expect(items.every((i) => i.problem && i.cost && i.fix)).toBe(true);
  });
});

describe("the offline composer writes a problem-led core", () => {
  it("writes no greeting or sign-off, and names the problem", async () => {
    const res = await new MockAIProvider().complete("mock", {
      capability: "copywriting",
      json: true,
      messages: [
        {
          role: "user",
          content: `<facts>${JSON.stringify({
            format: "email-core",
            businessName: "Smile Dental",
            website: "https://smiledental.example",
            city: "Leeds",
            problems: [
              {
                id: "no-online-booking",
                problem: "There is no way to book an appointment online.",
                cost: "Evening browsers book somewhere else.",
                fix: "online booking built in",
              },
            ],
            offer: "a free mockup of your homepage",
            sender: { company: "Northwind Studio" },
          })}</facts>`,
        },
      ],
    } as never);
    const out = JSON.parse(res.text) as { subject: string; body: string; problem: string };
    expect(out.problem).toBe("no-online-booking");
    expect(out.subject).toBe("Online booking for Smile Dental");
    expect(out.body.toLowerCase()).toContain("there is no way to book an appointment online");
    expect(out.body).not.toMatch(/^Hi\b/);
  });
});

/* ------------------------------------------------------------- pricing */

describe("prices come only from the price list", () => {
  const bands = {
    currency: "USD",
    starter: { low: 400, high: 700 },
    standard: { low: 1200, high: 2000 },
    premium: { low: 2500, high: 4000 },
  };

  it("snaps a model's number to the nearest band", () => {
    const p = priceFromBands({ low: 1500, high: 1900, rationale: "" }, bands);
    expect(p).toMatchObject({ low: 1200, high: 2000, currency: "USD" });
  });

  it("shows a gap, not a number, with no bands", () => {
    const p = priceFromBands({ low: 50000, high: 90000, rationale: "made up" }, null);
    expect(p.low).toBe(0);
    expect(p.high).toBe(0);
    expect(p.rationale).toMatch(/no price list/i);
  });
});

/* -------------------------------------------------------------- replies */

const inbound = (over: Partial<InboundMail>): InboundMail => ({
  uid: 1,
  messageId: "<r1@clinic.example>",
  inReplyTo: null,
  references: [],
  quotedIds: [],
  fromAddress: null,
  fromName: null,
  subject: null,
  date: null,
  text: "",
  isBounce: false,
  failedRecipients: [],
  isAutoReply: false,
  ...over,
});

describe("matching replies to the emails they answer", () => {
  const sent = [
    { id: "m1", prospectId: "p1", externalId: "<a1@northwind.example>", recipient: "info@smile.example" },
    { id: "m2", prospectId: "p2", externalId: "<a2@northwind.example>", recipient: "hello@gmail.com" },
  ];

  it("matches by thread headers first", () => {
    expect(matchInbound(inbound({ inReplyTo: "<a2@northwind.example>" }), sent)?.id).toBe("m2");
  });

  it("matches a colleague on the practice's own domain, never on a free mailbox", () => {
    expect(matchInbound(inbound({ fromAddress: "Reception@Smile.example" }), sent)?.id).toBe("m1");
    expect(matchInbound(inbound({ fromAddress: "someone@gmail.com" }), sent)).toBeNull();
  });

  it("reads a no thanks near the top as an opt-out", () => {
    expect(isOptOutText("No thanks, we're happy with our site.")).toBe(true);
    expect(isOptOutText("Yes please! Thursday at 2pm works.")).toBe(false);
  });
});

/* --------------------------------------------------------------- scavio */

describe("Scavio places", () => {
  it("maps a place and counts the pages a search costs", () => {
    const r = mapScavioPlace(
      {
        title: "Smile Dental",
        website: "https://smile.example/",
        phone: "0113 496 0000",
        address: "1 Park Row, Leeds LS1 5HN",
        rating: "4.8",
        reviews: "(212)",
        place_id: "abc",
      },
      { category: "Dental", country: "United Kingdom", city: "Leeds", limit: 20, websiteFilter: "any" },
    );
    expect(r?.name).toBe("Smile Dental");
    expect(r?.rating).toBe(4.8);
    expect(r?.reviewCount).toBe(212);
    expect(scavioCreditsFor(20)).toBe(1);
    expect(scavioCreditsFor(45)).toBe(3);
    expect(scavioCreditsFor(500)).toBe(6);
  });
});

/* ----------------------------------------------------------------- smtp */

describe("an outreach email on the wire", () => {
  it("carries no unsubscribe header and threads a follow-up", () => {
    const id = newMessageId("sam@northwind.example");
    expect(id).toMatch(/^<[^@]+@northwind\.example>$/);
    const mail = buildMail(
      {
        to: { name: "Smile Dental", email: "info@smile.example", phone: null, handle: null, externalId: null },
        subject: "Re: Booking from your Google Ads",
        body: "Hi there,\n\nFollowing up.",
        thread: { inReplyTo: "<first@northwind.example>", references: ["<first@northwind.example>"] },
      },
      { fromAddress: "sam@northwind.example", fromName: "Sam", bccSelf: false },
      id,
    );
    // A one-to-one email: no header that makes a mail client draw "Unsubscribe".
    expect(mail.headers).toBeUndefined();
    expect(mail.inReplyTo).toBe("<first@northwind.example>");
    expect(mail.text).toBe("Hi there,\n\nFollowing up.");
    expect(mail.bcc).toBeUndefined();
  });
});

/* ----------------------------------------------------------- lead score */

describe("ranking leads by likelihood to convert", () => {
  const base: LeadSignals = {
    rating: 4.6,
    reviewCount: 90,
    hasEmail: true,
    emailOnOwnDomain: true,
    hasPhone: true,
    researched: true,
    privateTreatments: [],
    privateOnly: false,
    nhsMentions: 0,
    adTags: [],
    bookingSystems: [],
    audited: true,
    siteScore: 60,
    criticalFindings: 0,
    highFindings: 1,
    hasWebsite: true,
    agencyCredit: null,
    copyrightYear: 2025,
    currentYear: 2026,
  };

  it("puts an implant practice paying for ads above a plain one, with the reasons", () => {
    const rich = scoreLead({ ...base, privateTreatments: ["Implants", "Invisalign"], adTags: ["Google Ads"] });
    const plain = scoreLead(base);
    expect(rich.score).toBeGreaterThan(plain.score);
    expect(rich.breakdown.find((f) => f.key === "spend")?.points).toBeGreaterThan(0);
    expect(rich.score).toBeLessThanOrEqual(100);
  });
});
