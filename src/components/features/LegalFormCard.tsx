"use client";

import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";
import { setContactNameAction, setLegalFormAction, verifyLegalFormAction } from "@/app/actions";
import { LEGAL_FORMS, LEGAL_FORM_LABEL, type LegalForm } from "@/config/jurisdictions";
import { useToast } from "@/components/ui/Toast";
import {
  Badge,
  Button,
  ErrorState,
  Field,
  Input,
  Panel,
  PanelHeader,
  Select,
} from "@/components/ui/primitives";

type Candidate = {
  number: string;
  name: string;
  form: LegalForm;
  status: string;
  address: string | null;
  url: string;
};

export type LegalFormView = {
  prospectId: string;
  country: string;
  verdict: { allowed: boolean; label: string; reason: string; remedy: string | null; needsCheck: boolean };
  legalForm: LegalForm;
  legalFormSource: string | null;
  legalFormEvidence: string | null;
  companyNumber: string | null;
  legalEntityName: string | null;
  checkedAt: string | null;
  contactName: string | null;
  links: { label: string; url: string }[];
  /** A register can be asked for this country (the UK, with a key). */
  canCheckRegister: boolean;
};

const SOURCE_LABEL: Record<string, string> = {
  "companies-house": "Companies House",
  site: "their website's footer",
  manual: "you",
};

/**
 * Whether this practice may be emailed at all, and the one fact that decides
 * it in the UK: whether the practice is a company. A person's decision here
 * always wins over anything the crawler or the register found.
 */
