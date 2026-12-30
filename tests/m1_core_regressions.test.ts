import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ENDING_SOON_MS,
  evaluateAllCampaigns,
  evaluateCampaign,
  getActiveFollowedCampaigns,
  getBadgeSummary,
  isCampaignActive
} from "../src/shared/campaignEvaluator";
import {
  matchGamePreference,
  normalizeGameKey
} from "../src/shared/normalize";
import {
  CAMPAIGN_CACHE_KEY,
  DEFAULT_SETTINGS,
  GAMES_META_KEY,
  GAMES_SHARD_PREFIX,
  MAX_DISPLAY_NAME_LENGTH,
  MAX_KEY_LENGTH,
  MAX_METADATA_FIELD_LENGTH,
  MAX_SHARD_BYTES,
  MAX_SYNC_ITEM_BYTES,
  MAX_SYNC_TOTAL_BYTES,
  NOTIFIED_TTL_MS,
  SyncQuotaError,
  dedupePreferencesByTwitchGameId,
  getCampaignCache,
  getGamePreferences,
  mergeGamePreferences,
  normalizeScanInterval,
  packShards,
  patchExistingGamePreferences,
  pruneNotifiedMap,
  removeGamePreference,
  replaceAllGamePreferences,
  sanitizeGamePreference,
  setGamePreference,
  unpackShards,
  withSyncLock
} from "../src/shared/storage";
import type {
  CampaignSnapshot,
  GamePreference,
  WatchDropStatus
} from "../src/shared/types";

type StorageGetFn = (
  keys?: string | string[] | Record<string, unknown> | null
) => Promise<Record<string, unknown>>;
type StorageSetFn = (items: Record<string, unknown>) => Promise<void>;
type StorageRemoveFn = (keys: string | string[]) => Promise<void>;

type StorageAreaMock = {
  get: ReturnType<typeof vi.fn<StorageGetFn>>;
  set: ReturnType<typeof vi.fn<StorageSetFn>>;
  remove: ReturnType<typeof vi.fn<StorageRemoveFn>>;
  _raw: Map<string, unknown>;
};

function createMockArea(): StorageAreaMock {
  const store = new Map<string, unknown>();
  return {
    get: vi.fn<StorageGetFn>(
      async (
        keys?: string | string[] | Record<string, unknown> | null
      ): Promise<Record<string, unknown>> => {
        const result: Record<string, unknown> = {};
        if (keys === undefined || keys === null) {
          for (const [k, v] of store.entries()) {
            result[k] = structuredClone(v);
          }
          return result;
        }
        if (typeof keys === "string") {
          if (store.has(keys)) {
            result[keys] = structuredClone(store.get(keys));
          }
          return result;
        }
        if (Array.isArray(keys)) {
          for (const k of keys) {
            if (store.has(k)) {
              result[k] = structuredClone(store.get(k));
            }
          }
          return result;
        }
        for (const [k, fallback] of Object.entries(keys)) {
          result[k] = store.has(k) ? structuredClone(store.get(k)) : fallback;
        }
        return result;
      }
    ),
    set: vi.fn<StorageSetFn>(async (items: Record<string, unknown>): Promise<void> => {
      for (const [k, v] of Object.entries(items)) {
        store.set(k, structuredClone(v));
      }
    }),
    remove: vi.fn<StorageRemoveFn>(async (keys: string | string[]): Promise<void> => {
      const arr = Array.isArray(keys) ? keys : [keys];
      for (const k of arr) {
        store.delete(k);
      }
    }),
    _raw: store
  };
}

function makeDrop(overrides: Partial<WatchDropStatus> = {}): WatchDropStatus {
  return {
    id: "drop-1",
    name: "Drop 1",
    requiredMinutesWatched: 60,
    currentMinutesWatched: 0,
    isClaimed: false,
    isCollected: false,
    ...overrides
  };
}

function makeCampaign(
  overrides: Partial<CampaignSnapshot> = {}
): CampaignSnapshot {
  const now = Date.UTC(2026, 11, 25, 12, 0, 0);
  return {
    id: "camp-1",
    name: "Winter Campaign",
    status: "ACTIVE",
    gameId: "gid-1",
    gameKey: "valorant",
    gameName: "VALORANT",
    gameSlug: "valorant",
    startAt: new Date(now - 24 * 3600 * 1000).toISOString(),
    endAt: new Date(now + 72 * 3600 * 1000).toISOString(),
    watchDrops: [makeDrop()],
    ignoredSubDropCount: 0,
    ...overrides
  };
}

