import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { GUEST_HIDDEN, isGuestHidden } from "@/config/guest";
import { assertCanWrite, type WorkspaceContext } from "@/db/workspace";
import { AppError } from "@/lib/errors";
import { forViewer, redactContacts } from "@/lib/guest";
import { hostOf } from "@/lib/utils";

const read = (rel: string) => fs.readFileSync(path.join(process.cwd(), rel), "utf8");

/* ----------------------------------------------------------------- redaction */

describe("guest redaction", () => {
  const record = {
    id: "p1",
    opportunityScore: 73,
    business: {
      name: "Saanvi Dental Studio",
      phone: "+91 00000 10000",
      email: "hello@saanvi.example",
      website: "https://www.saanvi.example",
      address: "12, Kothrud Road",
      instagram: null,
      facebook: "",
      rating: 4.6,
    },
    messages: [{ recipient: "hello@saanvi.example", body: "Hello" }],
    research: { phones: ["a", "b", "c"], emails: [], socials: [{ platform: "x", website: "https://x.example" }] },
    createdAt: new Date("2026-01-01"),
  };

  it("replaces every contact detail and leaves the rest alone", () => {
    const out = redactContacts(record);
    expect(out.business.phone).toBe(GUEST_HIDDEN);
    expect(out.business.email).toBe(GUEST_HIDDEN);
    expect(out.business.website).toBe(GUEST_HIDDEN);
    expect(out.business.address).toBe(GUEST_HIDDEN);
    expect(out.messages[0].recipient).toBe(GUEST_HIDDEN);
    expect(out.business.name).toBe("Saanvi Dental Studio");
    expect(out.business.rating).toBe(4.6);
    expect(out.opportunityScore).toBe(73);
    expect(out.messages[0].body).toBe("Hello");
  });

  it("keeps an absent value absent, so 'no website' stays a true statement", () => {
    const out = redactContacts(record);
    expect(out.business.instagram).toBeNull();
    expect(out.business.facebook).toBe("");
  });

  it("collapses a list of contacts so its length does not leak either", () => {
    const out = redactContacts(record);
    expect(out.research.phones).toEqual([GUEST_HIDDEN]);
    expect(out.research.emails).toEqual([]);
    expect(out.research.socials[0].website).toBe(GUEST_HIDDEN);
  });

  it("leaves no original value anywhere in the serialised result", () => {
    const wire = JSON.stringify(redactContacts(record));
    expect(wire).not.toContain("saanvi.example");
    expect(wire).not.toContain("00000 10000");
    expect(wire).not.toContain("Kothrud Road");
  });

  it("withholds the audited address too, not only the one on the business", () => {
    const out = redactContacts({
      audits: [{ url: "https://www.saanvi.example", finalUrl: "https://saanvi.example/", scoreOverall: 46 }],
    });
    expect(out.audits[0].url).toBe(GUEST_HIDDEN);
    expect(out.audits[0].finalUrl).toBe(GUEST_HIDDEN);
    expect(out.audits[0].scoreOverall).toBe(46);
  });

  it("does not mutate its input and passes Dates through", () => {
    const out = redactContacts(record);
    expect(record.business.phone).toBe("+91 00000 10000");
    expect(out.createdAt).toBe(record.createdAt);
  });

  it("is applied to guests only", () => {
    expect(forViewer({ guest: false }, record)).toBe(record);
    expect(forViewer({ guest: true }, record).business.phone).toBe(GUEST_HIDDEN);
  });

  it("gives the UI a placeholder it can recognise and never parses as a URL", () => {
    expect(isGuestHidden(GUEST_HIDDEN)).toBe(true);
    expect(isGuestHidden("https://real.example")).toBe(false);
    expect(hostOf(GUEST_HIDDEN)).toBe(GUEST_HIDDEN);
  });
});

/* -------------------------------------------------------------------- writes */

