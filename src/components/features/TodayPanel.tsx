"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useRef, useState, useSyncExternalStore, useTransition } from "react";
import {
  checkRepliesAction,
  draftOutreachAction,
  prepareLeadsAction,
  sendOneApprovedAction,
  skipLeadAction,
} from "@/app/actions";
import type { LeadPool, PoolLead } from "@/services/lead-pool";
import { useToast } from "@/components/ui/Toast";
import {
  Badge,
  Button,
  ErrorState,
  InfoNote,
  Panel,
  PanelHeader,
  ScoreBadge,
} from "@/components/ui/primitives";
import { cn, relativeTime } from "@/lib/utils";

/**
 * The day's outreach on one screen: how many emails may go and when, the
 * leads to choose them from (twice as many as there are sends, ranked by how
 * likely each is to become a client), and a sender that paces the approved
 * ones through the window.
 *
 * Nothing here sends on its own. "Write email" writes a draft; approval is on
 * the draft; "Send approved" sends what a person approved, one at a time, at
 * the pace the server allows, and only while this tab is open.
 */

export type ApprovedEmail = {
  id: string;
  prospectId: string;
  businessName: string;
  recipient: string | null;
  subject: string | null;
  followUp: boolean;
};

type Props = {
  pool: LeadPool;
  approved: ApprovedEmail[];
  replies: { configured: boolean; lastCheckedAt: string | null };
  canTransmit: boolean;
  senderReady: boolean;
  readOnly: boolean;
};

const READY_FORMS = new Set(["limited", "llp", "public_body"]);

const noSubscribe = () => () => {};

/** False on the server and during hydration, true in the browser after it. */
function useMounted() {
  return useSyncExternalStore(
    noSubscribe,
    () => true,
    () => false,
  );
}

