"use client";

import Link from "next/link";
import { useState, useSyncExternalStore } from "react";
import { cn, relativeTime } from "@/lib/utils";
import { Badge, StatusDot } from "@/components/ui/primitives";
import { BrandMark } from "./Brand";
import { NavIcon } from "./icon";

export type NotificationRow = {
  id: string;
  title: string;
  body: string | null;
  level: string;
  link: string | null;
  createdAt: string;
  readAt: string | null;
};

/**
 * The document element is the source of truth for the theme - an inline script
 * in <head> stamps it before first paint so there is no flash. This subscribes
 * to that external store rather than mirroring it into React state through an
 * effect, which would render one frame with the wrong label.
 */
const THEME_EVENT = "ll:theme-change";

function subscribeToTheme(onChange: () => void) {
  window.addEventListener(THEME_EVENT, onChange);
  return () => window.removeEventListener(THEME_EVENT, onChange);
}

function readTheme(): "light" | "dark" {
  return document.documentElement.dataset.theme === "light" ? "light" : "dark";
}

/** One shape for every icon control in the bar: 40px to touch, 32px to point at. */
const ICON_BUTTON =
  "relative size-10 sm:size-8 shrink-0 grid place-items-center rounded-sm text-ink-3 " +
  "hover:bg-surface-2 hover:text-ink active:bg-surface-3 transition-colors";

export function ThemeToggle({ className }: { className?: string }) {
  const theme = useSyncExternalStore(subscribeToTheme, readTheme, () => "dark" as const);

  return (
    <button
      type="button"
      aria-label={`Switch to ${theme === "dark" ? "light" : "dark"} theme`}
      title={`Switch to ${theme === "dark" ? "light" : "dark"} theme`}
      onClick={() => {
        const next = theme === "dark" ? "light" : "dark";
        document.documentElement.dataset.theme = next;
        try {
          window.localStorage.setItem("ll:theme", next);
        } catch {
          /* private mode: the choice simply does not persist */
        }
        window.dispatchEvent(new Event(THEME_EVENT));
      }}
      className={cn(ICON_BUTTON, className)}
    >
      <NavIcon name={theme === "dark" ? "sun" : "moon"} className="size-4" />
    </button>
  );
}

