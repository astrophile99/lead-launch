"use client";

import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";
import {
  setCountryRuleAction,
  updateOutreachSenderAction,
  updatePricingBandsAction,
  updateSendingPolicyAction,
} from "@/app/actions";
import type { SendingPolicy } from "@/config/sending";
import { WEEKDAY_LABEL } from "@/config/sending";
import { useToast } from "@/components/ui/Toast";
import {
  Badge,
  Button,
  Checkbox,
  ErrorState,
  Field,
  InfoNote,
  Input,
  Panel,
  PanelHeader,
  Select,
  Textarea,
} from "@/components/ui/primitives";
import type { PricingBands } from "@/types";

type Err = { message: string; remedy: string } | null;

function useSave() {
  const router = useRouter();
  const toast = useToast();
  const [pending, start] = useTransition();
  const [error, setError] = useState<Err>(null);
  function save(fn: () => Promise<{ ok: boolean; error?: { message: string; remedy: string } }>, done: string) {
    setError(null);
    start(async () => {
      const res = await fn();
      if (!res.ok && res.error) {
        setError({ message: res.error.message, remedy: res.error.remedy });
        return;
      }
      toast.success(done);
      router.refresh();
    });
  }
  return { pending, error, save };
}

/* -------------------------------------------------------------- sending */

export function SendingPolicyForm({ policy, readOnly }: { policy: SendingPolicy; readOnly: boolean }) {
  const { pending, error, save } = useSave();
  const [draft, setDraft] = useState(policy);
  const set = <K extends keyof SendingPolicy>(k: K, v: SendingPolicy[K]) => setDraft((d) => ({ ...d, [k]: v }));

  return (
    <Panel>
      <PanelHeader
        title="Sending"
        hint="The daily cap counts sends only. Finding, researching and writing to leads are never limited by it."
        actions={
          <Button
            variant="primary"
            size="sm"
            loading={pending}
            disabled={readOnly}
            onClick={() => save(() => updateSendingPolicyAction(draft), "Sending policy saved")}
          >
            Save
          </Button>
        }
      />
      <div className="p-4 flex flex-col gap-4">
        <div className="grid gap-3 sm:grid-cols-3">
          <Field label="Recipients' time zone" hint="Windows and days are read in this zone.">
            <Input value={draft.timezone} onChange={(e) => set("timezone", e.target.value)} />
          </Field>
          <Field label="Window opens">
            <Input
              type="time"
              value={draft.windowStart}
              onChange={(e) => set("windowStart", e.target.value)}
            />
          </Field>
          <Field label="Window closes">
            <Input type="time" value={draft.windowEnd} onChange={(e) => set("windowEnd", e.target.value)} />
          </Field>
        </div>

        <div className="flex flex-col gap-1.5">
          <p className="label">Sending days</p>
          <div className="flex flex-wrap gap-3">
            {[1, 2, 3, 4, 5, 6, 7].map((d) => (
              <Checkbox
                key={d}
                label={WEEKDAY_LABEL[d]}
                checked={draft.days.includes(d)}
                onChange={(e) =>
                  set(
                    "days",
                    e.target.checked
                      ? [...draft.days, d].sort((a, b) => a - b)
                      : draft.days.filter((x) => x !== d),
                  )
                }
              />
            ))}
          </div>
        </div>

        <div className="grid gap-3 sm:grid-cols-3">
          <Field label="Gap from (minutes)" hint="The server refuses a send sooner than this.">
            <Input
              type="number"
              min={1}
              value={draft.minGapMinutes}
              onChange={(e) => set("minGapMinutes", Number(e.target.value))}
            />
          </Field>
          <Field label="Gap to (minutes)" hint="The paced sender waits a random gap in this range.">
            <Input
              type="number"
              min={1}
              value={draft.maxGapMinutes}
              onChange={(e) => set("maxGapMinutes", Number(e.target.value))}
            />
          </Field>
          <Field label="Leads per send" hint="2 keeps 10 leads ready for 5 emails, 30 for 15.">
            <Input
              type="number"
              min={1}
              max={5}
              value={draft.leadMultiplier}
              onChange={(e) => set("leadMultiplier", Number(e.target.value))}
            />
          </Field>
        </div>

        <div className="flex flex-col gap-2">
          <p className="label">Warm-up ramp</p>
          <p className="text-[11.5px] text-ink-3 leading-snug">
            Each row sets the daily cap from its date until the next row. 0 pauses sending. A new
            mailbox that sends a burst is what a spam filter looks for, so raise this slowly.
          </p>
          {draft.schedule.map((step, i) => (
            <div key={i} className="grid gap-2 grid-cols-[1fr_80px] sm:grid-cols-[150px_90px_1fr_auto] items-center">
              <Input
                type="date"
                value={step.from}
                aria-label="From"
                onChange={(e) =>
                  set(
                    "schedule",
                    draft.schedule.map((s, j) => (j === i ? { ...s, from: e.target.value } : s)),
                  )
                }
              />
              <Input
                type="number"
                min={0}
                value={step.cap}
                aria-label="Emails per day"
                onChange={(e) =>
                  set(
                    "schedule",
                    draft.schedule.map((s, j) => (j === i ? { ...s, cap: Number(e.target.value) } : s)),
                  )
                }
              />
              <Input
                value={step.note ?? ""}
                placeholder="Note"
                aria-label="Note"
                className="col-span-2 sm:col-span-1"
                onChange={(e) =>
                  set(
                    "schedule",
                    draft.schedule.map((s, j) => (j === i ? { ...s, note: e.target.value } : s)),
                  )
                }
              />
              <Button
                size="sm"
                variant="ghost"
                className="col-span-2 sm:col-span-1 justify-self-start"
                onClick={() => set("schedule", draft.schedule.filter((_, j) => j !== i))}
              >
                Remove
              </Button>
            </div>
          ))}
          <div>
            <Button
              size="sm"
              onClick={() =>
                set("schedule", [
                  ...draft.schedule,
                  {
                    from: new Date().toISOString().slice(0, 10),
                    cap: draft.schedule.at(-1)?.cap ?? 5,
                    note: "",
                  },
                ])
              }
            >
              Add a step
            </Button>
          </div>
        </div>

        {error ? <ErrorState compact title="Not saved" message={error.message} remedy={error.remedy} /> : null}
      </div>
    </Panel>
  );
}

