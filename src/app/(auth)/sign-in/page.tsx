import { Suspense } from "react";

import { enterGuestAction } from "@/app/actions";
import { appConfig, capabilities } from "@/config/app";
import { AuthForm } from "@/components/features/AuthForms";
import { Button, InfoNote } from "@/components/ui/primitives";

export const metadata = { title: "Sign in" };

/**
 * Reasons another route sent the visitor here. Each one used to arrive as a
 * query string nothing read, so the visitor saw a sign-in form and no
 * explanation of why they were looking at it.
 */
const NOTICES: Record<string, { tone: "warn" | "info"; title: string; body: string }> = {
  "invite-only": {
    tone: "info",
    title: "Accounts are by invitation.",
    body: "There is no public sign-up. If you were invited, sign in with the email the invitation went to.",
  },
  "demo-unavailable": {
    tone: "warn",
    title: "The demo is not available right now.",
    body: "It is either switched off on this deployment or its sample workspace has not been created.",
  },
};

export default async function Page({ searchParams }: PageProps<"/sign-in">) {
  const params = await searchParams;
  const errorKey = typeof params.error === "string" ? params.error : null;
  const notice = errorKey ? NOTICES[errorKey] : undefined;

  return (
    <div className="w-full max-w-sm">
      {notice ? (
        <div className="mb-5">
          <InfoNote tone={notice.tone}>
            <strong className="font-semibold">{notice.title}</strong> {notice.body}
          </InfoNote>
        </div>
      ) : null}

      <Suspense
        fallback={
          <div className="w-full max-w-sm" aria-busy="true">
            <div className="h-7 w-40 skeleton" />
            <div className="mt-3 h-4 w-64 skeleton" />
            <div className="mt-6 h-56 skeleton" />
          </div>
        }
      >
        <AuthForm
          mode="sign-in"
          authConfigured={capabilities.hasAuth}
          googleEnabled={appConfig.auth.googleOAuthEnabled}
        />
      </Suspense>

      {appConfig.guest.enabled ? (
        <section
          aria-labelledby="demo-heading"
          className="mt-6 rounded-md border border-dashed border-line-strong p-4"
        >
          <h2 id="demo-heading" className="text-[14px] font-semibold tracking-[-0.01em] text-ink">
            Just looking?
          </h2>
          <p className="mt-1 text-[13px] leading-relaxed text-ink-3">
            Open the demo without an account. It is a sample workspace: read-only, with contact
            details hidden.
          </p>
          <form action={enterGuestAction} className="mt-3">
            <Button type="submit" size="lg" className="w-full">
              Explore the demo
            </Button>
          </form>
        </section>
      ) : null}
    </div>
  );
}
