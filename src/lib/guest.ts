import { GUEST_HIDDEN } from "@/config/guest";

/**
 * Redaction for guest sessions.
 *
 * Runs on the server, on data on its way to a guest, so a hidden value never
 * reaches the browser at all — there is nothing to un-blur in devtools.
 *
 * This is the second of two protections, not the first. The first is
 * structural: a guest is scoped to the guest workspace like any other caller,
 * so rows in a real workspace are unreachable no matter what this function
 * misses. This one exists so that the guest workspace itself can hold
 * realistic records and still keep the part a customer pays for — who to
 * contact and how — behind an account.
 */

/** Keys whose string values identify or reach a business. */
const CONTACT_KEYS = new Set([
  "phone",
  "email",
  "website",
  "address",
  "googleUrl",
  "instagram",
  "facebook",
  "linkedin",
  "recipient",
  "identifier",
  "displayPhoneNumber",
  "emailAddress",
  // An audit, a crawled page or a deployment names the site it belongs to, and
  // the site is the business. Found by loading every page as a guest and
  // searching the response: the audit header was printing the address the
  // prospect record had just withheld.
  "url",
  "finalUrl",
  // The legal-form check names the company behind a practice and the page
  // that proves it; the greeting names the person. Each reaches the business.
  "contactName",
  "companyNumber",
  "legalEntityName",
  "legalFormEvidence",
]);

/** Keys holding lists of the same (research results). */
const CONTACT_LIST_KEYS = new Set(["phones", "emails", "socials", "addresses"]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object") return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/**
 * Returns a copy of `value` with every contact detail replaced.
 *
 * Walks plain objects and arrays only. Dates, Decimals and anything else with
 * a prototype pass through untouched, as do null and empty strings — an absent
 * value stays absent, so "no website" remains a true statement.
 */
export function redactContacts<T>(value: T): T {
  return walk(value, 0) as T;
}

function walk(value: unknown, depth: number): unknown {
  // Far deeper than any view model here; a guard against a cyclic structure.
  if (depth > 12) return value;
  if (Array.isArray(value)) return value.map((v) => walk(v, depth + 1));
  if (!isPlainObject(value)) return value;

  const out: Record<string, unknown> = {};
  for (const [key, v] of Object.entries(value)) {
    if (CONTACT_KEYS.has(key) && typeof v === "string" && v.length > 0) {
      out[key] = GUEST_HIDDEN;
    } else if (CONTACT_LIST_KEYS.has(key) && Array.isArray(v)) {
      // A list of strings collapses to one placeholder, so its length does not
      // leak either. A list of records keeps its shape and is walked instead.
      out[key] = v.every((item) => typeof item === "string")
        ? v.length > 0
          ? [GUEST_HIDDEN]
          : []
        : walk(v, depth + 1);
    } else {
      out[key] = walk(v, depth + 1);
    }
  }
  return out;
}

/** Applies `redactContacts` only when the caller is a guest. */
export function forViewer<T>(ctx: { guest: boolean }, value: T): T {
  return ctx.guest ? redactContacts(value) : value;
}