function NotificationBell({
  notifications,
  onMarkRead,
}: {
  notifications: NotificationRow[];
  onMarkRead: () => void;
}) {
  const [open, setOpen] = useState(false);
  const unread = notifications.filter((n) => !n.readAt).length;

  return (
    <div className="relative">
      <button
        type="button"
        aria-label={`Notifications${unread ? `, ${unread} unread` : ""}`}
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        title="Activity"
        className={ICON_BUTTON}
      >
        <NavIcon name="bell" className="size-4" />
        {unread > 0 ? (
          <span className="tabular absolute top-1 right-0.5 sm:top-0 sm:-right-0.5 bg-accent text-accent-ink rounded-full min-w-4 h-4 px-1 text-[10px] font-semibold grid place-items-center ring-2 ring-paper">
            {unread > 99 ? "99+" : unread}
          </span>
        ) : null}
      </button>

      {open ? (
        <>
          <button
            type="button"
            aria-hidden
            tabIndex={-1}
            className="fixed inset-0 z-30 cursor-default"
            onClick={() => setOpen(false)}
          />
          <div
            role="dialog"
            aria-label="Notifications"
            className="absolute right-0 top-11 sm:top-10 z-40 w-[min(22rem,calc(100vw-1.5rem))] max-h-[min(26rem,70dvh)] overflow-y-auto bg-surface border border-line-strong rounded-md shadow-overlay anim-pop"
          >
            <div className="sticky top-0 bg-surface border-b border-line px-3 py-2 flex items-center gap-2">
              <p className="label">Notifications</p>
              {unread > 0 ? (
                <button
                  type="button"
                  onClick={() => {
                    onMarkRead();
                    setOpen(false);
                  }}
                  className="ml-auto text-[11px] text-accent hover:underline underline-offset-2"
                >
                  Mark all read
                </button>
              ) : null}
            </div>
            {notifications.length === 0 ? (
              <p className="px-4 py-8 text-center text-[12.5px] text-ink-3 leading-relaxed">
                Nothing yet. Meaningful events only — builds, failures, replies.
              </p>
            ) : (
              <ul>
                {notifications.map((n) => {
                  const body = (
                    <div
                      className={cn(
                        "px-3 py-2 border-b border-line last:border-0",
                        !n.readAt && "bg-surface-2",
                      )}
                    >
                      <div className="flex items-start gap-2">
                        <span className="mt-1.5">
                          <StatusDot
                            tone={
                              n.level === "error"
                                ? "danger"
                                : n.level === "success"
                                  ? "ok"
                                  : n.level === "warning"
                                    ? "warn"
                                    : "info"
                            }
                          />
                        </span>
                        <div className="min-w-0">
                          <p className="text-[12px] text-ink leading-snug">{n.title}</p>
                          {n.body ? (
                            <p className="text-[11.5px] text-ink-3 leading-snug mt-0.5">{n.body}</p>
                          ) : null}
                          <p className="text-[11px] text-ink-4 mt-1">{relativeTime(n.createdAt)}</p>
                        </div>
                      </div>
                    </div>
                  );
                  return (
                    <li key={n.id}>
                      {n.link ? (
                        <Link
                          href={n.link}
                          onClick={() => setOpen(false)}
                          className="block hover:bg-surface-3"
                        >
                          {body}
                        </Link>
                      ) : (
                        body
                      )}
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
        </>
      ) : null}
    </div>
  );
}

export function Topbar({
  notifications,
  workspaceName,
  mode,
  guest,
  onMarkRead,
}: {
  notifications: NotificationRow[];
  workspaceName: string;
  mode: "demo" | "live";
  guest: boolean;
  onMarkRead: () => void;
}) {
  return (
    <header className="h-14 shrink-0 border-b border-line bg-paper/80 backdrop-blur-md flex items-center gap-1.5 sm:gap-2 px-3 sm:px-5 lg:px-6 sticky top-0 z-30">
      {/*
        The mark is a link to Home, on every page, on every breakpoint.
        It is not a menu toggle and it does not go back - a logo that does
        something different depending on where you are is a logo you stop
        trusting. The mobile menu has its own control in the bottom bar.
      */}
      <Link
        href="/"
        aria-label="Go to Overview"
        title="Overview"
        className="lg:hidden size-10 -ml-1.5 shrink-0 grid place-items-center rounded-sm hover:bg-surface-2 active:bg-surface-3 transition-colors"
      >
        <BrandMark />
      </Link>

      <div className="flex items-center gap-2 min-w-0 mr-1">
        <span className="text-[13.5px] sm:text-[13px] text-ink truncate font-medium">
          {workspaceName}
        </span>
        {guest ? (
          <Badge tone="accent" title="A read-only sample workspace. Contact details are hidden.">
            Demo
          </Badge>
        ) : mode === "demo" ? (
          <Badge
            tone="warn"
            title="No external credentials configured. Providers are mocked and labelled as such."
          >
            <span className="hidden sm:inline">Mock providers</span>
            <span className="sm:hidden">Mock</span>
          </Badge>
        ) : null}
      </div>

      <button
        type="button"
        onClick={() => window.dispatchEvent(new Event("ll:open-command"))}
        aria-label="Search or jump to"
        className="ml-auto hidden sm:flex items-center gap-2 h-8 pl-2.5 pr-1.5 rounded-sm border border-line bg-surface text-[12.5px] text-ink-3 hover:border-line-strong hover:text-ink-2 transition-colors w-[18rem] max-w-[18rem] min-w-0"
      >
        <NavIcon name="search" className="size-3.5 shrink-0" />
        <span className="truncate">Search or jump to…</span>
        <kbd className="ml-auto text-[10.5px] font-sans border border-line rounded-[4px] px-1 py-px bg-surface-2 text-ink-4">
          Ctrl K
        </kbd>
      </button>

      {/* On a phone the search is one tap target, not a text field to squeeze. */}
      <button
        type="button"
        onClick={() => window.dispatchEvent(new Event("ll:open-command"))}
        aria-label="Search or jump to"
        className={cn(ICON_BUTTON, "sm:hidden ml-auto")}
      >
        <NavIcon name="search" className="size-4" />
      </button>

      <NotificationBell notifications={notifications} onMarkRead={onMarkRead} />
      <ThemeToggle />
    </header>
  );
}
