import type { CompanyRecord, CompanyRegistryProvider, RegistryHealth } from "./types";

/**
 * A stand-in register for demo mode. Every record it returns is named
 * "(demo register)" and numbered DEMO..., so nothing downstream can mistake
 * it for a real Companies House result.
 */
export class MockCompanyRegistry implements CompanyRegistryProvider {
  readonly id = "mock-registry";
  readonly label = "Mock register (demo)";
  readonly isMock = true;
  readonly country = "GB";

  isConfigured(): boolean {
    return true;
  }

  health(): RegistryHealth {
    return {
      id: this.id,
      label: this.label,
      configured: true,
      isMock: true,
      detail: "Demo records only. Never used to clear a real business for email.",
      setupHint: "Set COMPANIES_HOUSE_API_KEY and APP_MODE=live for real lookups.",
    };
  }

  private fake(name: string, i: number): CompanyRecord {
    return {
      number: `DEMO${String(i + 1).padStart(4, "0")}`,
      name: `${name.toUpperCase()} LIMITED (demo register)`,
      status: "active",
      type: "ltd",
      form: "limited",
      address: null,
      incorporatedOn: null,
      url: "about:blank",
    };
  }

  async getCompany(number: string): Promise<CompanyRecord | null> {
    return number.startsWith("DEMO") ? this.fake("Demo practice", 0) : null;
  }

  async searchCompanies(name: string): Promise<CompanyRecord[]> {
    return [this.fake(name, 0)];
  }

  async testConnection(): Promise<{ ok: boolean; detail: string }> {
    return { ok: true, detail: "Mock register: nothing was contacted." };
  }
}