function makePref(overrides: Partial<GamePreference> = {}): GamePreference {
  const displayName = overrides.displayName ?? "VALORANT";
  return {
    key: overrides.key ?? normalizeGameKey(displayName),
    displayName,
    status: "followed",
    updatedAt: 1_700_000_000_000,
    ...overrides
  };
}

describe("Milestone 1 Core Regressions, Design Fidelity & Resilience", () => {
  let syncArea: StorageAreaMock;
  let localArea: StorageAreaMock;

  beforeEach(() => {
    syncArea = createMockArea();
    localArea = createMockArea();
    (globalThis as unknown as { chrome: unknown }).chrome = {
      extension: { inIncognitoContext: false },
      storage: {
        sync: syncArea,
        local: localArea,
        onChanged: {
          addListener: vi.fn(),
          removeListener: vi.fn()
        }
      }
    };
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe("1. Bug-Fix Regressions", () => {
    it("preserves existing twitchGameId and slug when setGamePreference updates by key without metadata", async () => {
      await setGamePreference(
        makePref({
          key: "valorant",
          displayName: "VALORANT",
          status: "followed",
          twitchGameId: "516575",
          slug: "valorant",
          updatedAt: 1000
        })
      );

      // Update status via key-only entry (e.g. from DOM row without gameId/slug)
      const updated = await setGamePreference(
        makePref({
          key: "valorant",
          displayName: "VALORANT",
          status: "ignored",
          twitchGameId: undefined,
          slug: undefined,
          updatedAt: 2000
        })
      );

      expect(updated["valorant"]).toMatchObject({
        key: "valorant",
        status: "ignored",
        twitchGameId: "516575",
        slug: "valorant",
        updatedAt: 2000
      });

      const persisted = await getGamePreferences();
      expect(persisted["valorant"].twitchGameId).toBe("516575");
      expect(persisted["valorant"].slug).toBe("valorant");
    });

    it("enforces 21e8fd3 endAt boundaries on isCampaignActive and evaluateAllCampaigns", () => {
      const nowMs = Date.UTC(2026, 11, 25, 12, 0, 0);
      const prefs = { valorant: makePref({ twitchGameId: "gid-1" }) };

      const exactExpiry = makeCampaign({
        id: "exact-end",
        status: "ACTIVE",
        endAt: new Date(nowMs).toISOString()
      });
      const pastExpiry = makeCampaign({
        id: "past-end",
        status: "ACTIVE",
        endAt: new Date(nowMs - 1).toISOString()
      });
      const futureActive = makeCampaign({
        id: "future-end",
        status: "ACTIVE",
        endAt: new Date(nowMs + 1).toISOString()
      });
      const unparseableEnd = makeCampaign({
        id: "bad-end",
        status: "ACTIVE",
        endAt: "not-a-date"
      });
      const upcoming = makeCampaign({
        id: "upcoming",
        status: "UPCOMING",
        endAt: new Date(nowMs + 10_000).toISOString()
      });

      expect(isCampaignActive(exactExpiry, nowMs)).toBe(false);
      expect(isCampaignActive(pastExpiry, nowMs)).toBe(false);
      expect(isCampaignActive(futureActive, nowMs)).toBe(true);
      expect(isCampaignActive(unparseableEnd, nowMs)).toBe(true);
      expect(isCampaignActive(upcoming, nowMs)).toBe(false);

      const evaluated = evaluateAllCampaigns(
        [exactExpiry, pastExpiry, futureActive, unparseableEnd, upcoming],
        prefs,
        nowMs
      );
      const activeFollowed = getActiveFollowedCampaigns(evaluated);
      expect(activeFollowed.map((e) => e.campaign.id)).toEqual([
        "future-end",
        "bad-end"
      ]);

      // Past-endAt campaigns never glow or count toward badge
      expect(evaluated[0].shouldGlowFollowed).toBe(false);
      expect(evaluated[1].shouldGlowExpiring).toBe(false);
      expect(getBadgeSummary(evaluated)).toEqual({ count: 2, hasExpiring: true });
    });

    it("serializes concurrent mutations via withSyncLock and never resurrects deleted keys in patchExistingGamePreferences (c67b48d)", async () => {
      const order: string[] = [];
      const baseGet = syncArea.get;
      syncArea.get = vi.fn(async (...args) => {
        await new Promise((r) => setTimeout(r, 5));
        return baseGet(...args);
      });

      await Promise.all([
        withSyncLock(async () => {
          order.push("a-start");
          await new Promise((r) => setTimeout(r, 10));
          order.push("a-end");
        }),
        withSyncLock(async () => {
          order.push("b-start");
          order.push("b-end");
        })
      ]);
      expect(order).toEqual(["a-start", "a-end", "b-start", "b-end"]);

      await replaceAllGamePreferences([
        makePref({ key: "keep", displayName: "Keep", updatedAt: 100 }),
        makePref({ key: "delete me", displayName: "Delete Me", updatedAt: 100 })
      ]);
      await removeGamePreference("delete me");

      const patched = await patchExistingGamePreferences([
        { key: "delete me", twitchGameId: "gid-del", slug: "del-slug", updatedAt: 500 },
        { key: "keep", twitchGameId: "gid-keep", slug: "keep-slug", updatedAt: 500 }
      ]);

      expect(patched["delete me"]).toBeUndefined();
      expect(patched["keep"]).toMatchObject({
        twitchGameId: "gid-keep",
        slug: "keep-slug"
      });
    });

    it("throws SyncQuotaError at 8,192 B/item and 102,400 B total before writing (c67b48d)", async () => {
      // Single entry exceeding MAX_SHARD_BYTES / MAX_SYNC_ITEM_BYTES
      const oversized = makePref({
        key: "x".repeat(MAX_KEY_LENGTH),
        displayName: "Y".repeat(MAX_DISPLAY_NAME_LENGTH),
        slug: "z".repeat(MAX_METADATA_FIELD_LENGTH)
      });
      await expect(
        Promise.resolve().then(() => packShards([oversized], 500))
      ).rejects.toThrow(SyncQuotaError);

      // Total exceeding 102,400 bytes across shards
      const manyGames: GamePreference[] = [];
      for (let i = 0; i < 300; i += 1) {
        manyGames.push(
          makePref({
            key: `game-${String(i).padStart(3, "0")}-${"k".repeat(170)}`,
            displayName: `Game ${String(i).padStart(3, "0")} ${"D".repeat(170)}`,
            slug: `slug-${i}-${"s".repeat(170)}`,
            twitchGameId: `gid_${i}`
          })
        );
      }

      const setCallsBefore = syncArea.set.mock.calls.length;
      await expect(replaceAllGamePreferences(manyGames)).rejects.toThrow(
        SyncQuotaError
      );
      expect(syncArea.set.mock.calls.length).toBe(setCallsBefore);
    });

    it("deduplicates by twitchGameId keeping newest updatedAt & clamps scanIntervalMinutes (6d42402)", () => {
      const deduped = dedupePreferencesByTwitchGameId([
        makePref({
          key: "old name",
          displayName: "Old Name",
          status: "followed",
          twitchGameId: "gid-99",
          slug: "old-slug",
          updatedAt: 0 // e.g., imported entry with missing updatedAt -> 0
        }),
        makePref({
          key: "new name",
          displayName: "New Name",
          status: "ignored",
          twitchGameId: "gid-99",
          updatedAt: 5000
        })
      ]);

      expect(deduped).toHaveLength(1);
      expect(deduped[0]).toMatchObject({
        key: "new name",
        displayName: "New Name",
        status: "ignored",
        twitchGameId: "gid-99",
        slug: "old-slug",
        updatedAt: 5000
      });

      const cases: Array<[unknown, number]> = [
        [0, 0],
        [1, 15],
        [15, 15],
        [22, 15],
        [22.5, 30],
        [30, 30],
        [44.9, 30],
        [45, 60],
        [120, 60],
        [-5, DEFAULT_SETTINGS.scanIntervalMinutes],
        [NaN, DEFAULT_SETTINGS.scanIntervalMinutes],
        ["30", DEFAULT_SETTINGS.scanIntervalMinutes]
      ];
      for (const [input, expected] of cases) {
        expect(normalizeScanInterval(input)).toBe(expected);
      }
    });

    it("coalesces concurrent mutations, performs diff-only writes, and clears shrinking tail shards before remove (607ebe1)", async () => {
      // Seed enough games to span >= 3 shards
      const initialGames: GamePreference[] = [];
      for (let i = 0; i < 120; i += 1) {
        initialGames.push(
          makePref({
            key: `game-${String(i).padStart(3, "0")}-${"x".repeat(120)}`,
            displayName: `Game ${i} ${"X".repeat(120)}`,
            twitchGameId: `gid_${i}`,
            updatedAt: 1000 + i
          })
        );
      }
      await replaceAllGamePreferences(initialGames);
      const initialMeta = syncArea._raw.get(GAMES_META_KEY) as {
        shardCount: number;
      };
      expect(initialMeta.shardCount).toBeGreaterThanOrEqual(3);

      // Coalesced batch of 5 mutations should flush in a single sync.set
      syncArea.set.mockClear();
      await Promise.all([
        setGamePreference(
          makePref({ key: "batch-1", displayName: "Batch 1", updatedAt: 2001 })
        ),
        setGamePreference(
          makePref({ key: "batch-2", displayName: "Batch 2", updatedAt: 2002 })
        ),
        setGamePreference(
          makePref({ key: "batch-3", displayName: "Batch 3", updatedAt: 2003 })
        )
      ]);
      expect(syncArea.set).toHaveBeenCalledTimes(1);

      // Modifying only shard 0 (a key starting with "aaa") should NOT rewrite untouched shards
      const setPayload = syncArea.set.mock.calls[0][0] as Record<
        string,
        unknown
      >;
      expect(`${GAMES_SHARD_PREFIX}0` in setPayload).toBe(true);
      expect(`${GAMES_SHARD_PREFIX}1` in setPayload).toBe(false);

      // Shrinking back to 1 entry must clear tail shards to [] in `set` BEFORE `remove`
      syncArea.set.mockClear();
      syncArea.remove.mockClear();
      await replaceAllGamePreferences([
        makePref({ key: "solo", displayName: "Solo", updatedAt: 3000 })
      ]);

      expect(syncArea.set).toHaveBeenCalledTimes(1);
      const shrinkSetPayload = syncArea.set.mock.calls[0][0] as Record<
        string,
        unknown
      >;
      for (let i = 1; i < initialMeta.shardCount; i += 1) {
        expect(shrinkSetPayload[`${GAMES_SHARD_PREFIX}${i}`]).toEqual([]);
      }
      expect(syncArea.remove).toHaveBeenCalledTimes(1);
      const removedKeys = syncArea.remove.mock.calls[0][0] as string[];
      expect(removedKeys.length).toBe(initialMeta.shardCount - 1);
    });

    it("retains active long-running campaigns past 30-day TTL in pruneNotifiedMap (d78549d)", () => {
      const nowMs = Date.UTC(2026, 11, 25, 12, 0, 0);
      const raw = {
        "expired-old": nowMs - NOTIFIED_TTL_MS - 1000,
        "active-old": nowMs - NOTIFIED_TTL_MS - 5 * 24 * 3600 * 1000,
        "recent-inactive": nowMs - 1000,
        "bad-value": "not-a-number"
      };

      const pruned = pruneNotifiedMap(raw, nowMs, ["active-old"]);
      expect(pruned).toEqual({
        "active-old": raw["active-old"],
        "recent-inactive": raw["recent-inactive"]
      });
    });
  });

  describe("2. Design Fidelity (REQ-07, REQ-08, REQ-09)", () => {
    it("treats zero watch-drop campaigns (sub-only) as strictly neutral (REQ-08)", () => {
      const prefs = { valorant: makePref({ twitchGameId: "gid-1" }) };
      const subOnly = makeCampaign({
        watchDrops: [],
        ignoredSubDropCount: 3
      });

      const ev = evaluateCampaign(subOnly, prefs);
      expect(ev.totalWatchDrops).toBe(0);
      expect(ev.hasUncollected).toBe(false);
      expect(ev.allCollected).toBe(false);
      expect(ev.shouldDim).toBe(false);
      expect(ev.shouldGlowFollowed).toBe(false);
      expect(ev.shouldGlowExpiring).toBe(false);
      expect(getBadgeSummary([ev])).toEqual({ count: 0, hasExpiring: false });
    });

    it("distinguishes Claimed (dimmed) vs Ready-to-claim (undimmed, glow suppressed) vs partial ready-to-claim (REQ-08)", () => {
      const prefs = { valorant: makePref({ twitchGameId: "gid-1" }) };
      const nowMs = Date.UTC(2026, 11, 25, 12, 0, 0);
      const soonEnd = new Date(nowMs + 6 * 3600 * 1000).toISOString();

      const allClaimed = makeCampaign({
        id: "claimed",
        endAt: soonEnd,
        watchDrops: [
          makeDrop({
            requiredMinutesWatched: 60,
            currentMinutesWatched: 60,
            isClaimed: true,
            isCollected: true
          })
        ]
      });

      const allEarnedUnclaimed = makeCampaign({
        id: "ready",
        endAt: soonEnd,
        watchDrops: [
          makeDrop({
            requiredMinutesWatched: 60,
            currentMinutesWatched: 60,
            isClaimed: false,
            isCollected: true
          })
        ]
      });

      const partialEarned = makeCampaign({
        id: "partial",
        endAt: soonEnd,
        watchDrops: [
          makeDrop({
            id: "d1",
            requiredMinutesWatched: 60,
            currentMinutesWatched: 60,
            isClaimed: false,
            isCollected: true
          }),
          makeDrop({
            id: "d2",
            requiredMinutesWatched: 120,
            currentMinutesWatched: 20,
            isClaimed: false,
            isCollected: false
          })
        ]
      });

      const evClaimed = evaluateCampaign(allClaimed, prefs, nowMs);
      expect(evClaimed.allCollected).toBe(true);
      expect(evClaimed.unclaimedEarnedWatchDrops).toBe(0);
      expect(evClaimed.shouldDim).toBe(true);
      expect(evClaimed.shouldGlowFollowed).toBe(false);
      expect(evClaimed.shouldGlowExpiring).toBe(false);

      const evReady = evaluateCampaign(allEarnedUnclaimed, prefs, nowMs);
      expect(evReady.allCollected).toBe(true);
      expect(evReady.unclaimedEarnedWatchDrops).toBe(1);
      expect(evReady.shouldDim).toBe(false);
      expect(evReady.shouldGlowFollowed).toBe(false);
      expect(evReady.shouldGlowExpiring).toBe(false);

      const evPartial = evaluateCampaign(partialEarned, prefs, nowMs);
      expect(evPartial.allCollected).toBe(false);
      expect(evPartial.hasUncollected).toBe(true);
      expect(evPartial.unclaimedEarnedWatchDrops).toBe(1);
      expect(evPartial.shouldDim).toBe(false);
      expect(evPartial.shouldGlowFollowed).toBe(true);
      expect(evPartial.shouldGlowExpiring).toBe(true);
    });

    it.each([
      { offsetMs: 1, expectedEndingSoon: true, expectedActive: true },
      { offsetMs: ENDING_SOON_MS, expectedEndingSoon: true, expectedActive: true },
      { offsetMs: ENDING_SOON_MS + 1, expectedEndingSoon: false, expectedActive: true },
      { offsetMs: 0, expectedEndingSoon: false, expectedActive: false },
      { offsetMs: -1000, expectedEndingSoon: false, expectedActive: false }
    ])(
      "enforces exact 48h ENDING_SOON_MS boundary for offsetMs=$offsetMs (REQ-07, REQ-09)",
      ({ offsetMs, expectedEndingSoon, expectedActive }) => {
        const nowMs = Date.UTC(2026, 11, 25, 12, 0, 0);
        const prefs = { valorant: makePref({ twitchGameId: "gid-1" }) };
        const camp = makeCampaign({
          endAt: new Date(nowMs + offsetMs).toISOString(),
          watchDrops: [makeDrop({ requiredMinutesWatched: 60, currentMinutesWatched: 0 })]
        });

        const ev = evaluateCampaign(camp, prefs, nowMs);
        expect(ev.isActive).toBe(expectedActive);
        expect(ev.isEndingSoon).toBe(expectedEndingSoon);
        expect(ev.shouldGlowExpiring).toBe(expectedEndingSoon);
        expect(ev.shouldGlowFollowed).toBe(expectedActive);

        const badge = getBadgeSummary([ev]);
        expect(badge).toEqual({
          count: expectedActive ? 1 : 0,
          hasExpiring: expectedEndingSoon
        });
      }
    );

    it("summarizes badge count & amber vs purple state across mixed campaigns", () => {
      const nowMs = Date.UTC(2026, 11, 25, 12, 0, 0);
      const prefs = {
        followed1: makePref({ key: "followed1", displayName: "Followed 1", twitchGameId: "g1" }),
        ignored1: makePref({
          key: "ignored1",
          displayName: "Ignored 1",
          status: "ignored",
          twitchGameId: "g2"
        })
      };

      const longFollowed = makeCampaign({
        id: "c1",
        gameId: "g1",
        gameName: "Followed 1",
        endAt: new Date(nowMs + 96 * 3600 * 1000).toISOString()
      });
      const expiringIgnored = makeCampaign({
        id: "c2",
        gameId: "g2",
        gameName: "Ignored 1",
        endAt: new Date(nowMs + 2 * 3600 * 1000).toISOString()
      });
      const expiringNeutral = makeCampaign({
        id: "c3",
        gameId: "g3",
        gameName: "Neutral",
        endAt: new Date(nowMs + 2 * 3600 * 1000).toISOString()
      });

      const evaluated = evaluateAllCampaigns(
        [longFollowed, expiringIgnored, expiringNeutral],
        prefs,
        nowMs
      );
      // Purple badge (count 1, hasExpiring false) because expiring campaigns are ignored/neutral
      expect(getBadgeSummary(evaluated)).toEqual({ count: 1, hasExpiring: false });
    });
  });

  describe("3. Edge-Case & Corruption Resilience", () => {
    it("safely recovers or rejects corrupted CampaignCache entries in getCampaignCache()", async () => {
      // Non-object / invalid authState returns null
      localArea._raw.set(CAMPAIGN_CACHE_KEY, "corrupted-string");
      expect(await getCampaignCache()).toBeNull();

      localArea._raw.set(CAMPAIGN_CACHE_KEY, {
        fetchedAt: 1000,
        source: "gql",
        authState: "hacked_state",
        campaigns: []
      });
      expect(await getCampaignCache()).toBeNull();

      // Partially corrupted cache is safely normalized
      localArea._raw.set(CAMPAIGN_CACHE_KEY, {
        fetchedAt: Number.NaN,
        source: "bogus",
        authState: "authenticated",
        campaigns: [
          null,
          { noId: true },
          {
            id: "valid-no-drops",
            name: "Valid",
            status: "ACTIVE",
            gameId: "g1",
            gameKey: "g1",
            gameName: "G1",
            startAt: "",
            endAt: "",
            watchDrops: "not-an-array",
            ignoredSubDropCount: 0
          }
        ]
      });

      const recovered = await getCampaignCache();
      expect(recovered).not.toBeNull();
      expect(recovered?.fetchedAt).toBe(0);
      expect(recovered?.source).toBe("gql");
      expect(recovered?.campaigns).toHaveLength(1);
      expect(recovered?.campaigns[0].id).toBe("valid-no-drops");
      expect(recovered?.campaigns[0].watchDrops).toEqual([]);
    });

    it("tolerates corrupted GamesMeta and non-array/malformed shard values without crashing", async () => {
      // Negative / NaN shardCount -> returns {}
      syncArea._raw.set(GAMES_META_KEY, { version: 2, shardCount: -5 });
      expect(await getGamePreferences()).toEqual({});

      syncArea._raw.set(GAMES_META_KEY, { version: 2, shardCount: Number.NaN });
      expect(await getGamePreferences()).toEqual({});

      // Huge shardCount (e.g. 999999) + sparse valid shard + corrupted entries
      syncArea._raw.set(GAMES_META_KEY, {
        version: 2,
        shardCount: 999_999,
        updatedAt: 1234
      });
      syncArea._raw.set(`${GAMES_SHARD_PREFIX}0`, "not-an-array");
      syncArea._raw.set(`${GAMES_SHARD_PREFIX}1`, [
        null,
        { key: "", status: "followed" },
        { key: "bad-status", displayName: "Bad", status: "unknown" },
        {
          key: "valid game",
          displayName: "Valid Game",
          status: "followed",
          updatedAt: 500
        }
      ]);

      const prefs = await getGamePreferences();
      expect(Object.keys(prefs)).toEqual(["valid game"]);
      expect(prefs["valid game"].displayName).toBe("Valid Game");
    });

    it("keeps multi-byte UTF-8 emoji/CJK shards strictly <= MAX_SHARD_BYTES and < MAX_SYNC_ITEM_BYTES", () => {
      const encoder = new TextEncoder();
      const entries: GamePreference[] = [];
      for (let i = 0; i < 80; i += 1) {
        const title = `🎮 日本語ゲームタイトルテスト ${String(i).padStart(2, "0")} ✨🔥`;
        entries.push(
          makePref({
            key: normalizeGameKey(title),
            displayName: title,
            slug: `jp-game-${i}`,
            twitchGameId: `gid_jp_${i}`,
            updatedAt: 1000 + i
          })
        );
      }

      const shards = packShards(entries, MAX_SHARD_BYTES);
      expect(shards.length).toBeGreaterThan(1);

      for (let i = 0; i < shards.length; i += 1) {
        const keyBytes = encoder.encode(`${GAMES_SHARD_PREFIX}${i}`).byteLength;
        const valBytes = encoder.encode(JSON.stringify(shards[i])).byteLength;
        expect(valBytes).toBeLessThanOrEqual(MAX_SHARD_BYTES);
        expect(keyBytes + valBytes).toBeLessThan(MAX_SYNC_ITEM_BYTES);
      }

      const unpacked = unpackShards(shards);
      expect(Object.keys(unpacked)).toHaveLength(entries.length);
      for (const entry of entries) {
        expect(unpacked[entry.key]).toEqual(entry);
      }
    });

    it("invalidates WeakMap PreferenceIndex when prefs object is mutated in place", () => {
      const prefs: Record<string, GamePreference> = {
        valorant: makePref({
          key: "valorant",
          displayName: "VALORANT",
          status: "followed",
          twitchGameId: "gid-1"
        })
      };
      const camp = makeCampaign({ gameId: "gid-1", gameName: "VALORANT" });

      expect(matchGamePreference({ id: "gid-1", name: "VALORANT" }, prefs)?.status).toBe(
        "followed"
      );

      // Mutate entry property in place
      prefs.valorant.status = "ignored";
      expect(evaluateAllCampaigns([camp], prefs)[0].preference).toBe("ignored");

      // Replace entry reference in place
      prefs.valorant = makePref({
        key: "valorant",
        displayName: "VALORANT",
        status: "followed",
        twitchGameId: "gid-2"
      });
      expect(matchGamePreference({ id: "gid-2", name: "VALORANT" }, prefs)?.status).toBe(
        "followed"
      );

      // Add & delete keys in place
      prefs.cs2 = makePref({
        key: "cs2",
        displayName: "Counter-Strike 2",
        status: "ignored",
        twitchGameId: "gid-cs2"
      });
      expect(
        matchGamePreference({ id: "gid-cs2", name: "Counter-Strike 2" }, prefs)?.status
      ).toBe("ignored");

      delete prefs.cs2;
      expect(
        matchGamePreference({ id: "gid-cs2", name: "Counter-Strike 2" }, prefs)
      ).toBeUndefined();
    });

    it("enforces sanitizeGamePreference length bounds and rejects empty keys during pack/dedupe", () => {
      const sanitized = sanitizeGamePreference({
        key: `  ${"k".repeat(250)}  `,
        displayName: `  ${"d".repeat(250)}  `,
        status: "followed",
        twitchGameId: `  ${"g".repeat(100)}  `,
        slug: `  ${"s".repeat(250)}  `,
        updatedAt: Number.NaN
      });

      expect(sanitized.key.length).toBe(MAX_KEY_LENGTH);
      expect(sanitized.displayName.length).toBe(MAX_DISPLAY_NAME_LENGTH);
      expect(sanitized.twitchGameId?.length).toBe(64);
      expect(sanitized.slug?.length).toBe(MAX_METADATA_FIELD_LENGTH);
      expect(Number.isFinite(sanitized.updatedAt)).toBe(true);

      const emptyKey = sanitizeGamePreference({
        key: "   ",
        displayName: "   ",
        status: "ignored",
        updatedAt: 100
      });
      expect(emptyKey.key).toBe("");
      expect(packShards([emptyKey])).toEqual([]);
      expect(dedupePreferencesByTwitchGameId([emptyKey])).toEqual([]);
    });
  });
});
