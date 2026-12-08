import {
  coldEmailVerdict,
  jurisdictionFor,
  LEGAL_FORM_LABEL,
  LEGAL_FORMS,
  type EmailVerdict,
  type LegalForm,
} from "@/config/jurisdictions";
import { prisma } from "@/db/client";
import { AppError, toAppError } from "@/lib/errors";
import { namesMatch } from "@/lib/legal-form";
import { getCompanyRegistry, type CompanyRecord } from "@/providers/company-registry";
import { logActivity } from "./activity";
import { recordUsage } from "./provider-usage";
import { getSettings } from "./settings";

/**
 * The cold-email gate, applied at the three moments that matter: drafting,
 * approving and sending. Checked at each, because the facts can change in
 * between (a legal form corrected, a country switched off).
 */

type GateBusiness = {
  id?: string;
  name: string;
  country: string;
  legalForm: string;
  city?: string | null;
};

export async function emailVerdictFor(workspaceId: string, business: GateBusiness): Promise<EmailVerdict> {
  const settings = await getSettings(workspaceId);
  return coldEmailVerdict({
    country: business.country,
    legalForm: business.legalForm,
    overrides: settings.countryRules,
    hasPostalAddress: Boolean(settings.senderPostalAddress.trim()),
  });
}

/**
 * Refuses an email the law of the recipient's country does not allow, and
 * when a call or a letter is the lawful route, leaves a task saying so.
 */
export async function assertEmailAllowed(
  workspaceId: string,
  prospectId: string,
  business: GateBusiness,
): Promise<void> {
  const verdict = await emailVerdictFor(workspaceId, business);
  if (verdict.allowed) return;
  if (verdict.suggestCall) await ensureCallTask(workspaceId, prospectId, business, verdict);
  throw new AppError({
    kind: "blocked",
    message: verdict.reason,
    remedy: verdict.remedy ?? "Contact them another way.",
  });
}

/** One open call task per prospect, with what to check before dialling. */
export async function ensureCallTask(
  workspaceId: string,
  prospectId: string,
  business: GateBusiness,
  verdict: EmailVerdict,
) {
  const existing = await prisma.task.findFirst({
    where: { workspaceId, prospectId, kind: "call", status: "open" },
    select: { id: true },
  });
  if (existing) return existing;
  const detail = [
    verdict.reason,
    verdict.jurisdiction?.callNote ?? null,
    "Ask for the best email address and whether they would like to see a free mockup; with their yes, email is consent-based and allowed.",
  ]
    .filter(Boolean)
    .join("\n");
  const task = await prisma.task.create({
    data: {
      workspaceId,
      prospectId,
      title: `Call ${business.name}`,
      detail,
      kind: "call",
      status: "open",
      dueAt: new Date(),
    },
  });
  await logActivity({
    workspaceId,
    prospectId,
    type: "task.created",
    message: `Email is not allowed (${verdict.label}), so a call task was added.`,
  });
  return task;
}

/* --------------------------------------------------------- legal form */

export type LegalFormCheck =
  | { status: "verified"; record: CompanyRecord; message: string }
  | { status: "inactive"; record: CompanyRecord; message: string }
  | { status: "candidates"; candidates: CompanyRecord[]; message: string }
  | { status: "not-found"; message: string }
  | { status: "unavailable"; message: string };

const POSTCODE = /\b([A-Z]{1,2}\d[A-Z\d]?\s*\d[A-Z]{2})\b/i;
const compact = (v: string) => v.replace(/\s+/g, "").toUpperCase();

async function applyRecord(workspaceId: string, businessId: string, record: CompanyRecord) {
  await prisma.business.update({
    where: { id: businessId },
    data: {
      legalForm: record.form,
      legalFormSource: "companies-house",
      legalFormEvidence: record.url,
      legalEntityName: record.name,
      companyNumber: record.number,
      legalFormCheckedAt: new Date(),
    },
  });
  const prospect = await prisma.prospect.findUnique({ where: { businessId }, select: { id: true } });
  if (prospect) {
    await logActivity({
      workspaceId,
      prospectId: prospect.id,
      type: "research.completed",
      message: `Companies House: ${record.name} (${record.number}) is a ${LEGAL_FORM_LABEL[record.form].toLowerCase()}, ${record.status}.`,
    });
  }
}

/**
 * Checks the legal form against the national register, where there is one.
 *
 * With a company number (from the site footer, or typed in), the register is
 * asked directly. Without one, a name search runs, and a single active
 * company whose name matches and whose registered office shares the
 * practice's postcode is accepted; anything less is returned for a person to
 * choose from. A form a person set by hand is never overwritten.
 */
