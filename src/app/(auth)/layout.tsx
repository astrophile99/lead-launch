import type { ReactNode } from "react";
import { BrandMark, Wordmark } from "@/components/shell/Brand";
import { Locked } from "@/components/ui/primitives";

/**
 * The authentication screens sit outside the app shell: no sidebar, no tab bar,
 * nothing to click except the thing being asked for.
 *
 * On a wide screen the other half says what the product does and shows the
 * shape of one record. That record is an illustration and is labelled as one:
 * it is not a customer, and its number is not a result.
 */

const SAMPLE_FACTORS: [label: string, value: number][] = [
  ["Website quality gap", 82],
  ["Contactability", 74],
  ["Local demand", 61],
  ["Competitor pressure", 48],
];

const STEPS: [title: string, body: string][] = [
  ["Discover", "Search a category and an area. Duplicates are matched on phone, then domain."],
  ["Audit", "One real request per site, parsed into findings you can read and defend."],
  ["Score", "Weighted factors, each shown with the reasoning behind its number."],
  ["Reach out", "Drafts grounded in what was observed. Nothing sends without your approval."],
];

export default function AuthLayout({ children }: { children: ReactNode }) {
  return (
    <div className="min-h-dvh grid lg:grid-cols-[minmax(0,1fr)_minmax(0,1.1fr)]">
      <main
        id="content"
        tabIndex={-1}
        className="flex items-start sm:items-center justify-center px-5 pt-10 pb-12 sm:px-8 sm:py-12 outline-none"
      >
        {children}
      </main>

      <aside className="relative hidden lg:flex flex-col border-l border-line bg-surface overflow-hidden">
        <div aria-hidden className="dot-grid absolute inset-0" />

        <div className="relative flex flex-1 flex-col justify-between gap-10 px-12 xl:px-16 py-12">
          <div className="flex items-center gap-2.5">
            <BrandMark className="size-7" />
            <Wordmark className="text-[15px]" />
          </div>

          <div className="max-w-xl">
            <h2 className="text-[34px] xl:text-[40px] font-semibold leading-[1.08] tracking-[-0.035em] text-ink">
              Find the local businesses worth a conversation.
            </h2>
            <p className="mt-4 text-[15px] leading-relaxed text-ink-2 max-w-[52ch]">
              Search an area, audit the website each business already has, and get a score you can
              explain. Then write the first message — and decide yourself whether it goes.
            </p>

            {/* An illustration of one record. Offset rather than centred, so it
                reads as a piece of the product and not a hero graphic. */}
            <figure className="mt-10 ml-6 xl:ml-10 max-w-md rounded-lg border border-line-strong bg-paper shadow-overlay">
              <div className="flex items-start gap-3 px-4 pt-4">
                <div className="min-w-0 flex-1">
                  <p className="text-[14px] font-semibold tracking-[-0.01em] text-ink truncate">
                    Saanvi Dental Studio
                  </p>
                  <p className="text-[12px] text-ink-3">Dentist · Kothrud, Pune</p>
                </div>
                <div className="text-right shrink-0">
                  <p className="tabular text-[26px] font-semibold leading-none tracking-[-0.03em] text-accent">
                    73
                  </p>
                  <p className="mt-1 text-[11px] text-ink-4">opportunity</p>
                </div>
              </div>

              <ul className="mt-4 flex flex-col gap-2.5 px-4">
                {SAMPLE_FACTORS.map(([label, value]) => (
                  <li key={label} className="grid grid-cols-[9.5rem_1fr_1.75rem] items-center gap-3">
                    <span className="text-[12px] text-ink-2 truncate">{label}</span>
                    <span className="h-1.5 rounded-full bg-surface-3 overflow-hidden">
                      <span
                        className="block h-full rounded-full bg-accent/80"
                        style={{ width: `${value}%` }}
                      />
                    </span>
                    <span className="tabular text-right text-[12px] text-ink-3">{value}</span>
                  </li>
                ))}
              </ul>

              <div className="mt-4 flex flex-wrap items-center gap-2 border-t border-line px-4 py-3">
                <Locked label="Phone" />
                <Locked label="Email" />
                <span className="ml-auto text-[11.5px] text-ink-4">Mobile site fails on 3 checks</span>
              </div>

              <figcaption className="border-t border-line px-4 py-2 text-[11px] text-ink-4">
                Illustration. A made-up business, shown to explain the layout.
              </figcaption>
            </figure>
          </div>

          <ol className="grid grid-cols-2 gap-x-8 gap-y-5 max-w-xl">
            {STEPS.map(([title, body], i) => (
              <li key={title} className="flex gap-3">
                <span aria-hidden className="tabular text-[12px] text-accent font-semibold pt-px">
                  {String(i + 1).padStart(2, "0")}
                </span>
                <span>
                  <span className="block text-[13px] font-medium text-ink">{title}</span>
                  <span className="block text-[12.5px] text-ink-3 leading-snug">{body}</span>
                </span>
              </li>
            ))}
          </ol>
        </div>
      </aside>
    </div>
  );
}
