import { appConfig } from "@/config/app";
import { AppError, notConfigured, toAppError } from "@/lib/errors";
import { throttleHost } from "@/lib/rate-limit";
import { normaliseUrl } from "@/lib/utils";
import type { BusinessRecord, DiscoveryQuery, DiscoveryResult } from "@/types";
import type { BusinessDataProvider, ProviderHealth } from "./types";

/**
 * Scavio: Google Maps results through a paid API.
 *
 * Written from Scavio's published API behaviour, not from any other client.
 * One `search()` call is one page of up to 20 places, so the campaign runner's
 * loop decides how many pages to buy and every page is counted.
 *
 * What Maps gives and what it does not: name, website, phone, address,
 * category, rating and review count, and nothing about email. Emails come
 * from crawling the practice's own site later, which is free.
 */

const ENDPOINT = "https://api.scavio.dev/api/v2/google/maps/search";
const HOST = "api.scavio.dev";
const PAGE_SIZE = 20;
/** Scavio serves `start` 0..100, so six pages and 120 places per query. */
const LAST_START = 100;
/** About one request a second on a free account. */
const MIN_INTERVAL_MS = 1050;
export const SCAVIO_USD_PER_CREDIT = 0.01;

type ScavioPlace = {
  title?: string;
  website?: string;
  phone?: string;
  address?: string;
  type?: string;
  place_id?: string;
  rating?: number | string;
  reviews?: number | string;
  gps_coordinates?: { latitude?: number; longitude?: number };
};

type ScavioResponse = {
  local_results?: ScavioPlace[];
  credits_used?: number;
};

const num = (v: unknown): number | null => {
  const n = typeof v === "string" ? Number(v.replace(/[^0-9.]/g, "")) : typeof v === "number" ? v : NaN;
  return Number.isFinite(n) ? n : null;
};

/** Pure: one Scavio place onto the app's record. Exported for tests. */
export function mapScavioPlace(p: ScavioPlace, query: DiscoveryQuery): BusinessRecord | null {
  const name = p.title?.trim();
  if (!name) return null;
  return {
    externalId: p.place_id ?? null,
    name,
    category: p.type?.trim() || query.category,
    subcategory: null,
    description: null,
    address: p.address?.trim() || null,
    city: query.city,
    area: query.area ?? null,
    country: query.country,
    lat: p.gps_coordinates?.latitude ?? null,
    lng: p.gps_coordinates?.longitude ?? null,
    phone: p.phone?.trim() || null,
    email: null,
    website: normaliseUrl(p.website),
    googleUrl: p.place_id ? `https://www.google.com/maps/place/?q=place_id:${encodeURIComponent(p.place_id)}` : null,
    instagram: null,
    facebook: null,
    linkedin: null,
    rating: num(p.rating),
    reviewCount: num(p.reviews),
    hours: null,
    services: null,
    images: null,
    logoUrl: null,
  };
}

/** Credits a campaign of this size will use, at most: one per page of 20. */
export function scavioCreditsFor(targetCount: number): number {
  return Math.min(LAST_START / PAGE_SIZE + 1, Math.max(1, Math.ceil(targetCount / PAGE_SIZE)));
}

/**
 * The most one campaign run can use, whatever its size: a run keeps paging
 * past duplicates until it meets its target or the results end.
 */
export const SCAVIO_MAX_CREDITS_PER_RUN = LAST_START / PAGE_SIZE + 1;

export class ScavioProvider implements BusinessDataProvider {
  readonly id = "scavio";
  readonly label = "Scavio (Google Maps)";
  readonly isMock = false;
  readonly reputationFilters = true;

  isConfigured(): boolean {
    return Boolean(appConfig.businessData.scavio);
  }

  health(): ProviderHealth {
    return {
      id: this.id,
      label: this.label,
      configured: this.isConfigured(),
      isMock: false,
      setupHint:
        "Set SCAVIO_API_KEY (scavio.dev; 50 free credits, then about $0.01 per page of 20 places). Used after OpenStreetMap, before Google Places.",
    };
  }

  async search(query: DiscoveryQuery): Promise<DiscoveryResult> {
    const key = appConfig.businessData.scavio;
    if (!key) {
      throw notConfigured("Scavio", "Add SCAVIO_API_KEY to the server's environment, or pick another provider.");
    }

    const start = Math.max(0, Number(query.cursor ?? 0) || 0);
    if (start > LAST_START) {
      return { records: [], nextCursor: null, isMock: false, providerId: this.id };
    }

    // The place goes in the text: without coordinates, Scavio otherwise picks
    // a city of its own choosing in the right country.
    const place = [query.area, query.city, query.country].filter(Boolean).join(", ");
    const text = [query.category, query.keywords].filter(Boolean).join(" ");

    await throttleHost(HOST, MIN_INTERVAL_MS);

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 30_000);
    let payload: ScavioResponse;
    try {
      const res = await fetch(ENDPOINT, {
        method: "POST",
        signal: controller.signal,
        headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
        body: JSON.stringify({ query: `${text} ${place}`.trim(), start }),
      });

      if ([401, 402, 403, 429].includes(res.status)) {
        const why: Record<number, string> = {
          401: "Scavio rejected the API key.",
          402: "The Scavio account is out of credits.",
          403: "Scavio refused the request.",
          429: "Scavio is rate-limiting this key.",
        };
        throw new AppError({
          kind: res.status === 429 ? "rate-limited" : res.status === 401 ? "unauthenticated" : "blocked",
          message: why[res.status],
          remedy:
            res.status === 402
              ? "Top up credits at scavio.dev, or run this search on OpenStreetMap, which is free."
              : res.status === 429
                ? "Wait a minute and run the campaign again."
                : "Check SCAVIO_API_KEY on the server.",
          retryable: res.status === 429,
        });
      }
      if (!res.ok) {
        // The body is not logged or echoed: it can repeat the request back.
        throw new AppError({
          kind: "provider-error",
          message: `Scavio returned HTTP ${res.status}.`,
          remedy: "Try again shortly, or use another discovery provider.",
          retryable: res.status >= 500,
        });
      }
      try {
        payload = (await res.json()) as ScavioResponse;
      } catch {
        // A 2xx is billed even when its body is unreadable.
        payload = { local_results: [], credits_used: 1 };
      }
    } catch (e) {
      throw toAppError(e, "Check network access to api.scavio.dev and retry.");
    } finally {
      clearTimeout(timer);
    }

    const places = Array.isArray(payload.local_results) ? payload.local_results : [];
    const records = places
      .map((p) => mapScavioPlace(p, query))
      .filter((r): r is BusinessRecord => r !== null)
      .filter((r) => {
        if (query.minRating != null && (r.rating ?? 0) < query.minRating) return false;
        if (query.minReviews != null && (r.reviewCount ?? 0) < query.minReviews) return false;
        if (query.websiteFilter === "none" && r.website) return false;
        if ((query.websiteFilter === "good" || query.websiteFilter === "poor") && !r.website) return false;
        return true;
      });

    // A short page is the last one.
    const next = places.length >= PAGE_SIZE && start + PAGE_SIZE <= LAST_START ? String(start + PAGE_SIZE) : null;

    return {
      records,
      nextCursor: next,
      isMock: false,
      providerId: this.id,
      billedUnits: Math.max(1, Number(payload.credits_used) || 1),
      notes:
        places.length > records.length
          ? [`${places.length - records.length} of ${places.length} places on this page did not pass the filters.`]
          : undefined,
    };
  }
}
