import { cn } from "@/lib/utils";

/**
 * The mark and the wordmark, in one place.
 *
 * Deliberately not a link: where it goes is the caller's decision, and in the
 * app shell that decision is always "/" (see the note in Topbar). Keeping the
 * anchor out of here stops a second, differently-behaved logo from appearing.
 */
export function BrandMark({ className }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 24 24"
      aria-hidden
      className={cn("size-6 shrink-0", className)}
      fill="none"
    >
      <rect width="24" height="24" rx="6.5" className="fill-accent" />
      {/* A lead on the left, a line out to the right: the arrow in the name. */}
      <circle cx="7.25" cy="12" r="2.25" className="fill-accent-ink" />
      <path
        d="M11.5 12h6m0 0-2.75-2.75M17.5 12l-2.75 2.75"
        className="stroke-accent-ink"
        strokeWidth="1.9"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

export function Wordmark({ className }: { className?: string }) {
  return (
    <span className={cn("font-semibold tracking-[-0.02em] text-ink whitespace-nowrap", className)}>
      Lead <span className="text-ink-4 font-normal">&rarr;</span> Launch
    </span>
  );
}
