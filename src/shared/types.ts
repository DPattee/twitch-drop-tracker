export type GamePreferenceStatus = "followed" | "ignored";

export interface GamePreference {
  /** Normalized key derived from displayName via normalizeGameKey(). */
  key: string;
  /** Human-readable display name shown in Popup and Settings. */
  displayName: string;
  status: GamePreferenceStatus;
  /** Backfilled from Twitch GQL when matched; checked first during lookup. */
  twitchGameId?: string;
  /** Twitch directory slug (e.g. "valorant") for Drops-enabled Watch links. */
  slug?: string;
  updatedAt: number;
}

export interface ExtensionSettings {
  enableFiltering: boolean;
  enableNotifications: boolean;
  /** Background polling interval in minutes (0 = manual only). Default: 30. */
  scanIntervalMinutes: number;
}

export interface WatchDropStatus {
  id: string;
  name: string;
  requiredMinutesWatched: number;
  currentMinutesWatched: number;
  isClaimed: boolean;
  /** True when isClaimed || currentMinutesWatched >= requiredMinutesWatched || benefitAwarded. */
  isCollected: boolean;
}

export interface CampaignSnapshot {
  id: string;
  name: string;
  status: "ACTIVE" | "UPCOMING" | "EXPIRED";
  gameId: string;
  gameKey: string;
  gameName: string;
  gameSlug?: string;
  boxArtUrl?: string;
  startAt: string; // ISO-8601
  endAt: string; // ISO-8601
  /** Watch-time drops only; subscription-only drops are excluded. */
  watchDrops: WatchDropStatus[];
  /** Informational count of excluded sub-only / event-based drops. */
  ignoredSubDropCount: number;
  /** True when Stage 2 failed to load drop details for an unexpanded active campaign. */
  detailsUnavailable?: boolean;
}

export interface EvaluatedCampaign {
  campaign: CampaignSnapshot;
  preference: GamePreferenceStatus | "neutral";
  /** True when status === "ACTIVE" and (endAt is invalid/unparseable or msRemaining > 0). */
  isActive: boolean;
  totalWatchDrops: number;
  collectedWatchDrops: number;
  claimedWatchDrops: number;
  unclaimedEarnedWatchDrops: number;
  hasUncollected: boolean;
  allCollected: boolean;
  msRemaining: number;
  /** hasUncollected && msRemaining > 0 && msRemaining <= 48h. */
  isEndingSoon: boolean;
  /** isActive && !shouldDim && preference === "followed" && hasUncollected. */
  shouldGlowFollowed: boolean;
  /** !shouldDim && isEndingSoon. */
  shouldGlowExpiring: boolean;
  /** allCollected && totalWatchDrops > 0 && unclaimedEarnedWatchDrops === 0. */
  shouldDim: boolean;
}

export interface CampaignCache {
  fetchedAt: number;
  source: "gql" | "dom";
  authState: "authenticated" | "logged_out" | "error";
  errorMessage?: string;
  partialFailure?: boolean;
  warningMessage?: string;
  lastAttemptedAt?: number;
  lastErrorAt?: number;
  campaigns: CampaignSnapshot[];
}

export interface GamesMeta {
  version: 2;
  shardCount: number;
  updatedAt: number;
}

export interface BadgeSummary {
  count: number;
  hasExpiring: boolean;
}

export interface BackupPayload {
  version: 2;
  exportedAt: string;
  settings: ExtensionSettings;
  games: GamePreference[];
}
