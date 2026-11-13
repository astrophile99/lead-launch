/**
 * Guest ("demo") access — constants only, safe to import from anywhere.
 *
 * Not to be confused with `APP_MODE=demo`, which means "providers are mocked".
 * A guest is a visitor with no account who was let into one read-only
 * workspace. The two are independent: a live deployment can offer a guest
 * workspace, and a mock-mode deployment can require sign-in.
 *
 * Whether guest access is on, and which workspace it opens, is decided in
 * `src/config/app.ts`. This file holds the names the server, the proxy and the
 * UI have to agree on.
 */

/** httpOnly cookie that marks a browser as a guest. Grants viewer access to the guest workspace and nothing else. */
export const GUEST_COOKIE = "ll_guest";

/** A day. Long enough to look around, short enough that a shared machine forgets. */
export const GUEST_COOKIE_MAX_AGE = 60 * 60 * 24;

/** Stands in for a user id. There is no User row for a guest, on purpose. */
export const GUEST_USER_ID = "guest";

/**
 * What a guest receives in place of a contact detail.
 *
 * A placeholder rather than `null`, because null already means something here:
 * "this business has no phone number". Reporting a hidden number as a missing
 * one would be a false statement about the business, and would contradict the
 * contactability score sitting next to it.
 */
export const GUEST_HIDDEN = "Hidden in demo";

export function isGuestHidden(value: unknown): boolean {
  return value === GUEST_HIDDEN;
}
