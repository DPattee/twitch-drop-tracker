import type { CampaignCache } from "./types";

export interface PageStatusResponse {
  ok: true;
  url: string;
  pathname: string;
  isDropsCampaignsPage: boolean;
  hiddenCount: number;
  visibleCount: number;
  followedCount: number;
  nonFollowedCount: number;
  tempShowHidden: boolean;
  tempOnlyFollowed: boolean;
}

export interface RefreshCampaignsResponse {
  ok: true;
  cache: CampaignCache;
}

export type RuntimeRequest =
  | { type: "GET_PAGE_STATUS" }
  | { type: "SET_TEMP_SHOW_HIDDEN"; enabled: boolean }
  | { type: "SET_TEMP_ONLY_FOLLOWED"; enabled: boolean }
  | { type: "SCROLL_TO_GAME"; gameKey: string; campaignId?: string }
  | { type: "REFRESH_CAMPAIGNS" }
  | { type: "CAMPAIGN_DATA_UPDATED"; fetchedAt: number }
  | { type: "FOCUS_OR_OPEN_CAMPAIGNS"; gameKey?: string; campaignId?: string }
  | { type: "OPEN_SETTINGS" };
