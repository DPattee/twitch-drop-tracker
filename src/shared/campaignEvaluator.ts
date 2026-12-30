import {
  buildPreferenceIndex,
  matchGamePreference,
  matchGamePreferenceFromIndex,
  type PreferenceIndex
} from "./normalize";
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

export function isCampaignActive(
  campaign: Pick<CampaignSnapshot, "status" | "endAt">,
  nowMs: number = Date.now()
): boolean {
  if (campaign.status !== "ACTIVE") {
    return false;
  }
  const parsedEnd = Date.parse(campaign.endAt);
  if (!Number.isFinite(parsedEnd)) {
    return true;
  }
  return parsedEnd > nowMs;
}

export function evaluateCampaign(
  campaign: CampaignSnapshot,
  prefs: Record<string, GamePreference>,
  nowMs: number = Date.now(),
  index?: PreferenceIndex
): EvaluatedCampaign {
  const matched = index
    ? matchGamePreferenceFromIndex(
        { id: campaign.gameId, name: campaign.gameName },
        index
      )
    : matchGamePreference(
        { id: campaign.gameId, name: campaign.gameName },
        prefs
      );
  const preference = matched?.status ?? "neutral";

  const totalWatchDrops = campaign.watchDrops.length;
  let collectedWatchDrops = 0;
  let claimedWatchDrops = 0;
  let unclaimedEarnedWatchDrops = 0;

  for (let i = 0; i < totalWatchDrops; i += 1) {
    const drop = campaign.watchDrops[i];
    if (isWatchDropCollected(drop)) {
      collectedWatchDrops += 1;
      if (drop.isClaimed) {
        claimedWatchDrops += 1;
      } else {
        unclaimedEarnedWatchDrops += 1;
      }
    }
  }

  const detailsUnavailable = Boolean(campaign.detailsUnavailable);

  // Zero watch-time drops (e.g. sub-only campaign) or unavailable details stays strictly neutral.
  const hasUncollected =
    !detailsUnavailable &&
    totalWatchDrops > 0 &&
    collectedWatchDrops < totalWatchDrops;
  const allCollected =
    !detailsUnavailable &&
    totalWatchDrops > 0 &&
    collectedWatchDrops >= totalWatchDrops;

  const parsedEnd = Date.parse(campaign.endAt);
  const hasValidEndAt = Number.isFinite(parsedEnd);
  const msRemaining = hasValidEndAt ? parsedEnd - nowMs : 0;
  const isActive =
    campaign.status === "ACTIVE" && (!hasValidEndAt || parsedEnd > nowMs);
  const isEndingSoon =
    isActive && hasUncollected && msRemaining > 0 && msRemaining <= ENDING_SOON_MS;

  const shouldDim =
    allCollected && totalWatchDrops > 0 && unclaimedEarnedWatchDrops === 0;
  const shouldGlowFollowed =
    !detailsUnavailable &&
    isActive &&
    !allCollected &&
    preference === "followed" &&
    hasUncollected;
  const shouldGlowExpiring = !detailsUnavailable && !allCollected && isEndingSoon;

  return {
    campaign,
    preference,
    isActive,
    totalWatchDrops,
    collectedWatchDrops,
    claimedWatchDrops,
    unclaimedEarnedWatchDrops,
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
  const index = buildPreferenceIndex(prefs);
  const results = new Array<EvaluatedCampaign>(campaigns.length);
  for (let i = 0; i < campaigns.length; i += 1) {
    results[i] = evaluateCampaign(campaigns[i], prefs, nowMs, index);
  }
  return results;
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
        item.preference === "followed" && item.isActive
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
      item.isActive &&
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
