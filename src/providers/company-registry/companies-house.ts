import { appConfig } from "@/config/app";
import type { LegalForm } from "@/config/jurisdictions";
import { AppError, notConfigured, toAppError } from "@/lib/errors";
import { throttleHost } from "@/lib/rate-limit";
import type { CompanyRecord, CompanyRegistryProvider, RegistryHealth } from "./types";

/**
 * Companies House, the UK register. Free, with a key.
 *
 * Read-only lookups of public records: a company by number, or a name search
 * for a person to choose from. The key is sent as the username of HTTP Basic
 * auth with an empty password, which is how this API is specified.
 */

const API = "https://api.company-information.service.gov.uk";
const HOST = "api.company-information.service.gov.uk";
const PUBLIC = "https://find-and-update.company-information.service.gov.uk/company";

/** Register type codes onto the forms the cold-email rules care about. */
export function formForCompanyType(type: string): LegalForm {
  const t = type.toLowerCase();
  if (t === "llp") return "llp";
  if (t.includes("partnership")) return "partnership";
  if (
    t === "ltd" ||
    t === "plc" ||
    t.startsWith("private-limited") ||
    t === "private-unlimited" ||
    t === "private-unlimited-nsc" ||
    t.startsWith("old-public-company")
  ) {
    return "limited";
  }
  return "unknown";
}

type ApiCompany = {
  company_name?: string;
  company_number?: string;
  company_status?: string;
  type?: string;
  date_of_creation?: string;
  registered_office_address?: Record<string, string | undefined>;
};

type ApiSearch = {
  items?: {
    title?: string;
    company_number?: string;
    company_status?: string;
    company_type?: string;
    address_snippet?: string;
    date_of_creation?: string;
  }[];
};

function toRecord(c: {
  number: string;
  name: string;
  status?: string;
  type?: string;
  address?: string | null;
  created?: string;
}): CompanyRecord {
  return {
    number: c.number,
    name: c.name,
    status: c.status ?? "unknown",
    type: c.type ?? "unknown",
    form: formForCompanyType(c.type ?? ""),
    address: c.address ?? null,
    incorporatedOn: c.created ?? null,
    url: `${PUBLIC}/${encodeURIComponent(c.number)}`,
  };
}

export class CompaniesHouseProvider implements CompanyRegistryProvider {
  readonly id = "companies-house";
  readonly label = "Companies House (UK)";
  readonly isMock = false;
  readonly country = "GB";

  isConfigured(): boolean {
    return Boolean(appConfig.companiesHouse.apiKey);
  }

  health(): RegistryHealth {
    const configured = this.isConfigured();
    return {
      id: this.id,
      label: this.label,
      configured,
      isMock: false,
      detail: configured
        ? "Confirms a UK practice is a limited company or LLP before it can be emailed."
        : "Not configured. The legal form is read from the practice's own site footer, or set by hand.",
      setupHint:
        "Register at developer.company-information.service.gov.uk, create an application with a REST key, and set COMPANIES_HOUSE_API_KEY. Free.",
      docsUrl: "https://developer-specs.company-information.service.gov.uk/",
    };
  }

  private async get<T>(path: string): Promise<T | null> {
    const key = appConfig.companiesHouse.apiKey;
    if (!key) {
      throw notConfigured("Companies House", "Set COMPANIES_HOUSE_API_KEY, or set the legal form by hand.");
    }
    // 600 requests per five minutes; one every 600ms stays well inside it.
    await throttleHost(HOST, 600);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 15_000);
    try {
      const res = await fetch(`${API}${path}`, {
        signal: controller.signal,
        headers: { authorization: `Basic ${Buffer.from(`${key}:`).toString("base64")}` },
      });
      if (res.status === 404) return null;
      if (res.status === 401) {
        throw new AppError({
          kind: "unauthenticated",
          message: "Companies House rejected the API key.",
          remedy: "Check COMPANIES_HOUSE_API_KEY: it must be a REST key, not a stream key.",
        });
      }
      if (res.status === 429) {
        throw new AppError({
          kind: "rate-limited",
          message: "Companies House is rate-limiting this key.",
          remedy: "Wait five minutes and try again.",
          retryable: true,
        });
      }
      if (!res.ok) {
        throw new AppError({
          kind: "provider-error",
          message: `Companies House returned HTTP ${res.status}.`,
          remedy: "Try again shortly, or set the legal form by hand from the register's website.",
          retryable: res.status >= 500,
        });
      }
      return (await res.json()) as T;
    } catch (e) {
      throw toAppError(e, "Check network access to Companies House and retry.");
    } finally {
      clearTimeout(timer);
    }
  }

  async getCompany(number: string): Promise<CompanyRecord | null> {
    const clean = number.replace(/\s+/g, "").toUpperCase();
    if (!/^[A-Z0-9]{8}$/.test(clean)) return null;
    const c = await this.get<ApiCompany>(`/company/${encodeURIComponent(clean)}`);
    if (!c?.company_number) return null;
    const a = c.registered_office_address ?? {};
    const address = [a.address_line_1, a.address_line_2, a.locality, a.postal_code].filter(Boolean).join(", ");
    return toRecord({
      number: c.company_number,
      name: c.company_name ?? clean,
      status: c.company_status,
      type: c.type,
      address: address || null,
      created: c.date_of_creation,
    });
  }

  async searchCompanies(name: string, opts: { limit?: number } = {}): Promise<CompanyRecord[]> {
    const q = name.trim().slice(0, 120);
    if (q.length < 2) return [];
    const limit = Math.min(20, Math.max(1, opts.limit ?? 8));
    const data = await this.get<ApiSearch>(
      `/search/companies?q=${encodeURIComponent(q)}&items_per_page=${limit}`,
    );
    return (data?.items ?? [])
      .filter((i) => i.company_number && i.title)
      .map((i) =>
        toRecord({
          number: i.company_number!,
          name: i.title!,
          status: i.company_status,
          type: i.company_type,
          address: i.address_snippet ?? null,
          created: i.date_of_creation,
        }),
      );
  }

  async testConnection(): Promise<{ ok: boolean; detail: string }> {
    if (!this.isConfigured()) return { ok: false, detail: "COMPANIES_HOUSE_API_KEY is not set." };
    try {
      const hits = await this.searchCompanies("dental", { limit: 1 });
      return { ok: true, detail: `The key works (${hits.length ? "search answered" : "no results, but authenticated"}).` };
    } catch (e) {
      const err = toAppError(e);
      return { ok: false, detail: `${err.message} ${err.remedy}` };
    }
  }
}
