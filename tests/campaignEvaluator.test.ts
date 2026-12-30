import { describe, expect, it } from "vitest";
import {
  ENDING_SOON_MS,
  evaluateAllCampaigns,
  evaluateCampaign,
  getActiveFollowedCampaigns,
  getBadgeSummary
} from "../src/shared/campaignEvaluator";
import type {
  CampaignSnapshot,
  GamePreference,
  WatchDropStatus
} from "../src/shared/types";

const NOW = Date.parse("2026-12-25T12:00:00.000Z");

function drop(overrides: Partial<WatchDropStatus> = {}): WatchDropStatus {
  return {
    id: overrides.id ?? "drop-1",
    name: overrides.name ?? "Skin",
    requiredMinutesWatched: overrides.requiredMinutesWatched ?? 60,
    currentMinutesWatched: overrides.currentMinutesWatched ?? 0,
    isClaimed: overrides.isClaimed ?? false,
    isCollected: overrides.isCollected ?? false
  };
}

function campaign(overrides: Partial<CampaignSnapshot> = {}): CampaignSnapshot {
  return {
    id: overrides.id ?? "camp-1",
    name: overrides.name ?? "Winter Drops",
    status: overrides.status ?? "ACTIVE",
    gameId: overrides.gameId ?? "g-1",
    gameKey: overrides.gameKey ?? "valorant",
    gameName: overrides.gameName ?? "VALORANT",
    startAt: overrides.startAt ?? new Date(NOW - 24 * 3600_000).toISOString(),
    endAt: overrides.endAt ?? new Date(NOW + 72 * 3600_000).toISOString(),
    watchDrops: overrides.watchDrops ?? [drop()],
    ignoredSubDropCount: overrides.ignoredSubDropCount ?? 0
  };
}

const prefs: Record<string, GamePreference> = {
  valorant: {
    key: "valorant",
    displayName: "VALORANT",
    status: "followed",
    twitchGameId: "g-1",
    slug: "valorant",
    updatedAt: NOW
  },
  rust: {
    key: "rust",
    displayName: "Rust",
    status: "ignored",
    twitchGameId: "g-2",
    slug: "rust",
    updatedAt: NOW
  }
};