describe("a guest cannot change anything", () => {
  const guest: WorkspaceContext = {
    workspaceId: "w",
    workspaceName: "Demo workspace",
    userId: "guest",
    userName: "Guest",
    role: "viewer",
    guest: true,
  } as WorkspaceContext;

  it("is refused by the write guard with a remedy", () => {
    try {
      assertCanWrite(guest);
      expect.unreachable();
    } catch (e) {
      expect(e).toBeInstanceOf(AppError);
      expect((e as AppError).message).toMatch(/read-only/);
      expect((e as AppError).remedy.length).toBeGreaterThan(0);
    }
  });

  it("every server action goes through act() or read(), except entering and leaving the demo", () => {
    const src = read("src/app/actions.ts");
    const starts = [...src.matchAll(/^export async function (\w+)/gm)];
    const unguarded: string[] = [];
    starts.forEach((m, i) => {
      const body = src.slice(m.index!, starts[i + 1]?.index ?? src.length);
      if (!/\breturn (act|read)[<(]/.test(body)) unguarded.push(m[1]);
    });
    expect(unguarded.sort()).toEqual(["enterGuestAction", "exitGuestAction"]);
  });

  it("act() checks write access before running anything", () => {
    const src = read("src/app/actions.ts");
    const act = src.slice(src.indexOf("async function act<T>"), src.indexOf("async function read<T>"));
    expect(act.indexOf("assertCanWrite(ctx)")).toBeGreaterThan(-1);
    expect(act.indexOf("assertCanWrite(ctx)")).toBeLessThan(act.indexOf("await fn("));
  });

  it("read() redacts on the way out", () => {
    const src = read("src/app/actions.ts");
    const fn = src.slice(src.indexOf("async function read<T>"), src.indexOf("enterGuestAction"));
    expect(fn).toContain("forViewer(ctx, await fn(");
  });
});

/* --------------------------------------------------------------- fail closed */

describe("guest access fails closed", () => {
  it("is off unless the deployment turns it on", () => {
    expect(read("src/config/app.ts")).toMatch(/enabled: bool\("GUEST_MODE", false\)/);
  });

  it("needs the switch, the cookie and the workspace, in that order", () => {
    const src = read("src/db/workspace.ts");
    const fn = src.slice(src.indexOf("async function resolveGuestContext"));
    const enabled = fn.indexOf("if (!appConfig.guest.enabled) return null");
    const cookie = fn.indexOf('get(GUEST_COOKIE)?.value !== "1"');
    const lookup = fn.indexOf("slug: appConfig.guest.workspaceSlug");
    expect(enabled).toBeGreaterThan(-1);
    expect(cookie).toBeGreaterThan(enabled);
    expect(lookup).toBeGreaterThan(cookie);
    // The workspace comes from server config and the role is fixed: nothing
    // the browser sends chooses either.
    expect(fn).toContain('role: "viewer"');
    expect(fn).not.toMatch(/cookieStore\.get\([^)]*\)\?\.value\s*[,}]/);
  });

  it("the proxy lets a guest cookie through only when the switch is on", () => {
    const src = read("proxy.ts");
    const at = src.indexOf("appConfig.guest.enabled &&");
    expect(at).toBeGreaterThan(-1);
    expect(src.slice(at, at + 120)).toContain("GUEST_COOKIE");
  });

  it("whole-artifact reads refuse a guest", () => {
    for (const route of [
      "src/app/api/versions/[id]/download/route.ts",
      "src/app/api/versions/[id]/files/route.ts",
      "src/app/api/projects/[slug]/preview/[...path]/route.ts",
    ]) {
      expect(read(route), route).toContain("assertNotGuest(");
    }
    expect(read("src/app/api/prospects/route.ts")).toMatch(/forViewer|assertNotGuest/);
  });

  it("pages that show contact details pass them through forViewer", () => {
    for (const page of [
      "src/app/(app)/prospects/page.tsx",
      "src/app/(app)/prospects/[id]/page.tsx",
      "src/app/(app)/discover/[id]/page.tsx",
      "src/app/(app)/outreach/page.tsx",
      "src/app/(app)/audit/page.tsx",
      "src/app/(app)/studio/[id]/page.tsx",
    ]) {
      expect(read(page), page).toContain("forViewer(");
    }
  });
});

/* ----------------------------------------------------------------- demo seed */

describe("the demo seed", () => {
  const seed = read("prisma/seed-demo.ts");

  it("calls no discovery, crawl or model provider", () => {
    expect(seed).not.toMatch(/runCampaign|auditProspect|researchWebsite|getBusinessDataProvider|getAIProvider/);
    expect(seed).not.toMatch(/\bfetch\(/);
  });

  it("never writes a sent message and never claims a model wrote one", () => {
    expect(seed).not.toMatch(/status:\s*"sent"/);
    expect(seed).toContain("generatedByAI: false");
  });

  it("marks what it writes as mock and uses reserved domains only", () => {
    expect(seed).toContain("isMock: true");
    expect(seed).toContain(".example");
    expect(seed).not.toMatch(/\.(com|in|co\.in|org)\b/);
  });

  it("refuses the default workspace and anything it did not create", () => {
    expect(seed).toContain("slug === appConfig.defaultWorkspaceSlug");
    expect(seed).toContain("source: { not: SOURCE }");
  });
});
