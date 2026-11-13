"use client";

import Link from "next/link";
import { NavPending } from "./NavPending";
import { usePathname } from "next/navigation";
import { NAV, NAV_GROUPS } from "@/config/nav";
import { cn, formatCurrency } from "@/lib/utils";
import { BrandMark, Wordmark } from "./Brand";
import { NavIcon } from "./icon";

export type ShellCounts = {
  drafts: number;
  tasks: number;
  unaudited: number;
  projects: number;
};

export type ShellSpend = {
  monthUsd: number | null;
  budgetUsd: number | null;
  jobsToday: number;
};

export function isActivePath(pathname: string, href: string): boolean {
  if (href === "/") return pathname === "/";
  return pathname === href || pathname.startsWith(`${href}/`);
}

/** Desktop sidebar. The mobile equivalent is MobileNav. */
export function Sidebar({
  workspaceName,
  mode,
  guest,
  counts,
  spend,
  userName,
  userEmail,
}: {
  workspaceName: string;
  mode: "demo" | "live";
  guest: boolean;
  counts: ShellCounts;
  spend: ShellSpend;
  userName: string | null;
  userEmail: string | null;
}) {
  const pathname = usePathname();

  const budgetPct =
    spend.budgetUsd && spend.budgetUsd > 0 && spend.monthUsd != null
      ? Math.min(100, Math.round((spend.monthUsd / spend.budgetUsd) * 100))
      : null;

  return (
    <aside className="hidden lg:flex w-60 shrink-0 border-r border-line bg-surface/70 flex-col">
      {/*
        The wordmark links to Home. Same rule as the mobile mark in Topbar:
        the logo is a Home button on every page, and never anything else.
      */}
      <Link
        href="/"
        aria-label="Go to Overview"
        className="h-14 flex items-center gap-2.5 px-4 shrink-0 hover:bg-surface-2 transition-colors"
      >
        <BrandMark />
        <Wordmark className="text-[14px]" />
      </Link>

      <nav className="flex-1 overflow-y-auto flex flex-col gap-6 px-3 pt-2 pb-4" aria-label="Sections">
        {NAV_GROUPS.map((group) => {
          const items = NAV.filter((n) => n.group === group.id);
          if (!items.length) return null;
          return (
            <div key={group.id}>
              <p className="label px-2.5 mb-1.5 text-ink-4">{group.label}</p>
              <ul className="flex flex-col gap-0.5">
                {items.map((item) => {
                  const active = isActivePath(pathname, item.href);
                  const count = item.badge ? counts[item.badge] : 0;
                  return (
                    <li key={item.href}>
                      <Link
                        href={item.href}
                        aria-current={active ? "page" : undefined}
                        title={item.description}
                        className={cn(
                          "group flex items-center gap-2.5 h-8.5 px-2.5 rounded-sm text-[13px] transition-colors",
                          active
                            ? "bg-surface-3 text-ink font-medium shadow-panel"
                            : "text-ink-2 hover:bg-surface-2 hover:text-ink",
                        )}
                      >
                        <NavIcon
                          name={item.icon}
                          className={cn(
                            "size-4 shrink-0 transition-colors",
                            active ? "text-accent" : "text-ink-4 group-hover:text-ink-3",
                          )}
                        />
                        <span className="truncate">{item.label}</span>
                        {/* Sits where the count badge sits, so a pending row
                            is the same height as a settled one. */}
                        <NavPending className="ml-auto" />
                        {count > 0 ? (
                          <span
                            className={cn(
                              "tabular ml-auto text-[11px] rounded-full px-1.5 leading-[18px] min-w-[18px] text-center [&:not(:first-child)]:ml-1",
                              active ? "bg-accent-soft text-accent" : "bg-surface-3 text-ink-3",
                            )}
                          >
                            {count}
                          </span>
                        ) : null}
                      </Link>
                    </li>
                  );
                })}
              </ul>
            </div>
          );
        })}
      </nav>

      <div className="shrink-0 p-3 flex flex-col gap-1 border-t border-line">
        <Link
          href="/ai?tab=cost"
          className="block rounded-sm px-2.5 py-2 hover:bg-surface-2 transition-colors"
        >
          <div className="flex items-baseline gap-2">
            <span className="label">AI spend this month</span>
            <span className="tabular ml-auto text-[12px] text-ink-2">
              {spend.monthUsd == null ? "not priced" : formatCurrency(spend.monthUsd, "USD")}
            </span>
          </div>
          {budgetPct != null ? (
            <div className="mt-2 h-1 bg-surface-3 rounded-full overflow-hidden">
              <div
                className={cn(
                  "h-full rounded-full",
                  budgetPct >= 100 ? "bg-danger" : budgetPct >= 80 ? "bg-warn" : "bg-accent",
                )}
                style={{ width: `${budgetPct}%` }}
              />
            </div>
          ) : (
            <p className="mt-0.5 text-[11px] text-ink-4">
              {spend.jobsToday} job{spend.jobsToday === 1 ? "" : "s"} today
            </p>
          )}
        </Link>

        <Link
          href="/settings"
          aria-current={isActivePath(pathname, "/settings") ? "page" : undefined}
          className={cn(
            "group flex items-center gap-2.5 h-8.5 px-2.5 rounded-sm text-[13px] transition-colors",
            isActivePath(pathname, "/settings")
              ? "bg-surface-3 text-ink font-medium"
              : "text-ink-2 hover:bg-surface-2 hover:text-ink",
          )}
        >
          <NavIcon name="settings" className="size-4 text-ink-4 group-hover:text-ink-3" />
          Settings
          {mode === "demo" ? (
            <span
              title="No external credentials configured. Providers are mocked and labelled as such."
              className="ml-auto text-[10.5px] text-warn bg-warn-soft border border-warn-line rounded-sm px-1 leading-4"
            >
              Mock providers
            </span>
          ) : null}
        </Link>

        <Link
          href="/account"
          className="flex items-center gap-2.5 rounded-sm px-2.5 py-2 hover:bg-surface-2 transition-colors"
        >
          <span
            aria-hidden
            className="size-7 rounded-sm bg-surface-3 border border-line text-[11px] font-semibold text-ink-2 grid place-items-center shrink-0"
          >
            {guest ? <NavIcon name="eye" className="size-3.5" /> : (userName ?? "?").slice(0, 1).toUpperCase()}
          </span>
          <span className="min-w-0 flex-1">
            <span className="block text-[12.5px] text-ink truncate">
              {guest ? "Guest" : (userName ?? "Not signed in")}
            </span>
            <span className="block text-[11px] text-ink-4 truncate">
              {guest ? "Read-only demo" : userEmail || workspaceName}
            </span>
          </span>
        </Link>
      </div>
    </aside>
  );
}
