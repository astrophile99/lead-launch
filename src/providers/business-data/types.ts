import type { DiscoveryQuery, DiscoveryResult } from "@/types";

export type ProviderHealth = {
  id: string;
  label: string;
  configured: boolean;
  isMock: boolean;
  /** Shown in Settings when `configured` is false. */
  setupHint: string;
};

export interface BusinessDataProvider {
  readonly id: string;
  readonly label: string;
  readonly isMock: boolean;
  /**
   * Credit line the source licence requires wherever its data is shown.
   *
   * On the provider rather than only on `DiscoveryResult` because the campaign
   * page renders records fetched days ago: the obligation outlives the request
   * that produced them. Undefined means the source imposes no such condition.
   */
  readonly attribution?: string;
  /**
   * True when minRating / minReviews are honoured.
   *
   * OpenStreetMap carries neither, so those controls do nothing against it.
   * The wizard reads this to disable them rather than offering a filter that
   * silently has no effect.
   */
  readonly reputationFilters: boolean;
  /** False when the credential is missing; the registry will skip it. */
  isConfigured(): boolean;
  health(): ProviderHealth;
  search(query: DiscoveryQuery): Promise<DiscoveryResult>;
  /**
   * False when the provider has no structured way to search this category and
   * would fall back to something unreliable. Omitted means "anything goes",
   * which is true of any provider taking a free-text query.
   */
  canSearchCategory?(category: string): boolean;
}