describe("evaluateCampaign", () => {
  it("treats claimed, 100%-earned, and isCollected drops as collected", () => {
    const result = evaluateCampaign(
      campaign({
        watchDrops: [
          drop({ id: "d1", isClaimed: true }),
          drop({
            id: "d2",
            requiredMinutesWatched: 120,
            currentMinutesWatched: 120
          }),
          drop({ id: "d3", isCollected: true })
        ]
      }),
      prefs,
      NOW
    );

    expect(result.totalWatchDrops).toBe(3);
    expect(result.collectedWatchDrops).toBe(3);
    expect(result.claimedWatchDrops).toBe(1);
    expect(result.unclaimedEarnedWatchDrops).toBe(2);
    expect(result.allCollected).toBe(true);
    expect(result.hasUncollected).toBe(false);
    expect(result.shouldDim).toBe(false);
    expect(result.shouldGlowFollowed).toBe(false);
    expect(result.shouldGlowExpiring).toBe(false);
  });

  it("distinguishes claimedWatchDrops from unclaimedEarnedWatchDrops across partial and complete campaigns", () => {
    const partialReady = evaluateCampaign(
      campaign({
        watchDrops: [
          drop({ id: "d1", isClaimed: true, isCollected: true }),
          drop({ id: "d2", isClaimed: false, isCollected: true }),
          drop({
            id: "d3",
            requiredMinutesWatched: 60,
            currentMinutesWatched: 60,
            isClaimed: false,
            isCollected: false
          }),
          drop({
            id: "d4",
            requiredMinutesWatched: 60,
            currentMinutesWatched: 30,
            isClaimed: false,
            isCollected: false
          })
        ]
      }),
      prefs,
      NOW
    );

    expect(partialReady.totalWatchDrops).toBe(4);
    expect(partialReady.collectedWatchDrops).toBe(3);
    expect(partialReady.claimedWatchDrops).toBe(1);
    expect(partialReady.unclaimedEarnedWatchDrops).toBe(2);
    expect(partialReady.hasUncollected).toBe(true);
    expect(partialReady.shouldDim).toBe(false);

    const allClaimed = evaluateCampaign(
      campaign({
        watchDrops: [
          drop({ id: "d1", isClaimed: true, isCollected: true }),
          drop({ id: "d2", isClaimed: true, isCollected: false })
        ]
      }),
      prefs,
      NOW
    );

    expect(allClaimed.collectedWatchDrops).toBe(2);
    expect(allClaimed.claimedWatchDrops).toBe(2);
    expect(allClaimed.unclaimedEarnedWatchDrops).toBe(0);
    expect(allClaimed.shouldDim).toBe(true);
  });

  it("keeps detailsUnavailable campaigns neutral without glows or dimming", () => {
    const result = evaluateCampaign(
      {
        ...campaign({
          endAt: new Date(NOW + 2 * 3600_000).toISOString(),
          watchDrops: [drop({ isClaimed: false })]
        }),
        detailsUnavailable: true
      },
      prefs,
      NOW
    );

    expect(result.hasUncollected).toBe(false);
    expect(result.allCollected).toBe(false);
    expect(result.isEndingSoon).toBe(false);
    expect(result.shouldDim).toBe(false);
    expect(result.shouldGlowFollowed).toBe(false);
    expect(result.shouldGlowExpiring).toBe(false);
  });

  it("suppresses both glows when all watch drops are collected even if ending soon", () => {
    const result = evaluateCampaign(
      campaign({
        endAt: new Date(NOW + 2 * 3600_000).toISOString(),
        watchDrops: [drop({ isClaimed: true })]
      }),
      prefs,
      NOW
    );

    expect(result.shouldDim).toBe(true);
    expect(result.isEndingSoon).toBe(false);
    expect(result.shouldGlowFollowed).toBe(false);
    expect(result.shouldGlowExpiring).toBe(false);
  });

  it("keeps zero watch-drop (sub-only) campaigns strictly neutral", () => {
    const result = evaluateCampaign(
      campaign({
        endAt: new Date(NOW + 2 * 3600_000).toISOString(),
        watchDrops: [],
        ignoredSubDropCount: 3
      }),
      prefs,
      NOW
    );

    expect(result.totalWatchDrops).toBe(0);
    expect(result.collectedWatchDrops).toBe(0);
    expect(result.hasUncollected).toBe(false);
    expect(result.allCollected).toBe(false);
    expect(result.shouldDim).toBe(false);
    expect(result.isEndingSoon).toBe(false);
    expect(result.shouldGlowFollowed).toBe(false);
    expect(result.shouldGlowExpiring).toBe(false);
  });

  it("enforces the exact 48-hour ending-soon boundary", () => {
    const under48h = evaluateCampaign(
      campaign({
        endAt: new Date(NOW + ENDING_SOON_MS - 60_000).toISOString()
      }),
      prefs,
      NOW
    );
    const exact48h = evaluateCampaign(
      campaign({
        endAt: new Date(NOW + ENDING_SOON_MS).toISOString()
      }),
      prefs,
      NOW
    );
    const over48h = evaluateCampaign(
      campaign({
        endAt: new Date(NOW + ENDING_SOON_MS + 60_000).toISOString()
      }),
      prefs,
      NOW
    );
    const expired = evaluateCampaign(
      campaign({
        endAt: new Date(NOW - 1000).toISOString()
      }),
      prefs,
      NOW
    );

    // 47h59m -> stacked glows for followed game
    expect(under48h.isEndingSoon).toBe(true);
    expect(under48h.shouldGlowExpiring).toBe(true);
    expect(under48h.shouldGlowFollowed).toBe(true);

    // 48h00m -> inclusive
    expect(exact48h.isEndingSoon).toBe(true);
    expect(exact48h.shouldGlowExpiring).toBe(true);

    // 48h01m -> followed glow only
    expect(over48h.isEndingSoon).toBe(false);
    expect(over48h.shouldGlowExpiring).toBe(false);
    expect(over48h.shouldGlowFollowed).toBe(true);

    // Already past endAt -> not ending soon
    expect(expired.isEndingSoon).toBe(false);
    expect(expired.shouldGlowExpiring).toBe(false);
  });

  it("lights expiring glow for neutral uncollected games without followed glow", () => {
    const result = evaluateCampaign(
      campaign({
        gameId: "g-999",
        gameKey: "overwatch 2",
        gameName: "Overwatch 2",
        endAt: new Date(NOW + 10 * 3600_000).toISOString()
      }),
      prefs,
      NOW
    );

    expect(result.preference).toBe("neutral");
    expect(result.shouldGlowFollowed).toBe(false);
    expect(result.shouldGlowExpiring).toBe(true);
  });

  it("does not trigger glows on UPCOMING or EXPIRED campaigns", () => {
    const upcoming = evaluateCampaign(
      campaign({
        status: "UPCOMING",
        endAt: new Date(NOW + 12 * 3600_000).toISOString()
      }),
      prefs,
      NOW
    );
    const expired = evaluateCampaign(
      campaign({
        status: "EXPIRED",
        endAt: new Date(NOW + 12 * 3600_000).toISOString()
      }),
      prefs,
      NOW
    );

    expect(upcoming.isEndingSoon).toBe(false);
    expect(upcoming.shouldGlowFollowed).toBe(false);
    expect(upcoming.shouldGlowExpiring).toBe(false);
    expect(expired.isEndingSoon).toBe(false);
    expect(expired.shouldGlowFollowed).toBe(false);
    expect(expired.shouldGlowExpiring).toBe(false);
  });

  it("prioritizes twitchGameId match over display name", () => {
    const result = evaluateCampaign(
      campaign({
        gameId: "g-1",
        gameKey: "renamed",
        gameName: "VALORANT Renamed"
      }),
      prefs,
      NOW
    );
    expect(result.preference).toBe("followed");
  });
});

