"use client";

import Link from "next/link";
import { NavPending } from "./NavPending";
import { usePathname } from "next/navigation";
import { useEffect, useState } from "react";
import { exitGuestAction } from "@/app/actions";
import { MOBILE_MORE, MOBILE_PRIMARY, NAV } from "@/config/nav";
import { cn, formatCurrency } from "@/lib/utils";
import { NavIcon } from "./icon";
import { isActivePath, type ShellCounts, type ShellSpend } from "./Sidebar";

/**
 * Mobile navigation.
 *
 * Not a shrunken sidebar: four thumb-reachable destinations plus a More sheet
 * carrying everything else. The bar is fixed to the bottom and respects the
 * home-indicator safe area, and the app reserves space for it so nothing is
 * ever hidden behind it.
 */
export function MobileNav({
  counts,
  spend,
  workspaceName,
  mode,
  guest,
  userName,
  userEmail,
}: {
  counts: ShellCounts;
  spend: ShellSpend;
  workspaceName: string;
  mode: "demo" | "live";
  guest: boolean;
  userName: string | null;
  userEmail: string | null;
}) {
  const pathname = usePathname();
  const [moreOpen, setMoreOpen] = useState(false);

  // Lock the page behind the sheet, or iOS scrolls the body under it.
  useEffect(() => {
    if (!moreOpen) return;
    const previous = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setMoreOpen(false);
    };
    window.addEventListener("keydown", onKey);
    return () => {
      document.body.style.overflow = previous;
      window.removeEventListener("keydown", onKey);
    };
  }, [moreOpen]);

  const primary = MOBILE_PRIMARY.map((href) => NAV.find((n) => n.href === href)).filter(
    (n): n is (typeof NAV)[number] => Boolean(n),
  );
  const more = MOBILE_MORE.map((href) => NAV.find((n) => n.href === href)).filter(
    (n): n is (typeof NAV)[number] => Boolean(n),
  );

  const moreActive = more.some((n) => isActivePath(pathname, n.href));

  const TAB =
    "relative w-full flex flex-col items-center justify-center gap-1 h-[58px] text-[11px] font-medium transition-colors active:bg-surface-2";

  return (
    <>
      <nav
        aria-label="Primary"
        className="lg:hidden fixed inset-x-0 bottom-0 z-40 bg-surface/90 backdrop-blur-md border-t border-line pb-safe"
      >
        <ul className="grid grid-cols-5 max-w-lg mx-auto">
          {primary.map((item) => {
            const active = isActivePath(pathname, item.href);
            const count = item.badge ? counts[item.badge] : 0;
            return (
              <li key={item.href}>
                <Link
                  href={item.href}
                  aria-current={active ? "page" : undefined}
                  onClick={() => setMoreOpen(false)}
                  className={cn(TAB, active ? "text-ink" : "text-ink-3")}
                >
                  {/* The active tab is marked on the bar's top edge, where the
                      thumb is not covering it. */}
                  {active ? (
                    <span
                      aria-hidden
                      className="absolute top-0 inset-x-5 h-0.5 rounded-b-full bg-accent"
                    />
                  ) : null}
                  <span className="relative grid place-items-center size-5">
                    {/* The spinner replaces the icon rather than joining it:
                        the bar is a fixed five-column grid, so anything that
                        adds width here shifts every other tab. */}
                    <NavPending className="size-4">
                      <NavIcon
                        name={item.icon}
                        className={cn("size-5", active && "text-accent")}
                      />
                    </NavPending>
                    {count > 0 ? (
                      <span className="tabular absolute -top-1.5 -right-2.5 min-w-4 h-4 px-1 rounded-full bg-accent text-accent-ink text-[9.5px] font-semibold leading-4 text-center ring-2 ring-surface">
                        {count > 99 ? "99+" : count}
                      </span>
                    ) : null}
                  </span>
                  {item.shortLabel ?? item.label}
                </Link>
              </li>
            );
          })}

          <li>
            <button
              type="button"
              aria-expanded={moreOpen}
              aria-controls="mobile-more-sheet"
              onClick={() => setMoreOpen((v) => !v)}
              className={cn(TAB, moreOpen || moreActive ? "text-ink" : "text-ink-3")}
            >
              {moreActive && !moreOpen ? (
                <span
                  aria-hidden
                  className="absolute top-0 inset-x-5 h-0.5 rounded-b-full bg-accent"
                />
              ) : null}
              <NavIcon
                name={moreOpen ? "close" : "more"}
                className={cn("size-5", (moreOpen || moreActive) && "text-accent")}
              />
              {moreOpen ? "Close" : "More"}
            </button>
          </li>
        </ul>
      </nav>

      {moreOpen ? (
        // Sits under the tab bar (z-40 → z-[39]) so the bar stays usable and
        // its More tab becomes the close control, right where the thumb is.
        <div className="lg:hidden fixed inset-0 z-[39] flex flex-col justify-end">
          <button
            type="button"
            aria-label="Close menu"
            onClick={() => setMoreOpen(false)}
            className="absolute inset-0 bg-black/60 anim-fade"
          />
          <div
            id="mobile-more-sheet"
            role="dialog"
            aria-modal="true"
            aria-label="More sections"
            className="relative anim-sheet bg-surface border-t border-line-strong rounded-t-[20px] shadow-overlay max-h-[82dvh] overflow-y-auto"
          >
            <div className="pb-[calc(58px+env(safe-area-inset-bottom))]">
              <div aria-hidden className="pt-2.5 pb-1 grid place-items-center">
                <span className="h-1 w-9 rounded-full bg-surface-4" />
              </div>

              <Link
                href="/account"
                onClick={() => setMoreOpen(false)}
                className="mx-3 mt-1 px-3 py-3 flex items-center gap-3 rounded-md bg-surface-2 active:bg-surface-3"
              >
                <span
                  aria-hidden
                  className="size-9 rounded-sm bg-surface-3 border border-line text-[13px] font-semibold text-ink-2 grid place-items-center shrink-0"
                >
                  {guest ? (
                    <NavIcon name="eye" className="size-4" />
                  ) : (
                    (userName ?? "?").slice(0, 1).toUpperCase()
                  )}
                </span>
                <span className="min-w-0 flex-1">
                  <span className="block text-[14px] font-medium text-ink truncate">
                    {guest ? "Guest" : (userName ?? workspaceName)}
                  </span>
                  <span className="block text-[12px] text-ink-3 truncate">
                    {guest
                      ? "Read-only demo"
                      : userEmail || (mode === "demo" ? "Mock providers" : workspaceName)}
                  </span>
                </span>
                <NavIcon name="arrow" className="size-4 text-ink-4 shrink-0" />
              </Link>

              <ul className="p-3 grid grid-cols-2 gap-2">
                {more.map((item) => {
                  const active = isActivePath(pathname, item.href);
                  const count = item.badge ? counts[item.badge] : 0;
                  return (
                    <li key={item.href}>
                      <Link
                        href={item.href}
                        onClick={() => setMoreOpen(false)}
                        aria-current={active ? "page" : undefined}
                        className={cn(
                          "relative flex flex-col gap-2 p-3 h-full rounded-md border transition-colors",
                          active
                            ? "bg-accent-soft border-accent-line text-ink"
                            : "bg-surface border-line text-ink-2 active:bg-surface-2",
                        )}
                      >
                        <span className="flex items-center gap-2">
                          <NavPending className="size-[18px]">
                            <NavIcon
                              name={item.icon}
                              className={cn(
                                "size-[18px] shrink-0",
                                active ? "text-accent" : "text-ink-3",
                              )}
                            />
                          </NavPending>
                          {count > 0 ? (
                            <span className="tabular ml-auto text-[11px] text-ink-2 bg-surface-3 rounded-full px-1.5 leading-[18px]">
                              {count}
                            </span>
                          ) : null}
                        </span>
                        <span className="min-w-0">
                          <span className="block text-[13.5px] font-medium text-ink truncate">
                            {item.label}
                          </span>
                          <span className="block text-[11.5px] text-ink-3 leading-snug line-clamp-2">
                            {item.description}
                          </span>
                        </span>
                      </Link>
                    </li>
                  );
                })}
              </ul>

              <div className="px-3 pb-4 flex flex-col gap-2">
                <Link
                  href="/ai?tab=cost"
                  onClick={() => setMoreOpen(false)}
                  className="flex items-center justify-between text-[12.5px] text-ink-3 border border-line rounded-md px-3 h-11 active:bg-surface-2"
                >
                  <span>AI spend this month</span>
                  <span className="tabular text-ink">
                    {spend.monthUsd == null ? "not priced" : formatCurrency(spend.monthUsd, "USD")}
                  </span>
                </Link>

                {guest ? (
                  <form action={exitGuestAction}>
                    <button
                      type="submit"
                      className="w-full flex items-center justify-center gap-2 text-[13px] font-medium text-ink-2 border border-line rounded-md h-11 active:bg-surface-2"
                    >
                      <NavIcon name="exit" className="size-4" />
                      Exit the demo
                    </button>
                  </form>
                ) : null}
              </div>
            </div>
          </div>
        </div>
      ) : null}
    </>
  );
}