/* --------------------------------------------------------------- sender */

export type SenderView = {
  senderName: string;
  senderCompany: string;
  senderWebsite: string;
  senderIntro: string;
  senderPostalAddress: string;
  outreachOffer: string;
  outreachCta: string;
  optOutLine: string;
};

export function SenderForm({ sender, readOnly }: { sender: SenderView; readOnly: boolean }) {
  const { pending, error, save } = useSave();
  const [d, setD] = useState(sender);
  const set = (k: keyof SenderView, v: string) => setD((x) => ({ ...x, [k]: v }));
  const companyLine = [d.senderCompany.trim(), d.senderWebsite.trim().replace(/^https?:\/\//, "")]
    .filter(Boolean)
    .join(" · ");

  return (
    <Panel>
      <div id="sender" />
      <PanelHeader
        title="Your sign-off and offer"
        hint="Added to every email word for word. The model writes only the part about the practice's own problem."
        actions={
          <Button
            variant="primary"
            size="sm"
            loading={pending}
            disabled={readOnly}
            onClick={() => save(() => updateOutreachSenderAction(d), "Sign-off saved")}
          >
            Save
          </Button>
        }
      />
      <div className="p-4 flex flex-col gap-3">
        <div className="grid gap-3 sm:grid-cols-3">
          <Field label="Your name" required>
            <Input value={d.senderName} onChange={(e) => set("senderName", e.target.value)} />
          </Field>
          <Field label="Company">
            <Input value={d.senderCompany} onChange={(e) => set("senderCompany", e.target.value)} />
          </Field>
          <Field label="Website">
            <Input value={d.senderWebsite} onChange={(e) => set("senderWebsite", e.target.value)} />
          </Field>
        </div>
        <Field
          label="How you introduce yourself"
          hint='One sentence, used as written: "I run Northwind Studio, a small studio that builds websites and online booking for small businesses."'
        >
          <Input value={d.senderIntro} onChange={(e) => set("senderIntro", e.target.value)} />
        </Field>
        <Field label="The offer" hint="What every first email offers. The model shapes it around the practice's problem.">
          <Input value={d.outreachOffer} onChange={(e) => set("outreachOffer", e.target.value)} />
        </Field>
        <Field label="The ask" hint="The last line before your name, word for word.">
          <Input value={d.outreachCta} onChange={(e) => set("outreachCta", e.target.value)} />
        </Field>
        <Field label="Opt-out line" hint="Ends every first email. A reply saying no thanks is recorded as an opt-out.">
          <Input value={d.optOutLine} onChange={(e) => set("optOutLine", e.target.value)} />
        </Field>
        <Field
          label="Postal address"
          hint="Required in email to the US and Canada. Empty means email to those countries is held back."
        >
          <Textarea
            rows={2}
            value={d.senderPostalAddress}
            onChange={(e) => set("senderPostalAddress", e.target.value)}
          />
        </Field>

        <div className="border border-line rounded-sm bg-surface-2 px-3 py-2.5">
          <p className="label mb-1">How every first email ends</p>
          <pre className="whitespace-pre-wrap font-sans text-[12px] text-ink-2 leading-relaxed">
            {[d.outreachCta, [d.senderName, companyLine].filter(Boolean).join("\n"), d.optOutLine]
              .filter((x) => x.trim())
              .join("\n\n") || "Nothing set yet."}
          </pre>
        </div>

        {error ? <ErrorState compact title="Not saved" message={error.message} remedy={error.remedy} /> : null}
      </div>
    </Panel>
  );
}

/* ----------------------------------------------------------- compliance */

export type CountryRow = {
  code: string;
  name: string;
  law: string;
  rule: string;
  summary: string;
  sourceUrl: string;
  override: "allow" | "block" | null;
};

const RULE_LABEL: Record<string, { label: string; tone: "ok" | "warn" | "danger" }> = {
  allowed: { label: "Allowed", tone: "ok" },
  "corporate-only": { label: "Companies only", tone: "warn" },
  "published-and-relevant": { label: "Published address, relevant offer", tone: "warn" },
  consent: { label: "Consent needed", tone: "danger" },
};

export function CountryRulesTable({ rows, readOnly }: { rows: CountryRow[]; readOnly: boolean }) {
  const router = useRouter();
  const toast = useToast();
  const [pending, start] = useTransition();

  return (
    <Panel>
      <PanelHeader
        title="Cold email by country"
        hint="Checked before a search is run, and again when an email is written, approved and sent. A summary, not legal advice: the source is linked."
      />
      <ul className="divide-y divide-line">
        {rows.map((r) => {
          const rule = RULE_LABEL[r.rule] ?? { label: r.rule, tone: "warn" as const };
          return (
            <li key={r.code} className="px-4 py-2.5 flex flex-col gap-1 sm:flex-row sm:items-start sm:gap-3">
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="text-[12.5px] font-medium text-ink">{r.name}</span>
                  <Badge tone={rule.tone}>{rule.label}</Badge>
                  {r.override ? (
                    <Badge tone={r.override === "allow" ? "ok" : "danger"}>
                      {r.override === "allow" ? "allowed by you" : "switched off"}
                    </Badge>
                  ) : null}
                </div>
                <p className="text-[11.5px] text-ink-3 leading-snug mt-0.5">
                  {r.summary}{" "}
                  <a href={r.sourceUrl} target="_blank" rel="noreferrer" className="text-accent hover:underline">
                    {r.law}
                  </a>
                </p>
              </div>
              <Select
                className="sm:w-40"
                value={r.override ?? "default"}
                disabled={readOnly || pending}
                aria-label={`Rule for ${r.name}`}
                onChange={(e) =>
                  start(async () => {
                    const res = await setCountryRuleAction(r.code, e.target.value);
                    if (!res.ok) {
                      toast.error("Not saved", res.error.message);
                      return;
                    }
                    router.refresh();
                  })
                }
              >
                <option value="default">Follow the law above</option>
                <option value="allow">I have checked: allow</option>
                <option value="block">Switch off</option>
              </Select>
            </li>
          );
        })}
      </ul>
      <div className="px-4 py-3 border-t border-line">
        <InfoNote>
          &quot;Allow&quot; never overrides a missing legal form in the UK or Ireland: that is a fact
          about one business, not a judgement about a country. A country not listed is held until you
          allow it.
        </InfoNote>
      </div>
    </Panel>
  );
}

/* -------------------------------------------------------------- pricing */

const EMPTY_BANDS: PricingBands = {
  currency: "USD",
  starter: { low: 0, high: 0 },
  standard: { low: 0, high: 0 },
  premium: { low: 0, high: 0 },
  monthly: null,
};

export function PricingForm({ bands, readOnly }: { bands: PricingBands | null; readOnly: boolean }) {
  const { pending, error, save } = useSave();
  const [d, setD] = useState<PricingBands>(bands ?? EMPTY_BANDS);
  const [monthly, setMonthly] = useState(Boolean(bands?.monthly));

  const row = (key: "starter" | "standard" | "premium", label: string, hint: string) => (
    <div className="grid gap-2 grid-cols-2 sm:grid-cols-[160px_1fr_1fr] items-end">
      <div className="col-span-2 sm:col-span-1">
        <p className="text-[12.5px] text-ink font-medium">{label}</p>
        <p className="text-[11px] text-ink-4 leading-snug">{hint}</p>
      </div>
      <Field label="From">
        <Input
          type="number"
          min={0}
          value={d[key].low}
          onChange={(e) => setD((x) => ({ ...x, [key]: { ...x[key], low: Number(e.target.value) } }))}
        />
      </Field>
      <Field label="To">
        <Input
          type="number"
          min={0}
          value={d[key].high}
          onChange={(e) => setD((x) => ({ ...x, [key]: { ...x[key], high: Number(e.target.value) } }))}
        />
      </Field>
    </div>
  );

  return (
    <Panel>
      <PanelHeader
        title="Your prices"
        hint="Proposals quote only from these bands. With none set, a proposal shows a gap, never a number a model made up."
        actions={
          <Button
            variant="primary"
            size="sm"
            loading={pending}
            disabled={readOnly}
            onClick={() =>
              save(
                () => updatePricingBandsAction({ ...d, monthly: monthly ? (d.monthly ?? { low: 0, high: 0 }) : null }),
                "Prices saved",
              )
            }
          >
            Save
          </Button>
        }
      />
      <div className="p-4 flex flex-col gap-3">
        <Field label="Currency" hint="Three letters, like USD or GBP." className="max-w-40">
          <Input
            value={d.currency}
            maxLength={3}
            onChange={(e) => setD((x) => ({ ...x, currency: e.target.value.toUpperCase() }))}
          />
        </Field>
        {row("starter", "Starter", "One page, a booking button, the mobile layout.")}
        {row("standard", "Standard", "A rebuilt site with booking and treatment pages.")}
        {row("premium", "Premium", "Treatment landing pages and enquiry tracking.")}
        <Checkbox label="Offer a monthly retainer" checked={monthly} onChange={(e) => setMonthly(e.target.checked)} />
        {monthly ? (
          <div className="grid gap-2 grid-cols-2 max-w-sm">
            <Field label="Monthly from">
              <Input
                type="number"
                min={0}
                value={d.monthly?.low ?? 0}
                onChange={(e) =>
                  setD((x) => ({ ...x, monthly: { low: Number(e.target.value), high: x.monthly?.high ?? 0 } }))
                }
              />
            </Field>
            <Field label="Monthly to">
              <Input
                type="number"
                min={0}
                value={d.monthly?.high ?? 0}
                onChange={(e) =>
                  setD((x) => ({ ...x, monthly: { low: x.monthly?.low ?? 0, high: Number(e.target.value) } }))
                }
              />
            </Field>
          </div>
        ) : null}
        {error ? <ErrorState compact title="Not saved" message={error.message} remedy={error.remedy} /> : null}
      </div>
    </Panel>
  );
}
