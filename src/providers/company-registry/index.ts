import { appConfig } from "@/config/app";
import { CompaniesHouseProvider } from "./companies-house";
import { MockCompanyRegistry } from "./mock";
import type { CompanyRegistryProvider, RegistryHealth } from "./types";

const companiesHouse = new CompaniesHouseProvider();
const mock = new MockCompanyRegistry();

/**
 * The register for a country, or null when none is usable.
 *
 * Only the UK has one wired in, because only UK (and Irish) email rules turn
 * on legal form. The mock answers in demo mode only: a live workspace with no
 * key gets null and falls back to the site footer or a person.
 */
export function getCompanyRegistry(countryCode: string | null | undefined): CompanyRegistryProvider | null {
  if (countryCode !== "GB") return null;
  if (companiesHouse.isConfigured()) return companiesHouse;
  if (appConfig.mode === "demo") return mock;
  return null;
}

export function companyRegistryHealth(): RegistryHealth[] {
  return [companiesHouse.health()];
}

export { companiesHouse };
export type { CompanyRecord, CompanyRegistryProvider, RegistryHealth } from "./types";