describe("getActiveFollowedCampaigns and getBadgeSummary", () => {
  it("filters to active followed games, sorts expiring -> uncollected -> collected/neutral, and summarizes badge", () => {
    const multiPrefs: Record<string, GamePreference> = {
      ...prefs,
      apex: {
        key: "apex",
        displayName: "Apex Legends",
        status: "followed",
        updatedAt: NOW
      },
      halo: {
        key: "halo",
        displayName: "Halo Infinite",
        status: "followed",
        updatedAt: NOW
      },
      subgame: {
        key: "subgame",
        displayName: "Sub Game",
        status: "followed",
        updatedAt: NOW
      }
    };

    const evaluated = evaluateAllCampaigns(
      [
        campaign({
          id: "collected",
          gameId: "g-1",
          gameName: "VALORANT",
          watchDrops: [drop({ isClaimed: true })]
        }),
        campaign({
          id: "neutral-sub",
          gameId: "g-sub",
          gameName: "Sub Game",
          watchDrops: [],
          ignoredSubDropCount: 1
        }),
        campaign({
          id: "uncollected-later",
          gameId: "g-apex",
          gameName: "Apex Legends",
          endAt: new Date(NOW + 96 * 3600_000).toISOString()
        }),
        campaign({
          id: "expiring-soonest",
          gameId: "g-halo",
          gameName: "Halo Infinite",
          endAt: new Date(NOW + 5 * 3600_000).toISOString()
        }),
        campaign({
          id: "ignored-expiring",
          gameId: "g-2",
          gameName: "Rust",
          endAt: new Date(NOW + 2 * 3600_000).toISOString()
        }),
        campaign({
          id: "upcoming-followed",
          gameId: "g-1",
          gameName: "VALORANT",
          status: "UPCOMING"
        })
      ],
      multiPrefs,
      NOW
    );

    const activeFollowed = getActiveFollowedCampaigns(evaluated);
    expect(activeFollowed.map((item) => item.campaign.id)).toEqual([
      "expiring-soonest",
      "uncollected-later",
      "neutral-sub",
      "collected"
    ]);

    expect(getBadgeSummary(evaluated)).toEqual({
      count: 2,
      hasExpiring: true
    });
  });

  it("reports hasExpiring=false when active followed uncollected campaigns exceed 48h", () => {
    const evaluated = evaluateAllCampaigns(
      [
        campaign({
          id: "later",
          endAt: new Date(NOW + 72 * 3600_000).toISOString()
        })
      ],
      prefs,
      NOW
    );

    expect(getBadgeSummary(evaluated)).toEqual({
      count: 1,
      hasExpiring: false
    });
  });

  it("excludes expired ACTIVE campaigns (msRemaining === 0 and negative msRemaining) from active lists, glows, and badge", () => {
    const boundaryCases = [
      { label: "exact expiry (msRemaining === 0)", id: "zero-ms", endAt: new Date(NOW).toISOString(), expectedMs: 0 },
      { label: "past expiry (negative msRemaining)", id: "neg-ms", endAt: new Date(NOW - 60_000).toISOString(), expectedMs: -60_000 }
    ];

    for (const tc of boundaryCases) {
      const target = campaign({
        id: tc.id,
        endAt: tc.endAt,
        status: "ACTIVE",
        watchDrops: [drop({ isClaimed: false })]
      });

      const evaluated = evaluateCampaign(target, prefs, NOW);
      expect(evaluated.msRemaining, tc.label).toBe(tc.expectedMs);
      expect(evaluated.isActive, tc.label).toBe(false);
      expect(evaluated.shouldGlowFollowed, tc.label).toBe(false);
      expect(evaluated.isEndingSoon, tc.label).toBe(false);
      expect(evaluated.shouldGlowExpiring, tc.label).toBe(false);

      expect(getActiveFollowedCampaigns([evaluated]), tc.label).toEqual([]);
      expect(getBadgeSummary([evaluated]), tc.label).toEqual({
        count: 0,
        hasExpiring: false
      });
    }
  });

  it.each(["", "not-a-date"])(
    "treats ACTIVE campaigns with invalid/unparseable endAt (%j) as active without ending-soon glow",
    (invalidEndAt) => {
      const target = campaign({
        id: `invalid-${invalidEndAt || "empty"}`,
        endAt: invalidEndAt,
        status: "ACTIVE",
        watchDrops: [drop({ isClaimed: false })]
      });

      const evaluated = evaluateCampaign(target, prefs, NOW);
      expect(evaluated.msRemaining).toBe(0);
      expect(evaluated.isActive).toBe(true);
      expect(evaluated.shouldGlowFollowed).toBe(true);
      expect(evaluated.isEndingSoon).toBe(false);
      expect(evaluated.shouldGlowExpiring).toBe(false);

      const activeFollowed = getActiveFollowedCampaigns([evaluated]);
      expect(activeFollowed.map((item) => item.campaign.id)).toEqual([target.id]);
      expect(getBadgeSummary([evaluated])).toEqual({
        count: 1,
        hasExpiring: false
      });
    }
  );
});
