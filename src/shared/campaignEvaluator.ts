import { matchGamePreference } from "./normalize";
import type {
  BadgeSummary,
  CampaignSnapshot,
  EvaluatedCampaign,
  GamePreference,
  WatchDropStatus
} from "./types";

export const ENDING_SOON_MS = 48 * 60 * 60 * 1000;

function isWatchDropCollected(drop: WatchDropStatus): boolean {
  if (drop.isCollected || drop.isClaimed) {
    return true;
  }
  return (
    drop.requiredMinutesWatched > 0 &&
    drop.currentMinutesWatched >= drop.requiredMinutesWatched
  );
}

function getMsRemaining(endAt: string, nowMs: number): number {
  const parsedEnd = Date.parse(endAt);
  if (!Number.isFinite(parsedEnd)) {
    return 0;
  }
  return parsedEnd - nowMs;
}

export function evaluateCampaign(
  campaign: CampaignSnapshot,
  prefs: Record<string, GamePreference>,
  nowMs: number = Date.now()
): EvaluatedCampaign {
  const matched = matchGamePreference(
    { id: campaign.gameId, name: campaign.gameName },
    prefs
  );
  const preference = matched?.status ?? "neutral";

  const totalWatchDrops = campaign.watchDrops.length;
  const collectedWatchDrops = campaign.watchDrops.reduce(
    (count, drop) => count + (isWatchDropCollected(drop) ? 1 : 0),
    0
  );

  // Zero watch-time drops (e.g. sub-only campaign) stays strictly neutral.
  const hasUncollected =
    totalWatchDrops > 0 && collectedWatchDrops < totalWatchDrops;
  const allCollected =
    totalWatchDrops > 0 && collectedWatchDrops >= totalWatchDrops;

  const msRemaining = getMsRemaining(campaign.endAt, nowMs);
  const isActive = campaign.status === "ACTIVE";
  const isEndingSoon =
    isActive && hasUncollected && msRemaining > 0 && msRemaining <= ENDING_SOON_MS;

  const shouldDim = allCollected && totalWatchDrops > 0;
  const shouldGlowFollowed =
    isActive && !shouldDim && preference === "followed" && hasUncollected;
  const shouldGlowExpiring = !shouldDim && isEndingSoon;

  return {
    campaign,
    preference,
    totalWatchDrops,
    collectedWatchDrops,
    hasUncollected,
    allCollected,
    msRemaining,
    isEndingSoon,
    shouldGlowFollowed,
    shouldGlowExpiring,
    shouldDim
  };
}

export function evaluateAllCampaigns(
  campaigns: CampaignSnapshot[],
  prefs: Record<string, GamePreference>,
  nowMs: number = Date.now()
): EvaluatedCampaign[] {
  return campaigns.map((campaign) => evaluateCampaign(campaign, prefs, nowMs));
}

function getSortRank(evaluated: EvaluatedCampaign): number {
  if (evaluated.isEndingSoon) {
    return 0;
  }
  if (evaluated.hasUncollected) {
    return 1;
  }
  return 2;
}

/**
 * Returns active campaigns for followed games sorted for popup display:
 * expiring (<48h) & uncollected -> other uncollected -> all collected / neutral.
 */
export function getActiveFollowedCampaigns(
  evaluated: EvaluatedCampaign[]
): EvaluatedCampaign[] {
  return evaluated
    .filter(
      (item) =>
        item.preference === "followed" && item.campaign.status === "ACTIVE"
    )
    .slice()
    .sort((a, b) => {
      const rankDiff = getSortRank(a) - getSortRank(b);
      if (rankDiff !== 0) {
        return rankDiff;
      }

      if (getSortRank(a) < 2) {
        const msDiff = a.msRemaining - b.msRemaining;
        if (msDiff !== 0) {
          return msDiff;
        }
        return a.campaign.gameName.localeCompare(b.campaign.gameName);
      }

      const nameDiff = a.campaign.gameName.localeCompare(b.campaign.gameName);
      if (nameDiff !== 0) {
        return nameDiff;
      }
      return a.msRemaining - b.msRemaining;
    });
}

export function getBadgeSummary(
  evaluated: EvaluatedCampaign[]
): BadgeSummary {
  let count = 0;
  let hasExpiring = false;

  for (const item of evaluated) {
    if (
      item.preference === "followed" &&
      item.campaign.status === "ACTIVE" &&
      item.hasUncollected
    ) {
      count += 1;
      if (item.isEndingSoon) {
        hasExpiring = true;
      }
    }
  }

  return { count, hasExpiring };
}
