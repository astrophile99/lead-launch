import type { LegalForm } from "@/config/jurisdictions";

/**
 * A national company register, used for one question: is this business a
 * company? In the UK that decides whether it may be emailed at all.
 */

export type CompanyRecord = {
  number: string;
  name: string;
  /** "active", "dissolved", "liquidation"... as the register states it. */
  status: string;
  /** The register's own type code, e.g. "ltd", "llp", "plc". */
  type: string;
  form: LegalForm;
  address: string | null;
  incorporatedOn: string | null;
  /** The public page for this record: the evidence a person can open. */
  url: string;
};

export type RegistryHealth = {
  id: string;
  label: string;
  configured: boolean;
  isMock: boolean;
  detail: string;
  setupHint: string;
  docsUrl?: string;
};

export interface CompanyRegistryProvider {
  readonly id: string;
  readonly label: string;
  readonly isMock: boolean;
  /** ISO country this register covers. */
  readonly country: string;
  isConfigured(): boolean;
  health(): RegistryHealth;
  /** One company by number, or null when the register has no such number. */
  getCompany(number: string): Promise<CompanyRecord | null>;
  /** Candidates for a name, best first, for a person to pick from. */
  searchCompanies(name: string, opts?: { limit?: number }): Promise<CompanyRecord[]>;
  /** A cheap authenticated call that costs nothing, for Settings. */
  testConnection(): Promise<{ ok: boolean; detail: string }>;
}