export async function verifyLegalForm(workspaceId: string, businessId: string): Promise<LegalFormCheck> {
  const business = await prisma.business.findFirst({ where: { id: businessId, workspaceId } });
  if (!business) {
    throw new AppError({ kind: "not-found", message: "Business not found.", remedy: "Refresh the page." });
  }
  const j = jurisdictionFor(business.country);
  const registry = getCompanyRegistry(j?.code);
  if (!registry) {
    return {
      status: "unavailable",
      message:
        j?.code === "GB"
          ? "Companies House is not connected (COMPANIES_HOUSE_API_KEY). Check the register's website and set the form by hand."
          : `There is no register lookup for ${business.country}. Set the form by hand if the rules there need it.`,
    };
  }

  const count = async (requests: number, errors = 0) => {
    if (!registry.isMock) await recordUsage(workspaceId, registry.id, { requests, errors });
  };
  const manual = business.legalFormSource === "manual";

  try {
    if (business.companyNumber) {
      const record = await registry.getCompany(business.companyNumber);
      await count(1);
      if (record) {
        if (record.status !== "active") {
          return {
            status: "inactive",
            record,
            message: `${record.name} (${record.number}) is ${record.status} on the register. The practice may now trade through another company; check before emailing.`,
          };
        }
        if (!manual && !registry.isMock) await applyRecord(workspaceId, businessId, record);
        return {
          status: "verified",
          record,
          message: `${record.name} is an active ${LEGAL_FORM_LABEL[record.form].toLowerCase()}.${manual ? " Your manual setting was kept." : ""}`,
        };
      }
    }

    const query = business.legalEntityName ?? business.name;
    const candidates = await registry.searchCompanies(query, { limit: 8 });
    await count(1);
    const postcode = POSTCODE.exec(business.address ?? "")?.[1];
    const strong = candidates.filter(
      (c) =>
        c.status === "active" &&
        namesMatch(c.name, business.name) &&
        Boolean(postcode && c.address && compact(c.address).includes(compact(postcode))),
    );
    if (strong.length === 1 && !manual && !registry.isMock) {
      await applyRecord(workspaceId, businessId, strong[0]);
      return {
        status: "verified",
        record: strong[0],
        message: `${strong[0].name}, registered at the practice's postcode, is an active ${LEGAL_FORM_LABEL[strong[0].form].toLowerCase()}.`,
      };
    }
    if (candidates.length === 0) {
      return {
        status: "not-found",
        message: `No company matching "${query}" on the register. It may be a sole trader or partnership: check the CQC record ("Provided and run by").`,
      };
    }
    return {
      status: "candidates",
      candidates,
      message: "Several companies could be this practice. Pick the right one, or none.",
    };
  } catch (e) {
    await count(0, 1);
    const err = toAppError(e);
    return { status: "unavailable", message: `${err.message} ${err.remedy}` };
  }
}

/** A person's decision about the legal form, with their evidence. Always wins. */
export async function setLegalForm(
  workspaceId: string,
  businessId: string,
  input: {
    form: LegalForm;
    evidence?: string | null;
    companyNumber?: string | null;
    entityName?: string | null;
    /** True when the choice came from a register record the person picked. */
    fromRegister?: boolean;
  },
) {
  if (!(LEGAL_FORMS as readonly string[]).includes(input.form)) {
    throw new AppError({ kind: "invalid-input", message: "Unknown legal form.", remedy: "Pick one from the list." });
  }
  const business = await prisma.business.findFirst({ where: { id: businessId, workspaceId } });
  if (!business) {
    throw new AppError({ kind: "not-found", message: "Business not found.", remedy: "Refresh the page." });
  }
  await prisma.business.update({
    where: { id: businessId },
    data: {
      legalForm: input.form,
      legalFormSource: input.form === "unknown" ? null : input.fromRegister ? "companies-house" : "manual",
      legalFormEvidence: input.evidence?.trim() || null,
      companyNumber: input.companyNumber?.trim().toUpperCase() || business.companyNumber,
      legalEntityName: input.entityName?.trim() || business.legalEntityName,
      legalFormCheckedAt: input.form === "unknown" ? null : new Date(),
    },
  });
  const prospect = await prisma.prospect.findUnique({ where: { businessId }, select: { id: true } });
  if (prospect) {
    await logActivity({
      workspaceId,
      prospectId: prospect.id,
      type: "prospect.note",
      message: `Legal form set to ${LEGAL_FORM_LABEL[input.form].toLowerCase()}${input.evidence ? ` (${input.evidence.slice(0, 80)})` : ""}.`,
    });
  }
}

/** Links a person can open to check the legal form themselves. */
export function legalLookupLinks(business: { name: string; city?: string | null; country: string }) {
  const j = jurisdictionFor(business.country);
  if (j?.code !== "GB") return [];
  const q = encodeURIComponent(business.name);
  return [
    {
      label: "Companies House",
      url: `https://find-and-update.company-information.service.gov.uk/search/companies?q=${q}`,
    },
    {
      label: "CQC record",
      url: `https://www.google.com/search?q=${encodeURIComponent(`site:cqc.org.uk ${business.name} ${business.city ?? ""}`.trim())}`,
    },
  ];
}
