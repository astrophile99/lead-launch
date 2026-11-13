import Link from "next/link";
import { BrandMark, Wordmark } from "@/components/shell/Brand";

export const metadata = { title: "Page not found" };

/**
 * Reached for any URL no route matches, signed in or not, so it carries no app
 * chrome and assumes nothing about who is looking.
 */
export default function NotFound() {
  return (
    <main
      id="content"
      className="min-h-dvh flex flex-col items-start justify-center px-6 sm:px-10 max-w-xl mx-auto"
    >
      <Link href="/" className="flex items-center gap-2.5">
        <BrandMark className="size-7" />
        <Wordmark className="text-[15px]" />
      </Link>
      <p className="tabular mt-10 text-[13px] font-medium text-accent">404</p>
      <h1 className="mt-2 text-[28px] sm:text-[34px] font-semibold leading-[1.1] tracking-[-0.03em] text-ink">
        There is nothing at this address.
      </h1>
      <p className="mt-3 text-[14px] leading-relaxed text-ink-2 max-w-[52ch]">
        The link may be old, or the record it pointed to may belong to a different workspace.
      </p>
      <div className="mt-7 flex flex-wrap gap-2">
        <Link
          href="/"
          className="h-10 px-4 inline-flex items-center rounded-sm bg-accent text-accent-ink text-[13.5px] font-semibold hover:bg-accent-hover active:translate-y-px transition-[background-color,transform]"
        >
          Go to the overview
        </Link>
        <Link
          href="/prospects"
          className="h-10 px-4 inline-flex items-center rounded-sm border border-line-strong text-[13.5px] font-medium text-ink-2 hover:bg-surface-2 hover:text-ink active:translate-y-px transition-colors"
        >
          Open prospects
        </Link>
      </div>
    </main>
  );
}