function timeIn(iso: string, tz?: string) {
  return new Intl.DateTimeFormat("en-GB", {
    timeZone: tz,
    weekday: "short",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).format(new Date(iso));
}

function clockIn(dateKey: string, clock: string, tz: string, mounted: boolean) {
  // The window in the viewer's own time, worked out in the browser.
  if (!mounted) return null;
  const [h, m] = clock.split(":").map(Number);
  const guess = new Date(`${dateKey}T${clock}:00Z`);
  const shown = new Intl.DateTimeFormat("en-GB", {
    timeZone: tz,
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).format(guess);
  const [sh, sm] = shown.split(":").map(Number);
  const offset = (sh * 60 + sm - (h * 60 + m)) * 60_000;
  const real = new Date(guess.getTime() - offset);
  return new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit" }).format(real);
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export function TodayPanel({ pool, approved, replies, canTransmit, senderReady, readOnly }: Props) {
  const mounted = useMounted();
  const s = pool.sending;
  const day = pool.day;
  const localStart = day ? clockIn(day.date, s.windowStart, s.timezone, mounted) : null;
  const localEnd = day ? clockIn(day.date, s.windowEnd, s.timezone, mounted) : null;

  return (
    <div className="flex flex-col gap-5">
      {!senderReady ? (
        <InfoNote tone="warn">
          <strong className="font-semibold">Your sign-off is not set.</strong> Emails are signed with
          your name, company and website, word for word.{" "}
          <Link href="/settings?tab=sending#sender" className="text-accent underline-offset-2 hover:underline">
            Add them in Settings
          </Link>{" "}
          before writing to anyone.
        </InfoNote>
      ) : null}

      <div className="grid gap-5 lg:grid-cols-[1fr_340px]">
        {/* ------------------------------------------------------ sending */}
        <Panel>
          <PanelHeader
            title={day ? `Sending · ${day.label}` : "Sending"}
            hint={`${s.days.join(", ")} · ${s.windowStart}–${s.windowEnd} ${s.zone}${
              localStart && localEnd ? ` (${localStart}–${localEnd} your time)` : ""
            } · ${s.minGapMinutes}–${s.maxGapMinutes} min apart`}
          />
          <div className="p-4 flex flex-col gap-3">
            {day ? (
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5">
                <Figure label="Cap" value={day.cap} note={s.capNote} />
                <Figure label="Sent" value={day.sent} />
                <Figure label="Follow-ups due" value={day.followUpsDue} />
                <Figure label="New emails" value={day.newSlots} note={`${pool.target} leads wanted`} />
              </div>
            ) : (
              <p className="text-[12.5px] text-ink-2">No sending day is set. Choose days in Settings → Sending.</p>
            )}

            <p className="text-[12.5px] text-ink-2">
              {s.canSendNow ? (
                <>
                  <Badge tone="ok" dot>
                    Open
                  </Badge>{" "}
                  {s.remaining} more can go today.
                </>
              ) : (
                <>
                  <Badge tone="neutral">Closed</Badge> {s.blockedReason}
                  {s.nextAllowedAt && mounted ? ` Next: ${timeIn(s.nextAllowedAt)} your time.` : ""}
                </>
              )}
            </p>

            {s.capacityWarning ? <InfoNote tone="warn">{s.capacityWarning}</InfoNote> : null}

            <PacedSender approved={approved} canTransmit={canTransmit} readOnly={readOnly} />
          </div>
        </Panel>

        {/* ------------------------------------------------------ replies */}
        <RepliesCard replies={replies} readOnly={readOnly} />
      </div>

      <LeadList pool={pool} readOnly={readOnly} senderReady={senderReady} />
    </div>
  );
}

function Figure({ label, value, note }: { label: string; value: number; note?: string | null }) {
  return (
    <div className="border border-line rounded-sm px-2.5 py-2">
      <p className="label">{label}</p>
      <p className="tabular text-[18px] font-semibold text-ink leading-tight">{value}</p>
      {note ? <p className="text-[11px] text-ink-4 leading-snug mt-0.5">{note}</p> : null}
    </div>
  );
}

/* --------------------------------------------------------------- sender */

type LogLine = { id: string; name: string; tone: "ok" | "warn" | "danger" | "neutral"; text: string };

function PacedSender({
  approved,
  canTransmit,
  readOnly,
}: {
  approved: ApprovedEmail[];
  canTransmit: boolean;
  readOnly: boolean;
}) {
  const router = useRouter();
  const toast = useToast();
  const [confirming, setConfirming] = useState(false);
  const [running, setRunning] = useState(false);
  const [waitUntil, setWaitUntil] = useState<number | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const [log, setLog] = useState<LogLine[]>([]);
  const cancel = useRef(false);
  // The list as it was confirmed: a refresh mid-run must not change whom the
  // loop is writing to.
  const batch = useRef<ApprovedEmail[]>([]);

  useEffect(() => {
    if (!waitUntil) return;
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [waitUntil]);

  useEffect(() => {
    if (!running) return;
    const warn = (e: BeforeUnloadEvent) => {
      e.preventDefault();
    };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [running]);

  async function waitFor(target: number) {
    setWaitUntil(target);
    while (Date.now() < target && !cancel.current) await sleep(1000);
    setWaitUntil(null);
  }

  async function run() {
    cancel.current = false;
    batch.current = approved.slice();
    setConfirming(false);
    setRunning(true);
    setLog([]);
    let sent = 0;
    const list = batch.current;
    for (let i = 0; i < list.length && !cancel.current; i++) {
      const m = list[i];
      const res = await sendOneApprovedAction(m.id);
      if (!res.ok) {
        setLog((l) => [...l, { id: m.id, name: m.businessName, tone: "danger", text: res.error.message }]);
        continue;
      }
      const d = res.data;
      if (d.status === "paused") {
        const until = d.nextAllowedAt ? Date.parse(d.nextAllowedAt) : null;
        // A short wait is the gap between emails: wait it out and try again.
        // A long one is the window or the cap: stop and say so.
        if (until && until > Date.now() && until - Date.now() <= 20 * 60_000) {
          setLog((l) => [...l, { id: `${m.id}-wait-${i}`, name: m.businessName, tone: "neutral", text: d.detail }]);
          await waitFor(until + 5_000);
          i -= 1;
          continue;
        }
        setLog((l) => [...l, { id: m.id, name: m.businessName, tone: "warn", text: `${d.detail} ${d.remedy}` }]);
        break;
      }
      if (d.status === "manual") {
        setLog((l) => [...l, { id: m.id, name: m.businessName, tone: "warn", text: d.detail }]);
        break;
      }
      sent += 1;
      setLog((l) => [...l, { id: m.id, name: m.businessName, tone: "ok", text: "Sent." }]);
      router.refresh();
      if (i < list.length - 1 && !cancel.current) await waitFor(Date.now() + d.waitMs);
    }
    setRunning(false);
    setWaitUntil(null);
    router.refresh();
    if (sent > 0) toast.success(`${sent} sent`, cancel.current ? "Stopped. The rest stay approved." : undefined);
  }

  const remainingMs = waitUntil ? Math.max(0, waitUntil - now) : 0;
  const mins = Math.floor(remainingMs / 60_000);
  const secs = Math.floor((remainingMs % 60_000) / 1000);

  if (approved.length === 0 && !running && log.length === 0) {
    return (
      <p className="text-[12px] text-ink-3">
        No approved emails waiting. Write and approve the day&apos;s emails, then send them from here.
      </p>
    );
  }

  return (
    <div className="border-t border-line pt-3 flex flex-col gap-2.5">
      {!running && !confirming ? (
        <div className="flex flex-wrap items-center gap-2">
          <Button
            variant="primary"
            size="sm"
            disabled={readOnly || approved.length === 0 || !canTransmit}
            onClick={() => setConfirming(true)}
          >
            Send approved ({approved.length})…
          </Button>
          {!canTransmit ? (
            <span className="text-[12px] text-ink-3">
              No mailbox is connected, so approved emails are copied and sent by hand.
            </span>
          ) : null}
        </div>
      ) : null}

      {confirming ? (
        <div className="flex flex-col gap-2">
          <p className="text-[12.5px] text-ink">
            Send these <strong className="tabular">{approved.length}</strong>, one at a time, paced
            through the window?
          </p>
          <ul className="max-h-44 overflow-y-auto border border-line rounded-sm divide-y divide-line">
            {approved.map((a) => (
              <li key={a.id} className="px-2.5 py-1.5 text-[11.5px] flex gap-2">
                <span className="text-ink-2 truncate flex-1">{a.businessName}</span>
                {a.followUp ? <span className="text-ink-4">follow-up</span> : null}
                <span className="text-ink-3 truncate max-w-48">{a.recipient ?? "no address"}</span>
              </li>
            ))}
          </ul>
          <InfoNote>
            Keep this tab open while it runs. It stops at the daily cap or the end of the window and
            leaves the rest approved.
          </InfoNote>
          <div className="flex gap-2">
            <Button variant="primary" size="sm" onClick={run}>
              Start sending
            </Button>
            <Button size="sm" onClick={() => setConfirming(false)}>
              Cancel
            </Button>
          </div>
        </div>
      ) : null}

      {running ? (
        <div className="flex flex-wrap items-center gap-2">
          <Badge tone="accent" dot>
            {waitUntil ? `Next in ${mins}:${String(secs).padStart(2, "0")}` : "Sending…"}
          </Badge>
          <Button
            size="sm"
            onClick={() => {
              cancel.current = true;
            }}
          >
            Stop
          </Button>
        </div>
      ) : null}

      {log.length ? (
        <ul className="flex flex-col gap-1">
          {log.map((l) => (
            <li key={l.id} className="text-[11.5px] flex gap-2">
              <Badge tone={l.tone}>{l.name}</Badge>
              <span className="text-ink-3">{l.text}</span>
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}

/* -------------------------------------------------------------- replies */

function RepliesCard({
  replies,
  readOnly,
}: {
  replies: { configured: boolean; lastCheckedAt: string | null };
  readOnly: boolean;
}) {
  const router = useRouter();
  const toast = useToast();
  const [pending, start] = useTransition();
  const [error, setError] = useState<{ message: string; remedy: string } | null>(null);

  return (
    <Panel>
      <PanelHeader title="Replies" hint={replies.lastCheckedAt ? `Checked ${relativeTime(replies.lastCheckedAt)}` : "Not checked yet"} />
      <div className="p-4 flex flex-col gap-2.5">
        {replies.configured ? (
          <p className="text-[12px] text-ink-3 leading-relaxed">
            Reads your inbox, read-only, and matches replies, bounces and &quot;no thanks&quot; to the
            emails they answer. A reply stops that practice&apos;s follow-up.
          </p>
        ) : (
          <p className="text-[12px] text-ink-3 leading-relaxed">
            Not connected. Set IMAP_HOST (Zoho India: imappro.zoho.in), IMAP_USER and IMAP_PASS on
            the server, or mark replies by hand from the queue.
          </p>
        )}
        <div>
          <Button
            size="sm"
            loading={pending}
            disabled={readOnly || !replies.configured}
            onClick={() =>
              start(async () => {
                setError(null);
                const res = await checkRepliesAction();
                if (!res.ok) {
                  setError({ message: res.error.message, remedy: res.error.remedy });
                  return;
                }
                const d = res.data;
                const parts = [
                  `${d.replies} repl${d.replies === 1 ? "y" : "ies"}`,
                  d.optOuts ? `${d.optOuts} opted out` : "",
                  d.bounces ? `${d.bounces} bounced` : "",
                  d.autoReplies ? `${d.autoReplies} auto-replies` : "",
                ].filter(Boolean);
                toast.info("Inbox checked", `${parts.join(" · ")} from ${d.scanned} new emails.`);
                router.refresh();
              })
            }
          >
            Check replies
          </Button>
        </div>
        {error ? <ErrorState compact title="Could not check" message={error.message} remedy={error.remedy} /> : null}
      </div>
    </Panel>
  );
}

/* ---------------------------------------------------------------- leads */

function LeadList({ pool, readOnly, senderReady }: { pool: LeadPool; readOnly: boolean; senderReady: boolean }) {
  const router = useRouter();
  const toast = useToast();
  const [preparing, startPrepare] = useTransition();
  const target = pool.target;
  const day = pool.day;
  const writable = pool.ready.filter((l) => !l.draft).length;

  return (
    <Panel>
      <PanelHeader
        title={day ? `Leads for ${day.label}` : "Leads"}
        hint={
          day && day.newSlots > 0
            ? `${day.newSlots} new email${day.newSlots === 1 ? "" : "s"} to send, so ${target} leads to choose from (×${pool.multiplier}). Ranked by how likely each is to become a client.`
            : "Nothing new to send on the next sending day; the list stays ready for the one after."
        }
      />
      <div className="p-4 flex flex-col gap-3">
        <div className="flex flex-wrap items-center gap-2 text-[12px] text-ink-3">
          <Badge tone={pool.ready.length >= target ? "ok" : "warn"}>
            {pool.ready.length} ready{target ? ` of ${target}` : ""}
          </Badge>
          {pool.preparing.length ? <Badge tone="neutral">{pool.preparing.length} to prepare</Badge> : null}
          {pool.callOnly ? (
            <Badge tone="neutral" title="The law of their country does not allow a cold email to them; a call task is added when you open one.">
              {pool.callOnly} call only
            </Badge>
          ) : null}
          {pool.noEmail ? <Badge tone="neutral">{pool.noEmail} without an email</Badge> : null}
          {writable ? <span>{writable} not written to yet.</span> : null}
        </div>

        {pool.ready.length === 0 && pool.preparing.length === 0 ? (
          <p className="text-[12.5px] text-ink-2">
            No leads yet. Run a search on Discover for the practices you want to write to.
          </p>
        ) : null}

        {pool.ready.length ? (
          <ol className="flex flex-col divide-y divide-line border border-line rounded-sm">
            {pool.ready.map((lead, i) => (
              <LeadRow
                key={lead.prospectId}
                lead={lead}
                rank={i + 1}
                inTarget={i < target}
                readOnly={readOnly || !senderReady}
              />
            ))}
          </ol>
        ) : null}

        {pool.preparing.length ? (
          <div className="flex flex-col gap-2">
            <div className="flex flex-wrap items-center gap-2">
              <p className="text-[12.5px] text-ink font-medium">Still to prepare</p>
              <Button
                size="sm"
                loading={preparing}
                disabled={readOnly}
                onClick={() =>
                  startPrepare(async () => {
                    const res = await prepareLeadsAction(6);
                    if (!res.ok) {
                      toast.error("Could not prepare leads", res.error.message);
                      return;
                    }
                    const d = res.data;
                    if (d.failures.length) {
                      toast.warning(
                        `Prepared ${d.prepared - d.failures.length} of ${d.prepared}`,
                        d.failures.map((f) => `${f.name}: ${f.reason}`).join(" "),
                      );
                    } else {
                      toast.success(`Prepared ${d.prepared}`, "Read, checked and audited. Press again for the next batch.");
                    }
                    router.refresh();
                  })
                }
              >
                Prepare next {Math.min(6, pool.preparing.length)}
              </Button>
              <span className="text-[11.5px] text-ink-4">
                Reads each site, checks the legal form, audits. Free; about a minute per batch.
              </span>
            </div>
            <ul className="flex flex-col gap-1">
              {pool.preparing.slice(0, 8).map((l) => (
                <li key={l.prospectId} className="text-[12px] flex flex-wrap items-center gap-2">
                  <Link href={`/prospects/${l.prospectId}`} className="text-ink-2 hover:text-accent">
                    {l.name}
                  </Link>
                  <span className="text-ink-4">{l.city}</span>
                  <span className="text-ink-3">{l.nextStep}</span>
                </li>
              ))}
              {pool.preparing.length > 8 ? (
                <li className="text-[11.5px] text-ink-4">and {pool.preparing.length - 8} more.</li>
              ) : null}
            </ul>
          </div>
        ) : null}

        {pool.suggestion ? (
          <InfoNote tone="warn">
            <strong className="font-semibold">
              {pool.shortfall} lead{pool.shortfall === 1 ? "" : "s"} short.
            </strong>{" "}
            Search for about {pool.suggestion.count} more {pool.suggestion.category.toLowerCase()} leads in{" "}
            {pool.suggestion.city} with {pool.suggestion.provider} ({pool.suggestion.estimate}).{" "}
            <Link href={pool.suggestion.href} className="text-accent underline-offset-2 hover:underline">
              Set up the search
            </Link>
          </InfoNote>
        ) : null}
      </div>
    </Panel>
  );
}

function LeadRow({
  lead,
  rank,
  inTarget,
  readOnly,
}: {
  lead: PoolLead;
  rank: number;
  inTarget: boolean;
  readOnly: boolean;
}) {
  const router = useRouter();
  const toast = useToast();
  const [open, setOpen] = useState(false);
  const [pending, start] = useTransition();
  const [error, setError] = useState<{ message: string; remedy: string } | null>(null);

  return (
    <li className={cn("px-3 py-2.5 flex flex-col gap-1.5", !inTarget && "opacity-75")}>
      <div className="flex items-start gap-2.5">
        <span className="tabular text-[11.5px] text-ink-4 w-5 shrink-0 pt-0.5">{rank}</span>
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-1.5">
            <Link
              href={`/prospects/${lead.prospectId}`}
              className="text-[13px] font-medium text-ink hover:text-accent truncate"
            >
              {lead.name}
            </Link>
            <span className="text-[11.5px] text-ink-4">{lead.city}</span>
            <Badge
              tone={READY_FORMS.has(lead.legalForm) ? "ok" : "neutral"}
              title={lead.legalNote}
            >
              {lead.legalFormLabel}
            </Badge>
            {lead.draft ? (
              <Badge tone={lead.draft.status === "approved" ? "accent" : "info"}>
                {lead.draft.status === "approved" ? "approved" : "draft written"}
              </Badge>
            ) : null}
          </div>
          {lead.highlights.length ? (
            <p className="text-[11.5px] text-ink-3 mt-0.5">{lead.highlights.join(" · ")}</p>
          ) : null}
        </div>
        <button
          type="button"
          className="shrink-0"
          onClick={() => setOpen((v) => !v)}
          aria-expanded={open}
          aria-label={`Why ${lead.name} scores ${lead.score}`}
        >
          <ScoreBadge score={lead.score} />
        </button>
      </div>

      {open ? (
        <ul className="ml-7 grid gap-1 sm:grid-cols-2">
          {lead.breakdown.map((f) => (
            <li key={f.key} className="text-[11.5px] leading-snug">
              <span className="tabular text-ink-2 font-medium">
                {f.points > 0 ? "+" : ""}
                {f.points}
                {f.max ? `/${f.max}` : ""}
              </span>{" "}
              <span className="text-ink-2">{f.label}.</span> <span className="text-ink-3">{f.why}</span>
            </li>
          ))}
        </ul>
      ) : null}

      <div className="ml-7 flex flex-wrap items-center gap-2">
        {lead.draft ? (
          <Link
            href={`/prospects/${lead.prospectId}?tab=outreach`}
            className="text-[12px] text-accent underline-offset-2 hover:underline"
          >
            Review the email →
          </Link>
        ) : (
          <Button
            size="sm"
            variant={inTarget ? "primary" : "default"}
            loading={pending}
            disabled={readOnly}
            onClick={() =>
              start(async () => {
                setError(null);
                const res = await draftOutreachAction({
                  prospectId: lead.prospectId,
                  channel: "email",
                  variant: "normal",
                });
                if (!res.ok) {
                  setError({ message: res.error.message, remedy: res.error.remedy });
                  return;
                }
                toast.success(
                  `Email written for ${lead.name}`,
                  res.data.isMock ? "Composed from stored data: no AI provider is configured." : "Read it, then approve it.",
                );
                router.refresh();
              })
            }
          >
            Write email
          </Button>
        )}
        <Button
          size="sm"
          variant="ghost"
          disabled={readOnly || pending}
          onClick={() =>
            start(async () => {
              const res = await skipLeadAction(lead.prospectId);
              if (!res.ok) {
                toast.error("Could not skip", res.error.message);
                return;
              }
              router.refresh();
            })
          }
        >
          Skip
        </Button>
      </div>
      {error ? (
        <div className="ml-7">
          <ErrorState compact title="No email written" message={error.message} remedy={error.remedy} />
        </div>
      ) : null}
    </li>
  );
}