export function LegalFormCard({ view, readOnly }: { view: LegalFormView; readOnly: boolean }) {
  const router = useRouter();
  const toast = useToast();
  const [pending, start] = useTransition();
  const [error, setError] = useState<{ message: string; remedy: string } | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [candidates, setCandidates] = useState<Candidate[]>([]);
  const [form, setForm] = useState<LegalForm>(view.legalForm);
  const [evidence, setEvidence] = useState("");
  const [contact, setContact] = useState(view.contactName ?? "");

  function run(fn: () => Promise<{ ok: boolean; error?: { message: string; remedy: string } }>, done?: string) {
    setError(null);
    start(async () => {
      const res = await fn();
      if (!res.ok && res.error) {
        setError({ message: res.error.message, remedy: res.error.remedy });
        return;
      }
      if (done) toast.success(done);
      router.refresh();
    });
  }

  return (
    <Panel>
      <PanelHeader
        title="Can we email them?"
        hint={view.country}
        actions={
          <Badge tone={view.verdict.allowed ? "ok" : view.verdict.needsCheck ? "warn" : "danger"}>
            {view.verdict.label}
          </Badge>
        }
      />
      <div className="px-4 py-3 flex flex-col gap-3">
        <p className="text-[12px] text-ink-2 leading-relaxed">{view.verdict.reason}</p>
        {view.verdict.remedy && !view.verdict.allowed ? (
          <p className="text-[11.5px] text-ink-3 leading-relaxed">{view.verdict.remedy}</p>
        ) : null}

        <div className="text-[12px] text-ink-3 leading-relaxed">
          <span className="text-ink-2 font-medium">{LEGAL_FORM_LABEL[view.legalForm] ?? view.legalForm}</span>
          {view.legalFormSource ? ` · from ${SOURCE_LABEL[view.legalFormSource] ?? view.legalFormSource}` : ""}
          {view.legalEntityName ? ` · ${view.legalEntityName}` : ""}
          {view.companyNumber ? ` (${view.companyNumber})` : ""}
          {view.legalFormEvidence ? (
            <span className="block text-ink-4 truncate" title={view.legalFormEvidence}>
              {view.legalFormEvidence.startsWith("http") ? (
                <a href={view.legalFormEvidence} target="_blank" rel="noreferrer" className="text-accent hover:underline">
                  Evidence
                </a>
              ) : (
                `“${view.legalFormEvidence}”`
              )}
            </span>
          ) : null}
        </div>

        {view.canCheckRegister ? (
          <div>
            <Button
              size="sm"
              loading={pending}
              disabled={readOnly}
              onClick={() =>
                start(async () => {
                  setError(null);
                  setNote(null);
                  const res = await verifyLegalFormAction(view.prospectId);
                  if (!res.ok) {
                    setError({ message: res.error.message, remedy: res.error.remedy });
                    return;
                  }
                  const d = res.data;
                  setNote(d.message);
                  setCandidates(d.status === "candidates" ? (d.candidates as Candidate[]) : []);
                  router.refresh();
                })
              }
            >
              Check Companies House
            </Button>
          </div>
        ) : null}

        {note ? <p className="text-[12px] text-ink-2 leading-relaxed">{note}</p> : null}

        {candidates.length ? (
          <ul className="flex flex-col divide-y divide-line border border-line rounded-sm">
            {candidates.map((c) => (
              <li key={c.number} className="px-2.5 py-2 flex flex-col gap-1">
                <div className="flex flex-wrap items-center gap-1.5">
                  <a href={c.url} target="_blank" rel="noreferrer" className="text-[12px] text-ink font-medium hover:text-accent">
                    {c.name}
                  </a>
                  <Badge tone={c.status === "active" ? "ok" : "neutral"}>{c.status}</Badge>
                  <span className="text-[11px] text-ink-4">{LEGAL_FORM_LABEL[c.form] ?? c.form}</span>
                </div>
                {c.address ? <p className="text-[11px] text-ink-4">{c.address}</p> : null}
                <div>
                  <Button
                    size="xs"
                    disabled={readOnly || pending}
                    onClick={() =>
                      run(
                        () =>
                          setLegalFormAction({
                            prospectId: view.prospectId,
                            form: c.form,
                            evidence: c.url,
                            companyNumber: c.number,
                            entityName: c.name,
                            fromRegister: true,
                          }),
                        "Legal form saved",
                      )
                    }
                  >
                    This is the practice
                  </Button>
                </div>
              </li>
            ))}
          </ul>
        ) : null}

        {view.links.length ? (
          <p className="text-[11.5px] text-ink-3">
            Check yourself:{" "}
            {view.links.map((l, i) => (
              <span key={l.url}>
                {i ? " · " : ""}
                <a href={l.url} target="_blank" rel="noreferrer" className="text-accent hover:underline">
                  {l.label}
                </a>
              </span>
            ))}
          </p>
        ) : null}

        <details className="text-[12px]">
          <summary className="cursor-pointer text-ink-2">Set it yourself</summary>
          <div className="mt-2 flex flex-col gap-2">
            <Field label="Legal form">
              <Select value={form} onChange={(e) => setForm(e.target.value as LegalForm)}>
                {LEGAL_FORMS.map((f) => (
                  <option key={f} value={f}>
                    {LEGAL_FORM_LABEL[f]}
                  </option>
                ))}
              </Select>
            </Field>
            <Field label="Evidence" hint='Where you saw it: "CQC: Provided and run by ... Ltd", or a link.'>
              <Input value={evidence} onChange={(e) => setEvidence(e.target.value)} />
            </Field>
            <div>
              <Button
                size="sm"
                disabled={readOnly || pending}
                onClick={() =>
                  run(
                    () => setLegalFormAction({ prospectId: view.prospectId, form, evidence: evidence || null }),
                    "Legal form saved",
                  )
                }
              >
                Save
              </Button>
            </div>
          </div>
        </details>

        <div className="border-t border-line pt-3 flex flex-col gap-2">
          <Field label="Greet them as" hint='"Dr Smith" makes the first line "Hi Dr Smith,". Blank: "Hi there,".'>
            <div className="flex gap-2">
              <Input value={contact} onChange={(e) => setContact(e.target.value)} placeholder="Dr Smith" />
              <Button
                size="sm"
                disabled={readOnly || pending || contact === (view.contactName ?? "")}
                onClick={() => run(() => setContactNameAction(view.prospectId, contact), "Saved")}
              >
                Save
              </Button>
            </div>
          </Field>
        </div>

        {error ? <ErrorState compact title="That did not work" message={error.message} remedy={error.remedy} /> : null}
      </div>
    </Panel>
  );
}
