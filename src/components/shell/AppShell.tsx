"use client";

import { useRouter } from "next/navigation";
import { useTransition, type ReactNode } from "react";
import { exitGuestAction, markNotificationsReadAction } from "@/app/actions";
import { CommandPalette } from "./CommandPalette";
import { MobileNav } from "./MobileNav";
import { NavIcon } from "./icon";
import { Sidebar, type ShellCounts, type ShellSpend } from "./Sidebar";
import { Topbar, type NotificationRow } from "./Topbar";

/**
 * Shown on every page of a guest session, and not dismissible.
 *
 * It carries the three facts a visitor would otherwise have to discover by
 * hitting them: the records are samples, the contact details are withheld, and
 * nothing they press will run. Saying so once, up front, is what keeps the
 * refusals further in from reading as a broken product.
 */
function GuestBanner({ ctaUrl }: { ctaUrl: string | null }) {
  return (
    <div
      role="status"
      className="shrink-0 border-b border-accent-line bg-accent-soft text-ink px-3 sm:px-5 lg:px-6 py-2 flex items-center gap-x-3 gap-y-1.5 flex-wrap"
    >
      <p className="flex items-center gap-2 text-[12.5px] leading-snug min-w-0 flex-1 basis-56">
        <NavIcon name="eye" className="size-4 text-accent shrink-0" />
        <span>
          <strong className="font-semibold">You are in the demo.</strong>{" "}
          <span className="text-ink-2">
            Sample businesses, contact details hidden, nothing here runs or sends.
          </span>
        </span>
      </p>
      <div className="flex items-center gap-2 shrink-0 ml-auto">
        <a
          href={ctaUrl ?? "/sign-in"}
          className="h-8 px-3 inline-flex items-center gap-1.5 rounded-sm bg-accent text-accent-ink text-[12.5px] font-semibold hover:bg-accent-hover active:translate-y-px transition-[background-color,transform]"
        >
          {ctaUrl ? "Get access" : "Sign in"}
          <NavIcon name="arrow" className="size-3.5" />
        </a>
        <form action={exitGuestAction}>
          <button
            type="submit"
            className="h-8 px-2.5 rounded-sm text-[12.5px] text-ink-2 hover:bg-surface-2 hover:text-ink active:translate-y-px transition-colors"
          >
            Exit
          </button>
        </form>
      </div>
    </div>
  );
}

/**
 * Assembles the chrome. Everything it renders is driven by data the server
 * resolved for the current workspace; this component owns only interaction.
 */
export function AppShell({
  workspaceName,
  mode,
  guest,
  guestCtaUrl,
  counts,
  spend,
  notifications,
  userName,
  userEmail,
  children,
}: {
  workspaceName: string;
  mode: "demo" | "live";
  /** True for a visitor in the read-only sample workspace. Unrelated to `mode`. */
  guest: boolean;
  guestCtaUrl: string | null;
  counts: ShellCounts;
  spend: ShellSpend;
  notifications: NotificationRow[];
  userName: string | null;
  userEmail: string | null;
  children: ReactNode;
}) {
  const router = useRouter();
  const [, start] = useTransition();

  return (
    <div className="flex h-full">
      <Sidebar
        workspaceName={workspaceName}
        mode={mode}
        guest={guest}
        counts={counts}
        spend={spend}
        userName={userName}
        userEmail={userEmail}
      />

      <div className="flex-1 flex flex-col min-w-0">
        {guest ? <GuestBanner ctaUrl={guestCtaUrl} /> : null}

        <Topbar
          notifications={notifications}
          workspaceName={workspaceName}
          mode={mode}
          guest={guest}
          onMarkRead={() =>
            start(async () => {
              await markNotificationsReadAction();
              router.refresh();
            })
          }
        />

        {/*
          `min-w-0` is load-bearing. As a flex item, main defaults to
          min-width:auto and grows to fit its widest descendant — which for the
          Kanban board is twelve 256px columns. The board scrolls inside its own
          container; without this, it scrolled the whole document instead.
        */}
        <main id="content" tabIndex={-1} className="flex-1 min-w-0 overflow-y-auto outline-none">
          {/* The bottom padding clears the mobile tab bar. */}
          <div className="mx-auto w-full max-w-[96rem] px-4 sm:px-5 lg:px-8 py-5 sm:py-6 lg:py-7 pb-28 lg:pb-10">
            {children}
          </div>
        </main>
      </div>

      <MobileNav
        counts={counts}
        spend={spend}
        workspaceName={workspaceName}
        mode={mode}
        guest={guest}
        userName={userName}
        userEmail={userEmail}
      />
      <CommandPalette />
    </div>
  );
}
