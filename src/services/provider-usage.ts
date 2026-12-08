import { appConfig } from "@/config/app";
import { prisma } from "@/db/client";

/**
 * External provider call counters.
 *
 * Google Places is billed per request past a monthly free allowance, and the
 * failure mode of not tracking it is a bill nobody expected. This counts
 * requests and cache hits per provider per month, so the app can answer "how
 * much of the free allowance is left" with a number rather than a shrug.
 *
 * What it does not do is invent a price. `estimatedUsd` is only set where a
 * per-request price is actually configured; everywhere else the UI reports the
 * call count and says the money figure is unknown, in line with the same rule
 * that governs AI spend.
 */

/** USD per request, where the provider publishes a simple per-call price. */
const UNIT_PRICE: Record<string, number | null> = {
  "google-places": null,
  // Keyed by provider id, which is what recordUsage is called with. "overpass"
  // is kept as an alias so rows written before the ids were reconciled still
  // price and label correctly rather than reading as an unknown provider.
  openstreetmap: 0, // Free, open data. Zero is a fact here, not a guess.
  overpass: 0,
  crawl: 0, // Our own bandwidth.
  pagespeed: 0, // Free tier; a key only raises the quota.
  gmail: 0,
  smtp: 0, // Your own mailbox.
  imap: 0,
  meta: null,
  // Scavio bills in credits, about $0.01 each, one credit per page of 20
  // results. Priced per credit, not per request: see `units` below.
  scavio: 0.01,
  "companies-house": 0, // Free public API, rate-limited.
};

/** USD per billed unit, or null where no price is configured. */
export function unitPriceFor(provider: string): number | null {
  return UNIT_PRICE[provider] ?? null;
}

export function periodKey(at: Date = new Date()): string {
  return `${at.getUTCFullYear()}-${String(at.getUTCMonth() + 1).padStart(2, "0")}`;
}

export async function recordUsage(
  workspaceId: string,
  provider: string,
  delta: {
    requests?: number;
    cachedHits?: number;
    errors?: number;
    /**
     * Billed units, where the provider bills by something other than the
     * request (Scavio's credits). Defaults to the request count.
     */
    units?: number;
  },
): Promise<void> {
  const period = periodKey();
  const requests = delta.requests ?? 0;
  const billable = delta.units ?? requests;
  const price = UNIT_PRICE[provider];

  await prisma.providerUsage.upsert({
    where: { workspaceId_provider_period: { workspaceId, provider, period } },
    create: {
      workspaceId,
      provider,
      period,
      requests,
      cachedHits: delta.cachedHits ?? 0,
      errors: delta.errors ?? 0,
      estimatedUsd: price != null ? billable * price : null,
      lastRequestAt: requests > 0 ? new Date() : null,
    },
    update: {
      requests: { increment: requests },
      cachedHits: { increment: delta.cachedHits ?? 0 },
      errors: { increment: delta.errors ?? 0 },
      ...(price != null ? { estimatedUsd: { increment: billable * price } } : {}),
      ...(requests > 0 ? { lastRequestAt: new Date() } : {}),
    },
  });
}

export type UsageRow = {
  provider: string;
  label: string;
  period: string;
  requests: number;
  cachedHits: number;
  errors: number;
  estimatedUsd: number | null;
  priced: boolean;
  /** Null where the provider has no published free allowance we track. */
  freeAllowance: number | null;
  freeRemaining: number | null;
  lastRequestAt: string | null;
  note: string;
};

const LABELS: Record<string, string> = {
  "google-places": "Google Places",
  openstreetmap: "OpenStreetMap (Overpass)",
  overpass: "OpenStreetMap (Overpass)",
  crawl: "Direct website crawl",
  pagespeed: "PageSpeed Insights",
  gmail: "Gmail API",
  smtp: "Your mailbox (SMTP)",
  imap: "Reply detection (IMAP)",
  meta: "Meta Graph API",
  scavio: "Scavio (Google Maps)",
  "companies-house": "Companies House",
};

const NOTES: Record<string, string> = {
  "google-places":
    "Billed per request past the free allowance. Cached results and the free layers below it exist to keep this number low.",
  openstreetmap:
    "Free and open. Rate-limited by the operators rather than priced, so the app throttles rather than pays.",
  overpass:
    "Free and open. Rate-limited by the operators rather than priced, so the app throttles rather than pays.",
  crawl: "Our own bandwidth only. The cheapest and most accurate source of what a business offers.",
  pagespeed: "Free. A key raises the quota rather than unlocking the API.",
  gmail: "Free within Google's per-account sending limits.",
  meta: "Conversation-priced by Meta for WhatsApp; Instagram messaging is not billed per message.",
  smtp: "Your own mailbox. Free; the limit that matters is the daily cap, which protects its reputation.",
  imap: "Your own mailbox, read-only. Free.",
  scavio:
    "About $0.01 a credit, one credit per page of 20 places. Used only after OpenStreetMap, because it costs money.",
  "companies-house": "Free. Used to confirm a UK practice is a limited company before it is emailed.",
};

export async function getUsage(workspaceId: string, period = periodKey()): Promise<UsageRow[]> {
  const rows = await prisma.providerUsage.findMany({
    where: { workspaceId, period },
    orderBy: { requests: "desc" },
  });

  return rows.map((r) => {
    const freeAllowance =
      r.provider === "google-places" ? appConfig.research.googleFreeCallsPerMonth : null;
    return {
      provider: r.provider,
      label: LABELS[r.provider] ?? r.provider,
      period: r.period,
      requests: r.requests,
      cachedHits: r.cachedHits,
      errors: r.errors,
      estimatedUsd: r.estimatedUsd,
      priced: UNIT_PRICE[r.provider] != null,
      freeAllowance,
      freeRemaining: freeAllowance != null ? Math.max(0, freeAllowance - r.requests) : null,
      lastRequestAt: r.lastRequestAt?.toISOString() ?? null,
      note: NOTES[r.provider] ?? "",
    };
  });
}

/**
 * How much work the cache saved.
 *
 * Reported as a ratio rather than as money, because the money it saved depends
 * on a Google price this app does not have.
 */
export async function cacheEffectiveness(workspaceId: string, period = periodKey()) {
  const rows = await prisma.providerUsage.findMany({ where: { workspaceId, period } });
  const requests = rows.reduce((n, r) => n + r.requests, 0);
  const cached = rows.reduce((n, r) => n + r.cachedHits, 0);
  const total = requests + cached;
  return {
    requests,
    cached,
    hitRate: total > 0 ? Math.round((cached / total) * 100) : null,
  };
}
