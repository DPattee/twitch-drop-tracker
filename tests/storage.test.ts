import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  CAMPAIGN_CACHE_INCOGNITO_KEY,
  CAMPAIGN_CACHE_KEY,
  DEFAULT_SETTINGS,
  GAMES_META_KEY,
  GAMES_SHARD_PREFIX,
  MAX_DISPLAY_NAME_LENGTH,
  MAX_KEY_LENGTH,
  MAX_METADATA_FIELD_LENGTH,
  MAX_SHARD_BYTES,
  MAX_SYNC_TOTAL_BYTES,
  NOTIFIED_CAMPAIGNS_INCOGNITO_KEY,
  NOTIFIED_CAMPAIGNS_KEY,
  NOTIFIED_TTL_MS,
  SETTINGS_KEY,
  SyncQuotaError,
  formatStorageErrorMessage,
  getCampaignCache,
  getCampaignCacheKey,
  getGamePreferences,
  getNotifiedCampaignIds,
  getNotifiedCampaignsKey,
  getSettings,
  isIncognitoContext,
  markCampaignsNotified,
  mergeGamePreferences,
  migrateLegacySettings,
  normalizeScanInterval,
  onStorageChanged,
  packShards,
  patchExistingGamePreferences,
  removeGamePreference,
  replaceAllGamePreferences,
  resetSettings,
  saveCampaignCache,
  saveSettings,
  sanitizeGamePreference,
  setGamePreference,
  unpackShards
} from "../src/shared/storage";
import type { CampaignCache, GamePreference } from "../src/shared/types";

type ChangeListener = (
  changes: Record<string, chrome.storage.StorageChange>,
  areaName: string
) => void;

function cloneValue<T>(value: T): T {
  return value === undefined ? value : (JSON.parse(JSON.stringify(value)) as T);
}

function createMockStorageArea(
  areaName: "sync" | "local",
  listeners: Set<ChangeListener>
) {
  const store = new Map<string, unknown>();

  const area = {
    get: vi.fn(
      async (
        keys?: string | string[] | Record<string, unknown> | null
      ): Promise<Record<string, unknown>> => {
        const result: Record<string, unknown> = {};
        if (keys === undefined || keys === null) {
          for (const [k, v] of store.entries()) {
            result[k] = cloneValue(v);
          }
          return result;
        }
        if (typeof keys === "string") {
          if (store.has(keys)) {
            result[keys] = cloneValue(store.get(keys));
          }
          return result;
        }
        if (Array.isArray(keys)) {
          for (const k of keys) {
            if (store.has(k)) {
              result[k] = cloneValue(store.get(k));
            }
          }
          return result;
        }
        for (const [k, fallback] of Object.entries(keys)) {
          result[k] = store.has(k) ? cloneValue(store.get(k)) : fallback;
        }
        return result;
      }
    ),
    set: vi.fn(async (items: Record<string, unknown>): Promise<void> => {
      const changes: Record<string, chrome.storage.StorageChange> = {};
      for (const [k, v] of Object.entries(items)) {
        const oldValue = store.has(k) ? cloneValue(store.get(k)) : undefined;
        store.set(k, cloneValue(v));
        changes[k] = { oldValue, newValue: cloneValue(v) };
      }
      for (const listener of listeners) {
        listener(changes, areaName);
      }
    }),
    remove: vi.fn(async (keys: string | string[]): Promise<void> => {
      const keyList = Array.isArray(keys) ? keys : [keys];
      const changes: Record<string, chrome.storage.StorageChange> = {};
      for (const k of keyList) {
        if (store.has(k)) {
          const oldValue = cloneValue(store.get(k));
          store.delete(k);
          changes[k] = { oldValue };
        }
      }
      if (Object.keys(changes).length > 0) {
        for (const listener of listeners) {
          listener(changes, areaName);
        }
      }
    }),
    _raw: store
  };

  return area;
}

function makeSyntheticGames(count: number): GamePreference[] {
  const games: GamePreference[] = [];
  for (let i = 0; i < count; i += 1) {
    games.push({
      key: `synthetic game ${String(i).padStart(4, "0")} é`,
      displayName: `Synthetic Game #${i} — Édition Spéciale`,
      status: i % 2 === 0 ? "followed" : "ignored",
      twitchGameId: String(100000 + i),
      slug: `synthetic-game-${i}`,
      updatedAt: 1_700_000_000_000 + i
    });
  }
  return games;
}

const encoder = new TextEncoder();

describe("packShards / unpackShards", () => {
  it("packs 550+ synthetic UTF-8 games safely below 8192 bytes per item", () => {
    const games = makeSyntheticGames(550);
    const shards = packShards(games, MAX_SHARD_BYTES);

    expect(shards.length).toBeGreaterThan(10);

    for (let i = 0; i < shards.length; i += 1) {
      const key = `${GAMES_SHARD_PREFIX}${i}`;
      const serialized = JSON.stringify(shards[i]);
      const valueBytes = encoder.encode(serialized).byteLength;
      const totalItemBytes = encoder.encode(key + serialized).byteLength;

      expect(valueBytes).toBeLessThanOrEqual(MAX_SHARD_BYTES);
      expect(totalItemBytes).toBeLessThan(8192);
    }

    const roundTripped = unpackShards(shards);
    expect(Object.keys(roundTripped)).toHaveLength(550);
    expect(roundTripped[games[0].key]).toEqual(games[0]);
    expect(roundTripped[games[549].key]).toEqual(games[549]);
  });

  it("returns empty array for empty input and deduplicates by key", () => {
    expect(packShards([])).toEqual([]);

    const shards = packShards([
      {
        key: "valorant",
        displayName: "VALORANT",
        status: "ignored",
        updatedAt: 1
      },
      {
        key: "valorant",
        displayName: "VALORANT",
        status: "followed",
        updatedAt: 2
      }
    ]);

    expect(shards).toHaveLength(1);
    expect(shards[0]).toHaveLength(1);
    expect(shards[0][0].status).toBe("followed");
  });

  it("caps oversized key, displayName, slug, and twitchGameId in sanitizeGamePreference and packShards", () => {
    const oversized: GamePreference = {
      key: "k".repeat(500),
      displayName: "D".repeat(500),
      status: "followed",
      twitchGameId: "9".repeat(120),
      slug: "s".repeat(500),
      updatedAt: 1234
    };

    const sanitized = sanitizeGamePreference(oversized);
    expect(sanitized.key).toHaveLength(MAX_KEY_LENGTH);
    expect(sanitized.displayName).toHaveLength(MAX_DISPLAY_NAME_LENGTH);
    expect(sanitized.slug).toHaveLength(MAX_METADATA_FIELD_LENGTH);
    expect(sanitized.twitchGameId).toHaveLength(64);

    const shards = packShards([oversized]);
    expect(shards).toHaveLength(1);
    expect(shards[0][0].key).toHaveLength(MAX_KEY_LENGTH);
    expect(shards[0][0].displayName).toHaveLength(MAX_DISPLAY_NAME_LENGTH);
    expect(shards[0][0].slug).toHaveLength(MAX_METADATA_FIELD_LENGTH);
  });

  it("throws SyncQuotaError when a single sanitized entry exceeds maxBytes", () => {
    const entry: GamePreference = {
      key: "x".repeat(150),
      displayName: "X".repeat(150),
      status: "followed",
      updatedAt: 100
    };

    expect(() => packShards([entry], 120)).toThrow(SyncQuotaError);
  });
});

describe("chrome.storage wrapper", () => {
  let listeners: Set<ChangeListener>;
  let syncArea: ReturnType<typeof createMockStorageArea>;
  let localArea: ReturnType<typeof createMockStorageArea>;

  beforeEach(() => {
    listeners = new Set<ChangeListener>();
    syncArea = createMockStorageArea("sync", listeners);
    localArea = createMockStorageArea("local", listeners);

    vi.stubGlobal("chrome", {
      storage: {
        sync: syncArea,
        local: localArea,
        onChanged: {
          addListener: vi.fn((cb: ChangeListener) => listeners.add(cb)),
          removeListener: vi.fn((cb: ChangeListener) => listeners.delete(cb))
        }
      }
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("migrates legacy v0.1.0 settings keys into tdt_settings and removes legacy keys", async () => {
    syncArea._raw.set("enableFiltering", false);
    syncArea._raw.set("enableNotifications", true);

    const migrated = await migrateLegacySettings();
    expect(migrated).toEqual({
      enableFiltering: false,
      enableNotifications: true,
      scanIntervalMinutes: 30
    });
    expect(syncArea._raw.get(SETTINGS_KEY)).toEqual(migrated);
    expect(syncArea._raw.has("enableFiltering")).toBe(false);
    expect(syncArea._raw.has("enableNotifications")).toBe(false);
  });

  it("auto-migrates legacy settings on getSettings(), supports saveSettings() and resetSettings()", async () => {
    syncArea._raw.set("enableFiltering", false);

    const settings = await getSettings();
    expect(settings).toEqual({
      enableFiltering: false,
      enableNotifications: false,
      scanIntervalMinutes: 30
    });

    const updated = await saveSettings({ scanIntervalMinutes: 15 });
    expect(updated).toEqual({
      enableFiltering: false,
      enableNotifications: false,
      scanIntervalMinutes: 15
    });

    const reset = await resetSettings();
    expect(reset).toEqual(DEFAULT_SETTINGS);
  });

  it("writes 450 games across sync shards, cleans up stale tail shards on shrink, and handles set/merge/remove", async () => {
    const games = makeSyntheticGames(450);
    await replaceAllGamePreferences(games);

    const meta = syncArea._raw.get(GAMES_META_KEY) as {
      version: number;
      shardCount: number;
    };
    expect(meta.version).toBe(2);
    expect(meta.shardCount).toBeGreaterThan(8);

    const loaded = await getGamePreferences();
    expect(Object.keys(loaded)).toHaveLength(450);

    // Shrink down to 2 games and verify tail shards are removed
    await replaceAllGamePreferences([games[0], games[1]]);
    const shrunkMeta = syncArea._raw.get(GAMES_META_KEY) as {
      shardCount: number;
    };
    expect(shrunkMeta.shardCount).toBe(1);
    for (let i = 1; i < meta.shardCount; i += 1) {
      expect(syncArea._raw.has(`${GAMES_SHARD_PREFIX}${i}`)).toBe(false);
    }

    // Add via set, merge, and remove down to 0
    await setGamePreference({
      key: "dota 2",
      displayName: "Dota 2",
      status: "followed",
      updatedAt: 500
    });
    await mergeGamePreferences([
      {
        key: "dota 2",
        displayName: "Dota 2",
        status: "ignored",
        updatedAt: 600
      },
      {
        key: "warframe",
        displayName: "Warframe",
        status: "followed",
        updatedAt: 700
      }
    ]);

    const afterMerge = await getGamePreferences();
    expect(afterMerge["dota 2"].status).toBe("ignored");
    expect(afterMerge.warframe.status).toBe("followed");
    expect(Object.keys(afterMerge)).toHaveLength(4);

    await removeGamePreference(games[0].key);
    await removeGamePreference(games[1].key);
    await removeGamePreference("dota 2");
    await removeGamePreference("warframe");

    expect(await getGamePreferences()).toEqual({});
    expect(syncArea._raw.has(`${GAMES_SHARD_PREFIX}0`)).toBe(false);
  });

  it("throws SyncQuotaError before calling chrome.storage.sync.set when total bytes exceed MAX_SYNC_TOTAL_BYTES", async () => {
    const oversizedGames = makeSyntheticGames(550);
    await expect(
      replaceAllGamePreferences(oversizedGames)
    ).rejects.toThrow(SyncQuotaError);

    expect(syncArea.set).not.toHaveBeenCalled();
    expect(syncArea._raw.has(GAMES_META_KEY)).toBe(false);
  });

  it("serializes concurrent setGamePreference, removeGamePreference, and saveSettings without lost updates or deadlock", async () => {
    // Seed legacy v0.1.0 keys to verify writeGamePreferencesUnlocked -> readSettingsUnlocked migrates without deadlocking
    syncArea._raw.set("enableFiltering", false);
    syncArea._raw.set("enableNotifications", true);

    const originalGet = syncArea.get;
    const originalSet = syncArea.set;
    syncArea.get = vi.fn(async (keys) => {
      await new Promise((resolve) => setTimeout(resolve, 2));
      return originalGet(keys);
    });
    syncArea.set = vi.fn(async (items) => {
      await new Promise((resolve) => setTimeout(resolve, 2));
      return originalSet(items);
    });

    await replaceAllGamePreferences([
      {
        key: "to remove",
        displayName: "To Remove",
        status: "ignored",
        updatedAt: 10
      }
    ]);

    await Promise.all([
      setGamePreference({
        key: "valorant",
        displayName: "VALORANT",
        status: "followed",
        updatedAt: 100
      }),
      setGamePreference({
        key: "warframe",
        displayName: "Warframe",
        status: "followed",
        updatedAt: 101
      }),
      removeGamePreference("to remove"),
      saveSettings({ scanIntervalMinutes: 15 }),
      saveSettings({ enableNotifications: false })
    ]);

    const prefs = await getGamePreferences();
    expect(Object.keys(prefs).sort()).toEqual(["valorant", "warframe"]);
    expect(prefs["to remove"]).toBeUndefined();

    const settings = await getSettings();
    expect(settings).toEqual({
      enableFiltering: false,
      enableNotifications: false,
      scanIntervalMinutes: 15
    });
    expect(syncArea._raw.has("enableFiltering")).toBe(false);
    expect(syncArea._raw.has("enableNotifications")).toBe(false);
  });

  it("patchExistingGamePreferences updates existing entries and never resurrects games deleted while in flight", async () => {
    await replaceAllGamePreferences([
      {
        key: "valorant",
        displayName: "VALORANT",
        status: "followed",
        updatedAt: 100
      },
      {
        key: "deleted game",
        displayName: "Deleted Game",
        status: "ignored",
        updatedAt: 100
      }
    ]);

    // Simulate user deleting "deleted game" while an async GQL scan was in flight
    await removeGamePreference("deleted game");

    const updated = await patchExistingGamePreferences([
      {
        key: "valorant",
        twitchGameId: "516575",
        slug: "valorant",
        updatedAt: 200
      },
      {
        key: "deleted game",
        twitchGameId: "999999",
        slug: "deleted-game",
        updatedAt: 200
      }
    ]);

    expect(updated["deleted game"]).toBeUndefined();
    expect(updated.valorant.twitchGameId).toBe("516575");
    expect(updated.valorant.slug).toBe("valorant");

    const persisted = await getGamePreferences();
    expect(persisted["deleted game"]).toBeUndefined();
    expect(persisted.valorant.twitchGameId).toBe("516575");
  });

  it("formats quota and rate-limit storage errors cleanly for UI display", () => {
    expect(formatStorageErrorMessage(new SyncQuotaError("Custom quota"))).toBe(
      "Custom quota"
    );
    expect(
      formatStorageErrorMessage(
        new Error("MAX_WRITE_OPERATIONS_PER_MINUTE quota exceeded")
      )
    ).toContain("rate limit");
    expect(
      formatStorageErrorMessage(new Error("QUOTA_BYTES_PER_ITEM quota exceeded"))
    ).toContain("8,192");
    expect(
      formatStorageErrorMessage(
        new Error(`QUOTA_BYTES (${MAX_SYNC_TOTAL_BYTES}) exceeded`)
      )
    ).toContain("102,400");
  });

  it("replaces old key via setGamePreference when same twitchGameId is saved under a renamed key", async () => {
    await setGamePreference({
      key: "old game name",
      displayName: "Old Game Name",
      status: "ignored",
      twitchGameId: "424242",
      slug: "old-game-slug",
      updatedAt: 100
    });

    const afterRename = await setGamePreference({
      key: "new game name",
      displayName: "New Game Name",
      status: "followed",
      twitchGameId: "424242",
      updatedAt: 200
    });

    expect(afterRename["old game name"]).toBeUndefined();
    expect(afterRename["new game name"]).toEqual({
      key: "new game name",
      displayName: "New Game Name",
      status: "followed",
      twitchGameId: "424242",
      slug: "old-game-slug",
      updatedAt: 200
    });
    expect(Object.keys(await getGamePreferences())).toEqual(["new game name"]);
  });

  it("resolves mergeGamePreferences conflicts deterministically by newest updatedAt across key renames", async () => {
    await replaceAllGamePreferences([
      {
        key: "game alpha",
        displayName: "Game Alpha",
        status: "followed",
        twitchGameId: "111",
        slug: "game-alpha",
        updatedAt: 500
      },
      {
        key: "old beta",
        displayName: "Old Beta",
        status: "ignored",
        twitchGameId: "222",
        slug: "beta-slug",
        updatedAt: 500
      }
    ]);

    await mergeGamePreferences([
      // Older incoming (same key) must NOT overwrite newer local
      {
        key: "game alpha",
        displayName: "Game Alpha Stale",
        status: "ignored",
        updatedAt: 100
      },
      // Older incoming (different key, same twitchGameId) must NOT replace newer local
      {
        key: "stale beta rename",
        displayName: "Stale Beta Rename",
        status: "followed",
        twitchGameId: "222",
        updatedAt: 400
      }
    ]);

    const afterOlderMerge = await getGamePreferences();
    expect(afterOlderMerge["game alpha"].status).toBe("followed");
    expect(afterOlderMerge["old beta"].status).toBe("ignored");
    expect(afterOlderMerge["stale beta rename"]).toBeUndefined();

    // Newer incoming across key rename replaces old key and inherits missing slug
    await mergeGamePreferences([
      {
        key: "new beta",
        displayName: "New Beta",
        status: "followed",
        twitchGameId: "222",
        updatedAt: 800
      },
      // Duplicate within incoming batch: newest wins
      {
        key: "gamma v1",
        displayName: "Gamma V1",
        status: "ignored",
        twitchGameId: "333",
        updatedAt: 300
      },
      {
        key: "gamma v2",
        displayName: "Gamma V2",
        status: "followed",
        twitchGameId: "333",
        updatedAt: 900
      }
    ]);

    const afterNewerMerge = await getGamePreferences();
    expect(afterNewerMerge["old beta"]).toBeUndefined();
    expect(afterNewerMerge["new beta"]).toEqual({
      key: "new beta",
      displayName: "New Beta",
      status: "followed",
      twitchGameId: "222",
      slug: "beta-slug",
      updatedAt: 800
    });
    expect(afterNewerMerge["gamma v1"]).toBeUndefined();
    expect(afterNewerMerge["gamma v2"].status).toBe("followed");
  });

  it("patchExistingGamePreferences renames key and displayName in place and prunes duplicate stale keys for same twitchGameId", async () => {
    await replaceAllGamePreferences([
      {
        key: "legacy name",
        displayName: "Legacy Name",
        status: "followed",
        twitchGameId: "777",
        slug: "legacy-slug",
        updatedAt: 100
      },
      {
        key: "duplicate stale",
        displayName: "Duplicate Stale",
        status: "ignored",
        twitchGameId: "777",
        updatedAt: 50
      }
    ]);

    const patched = await patchExistingGamePreferences([
      {
        key: "renamed game",
        displayName: "Renamed Game",
        twitchGameId: "777",
        slug: "renamed-slug",
        updatedAt: 300
      }
    ]);

    expect(Object.keys(patched)).toEqual(["renamed game"]);
    expect(patched["renamed game"]).toEqual({
      key: "renamed game",
      displayName: "Renamed Game",
      status: "followed",
      twitchGameId: "777",
      slug: "renamed-slug",
      updatedAt: 300
    });
  });

  it("normalizes scanIntervalMinutes onto allowed selector values", () => {
    expect(normalizeScanInterval(0)).toBe(0);
    expect(normalizeScanInterval(0.001)).toBe(15);
    expect(normalizeScanInterval(20)).toBe(15);
    expect(normalizeScanInterval(25)).toBe(30);
    expect(normalizeScanInterval(120)).toBe(60);
    expect(normalizeScanInterval(-1)).toBe(30);
    expect(normalizeScanInterval(Number.NaN)).toBe(30);
    expect(normalizeScanInterval(undefined)).toBe(30);
  });

  it("stores campaign cache and notified IDs strictly in local storage and prunes notified IDs after 30 days", async () => {
    const cache: CampaignCache = {
      fetchedAt: 1_700_000_000_000,
      source: "gql",
      authState: "authenticated",
      campaigns: []
    };

    expect(await getCampaignCache()).toBeNull();
    await saveCampaignCache(cache);
    expect(await getCampaignCache()).toEqual(cache);
    expect(localArea._raw.has(CAMPAIGN_CACHE_KEY)).toBe(true);
    expect(syncArea._raw.has(CAMPAIGN_CACHE_KEY)).toBe(false);

    const baseNow = 1_700_000_000_000;
    await markCampaignsNotified(["old-campaign"], baseNow);
    await markCampaignsNotified(
      ["fresh-campaign"],
      baseNow + NOTIFIED_TTL_MS + 1000
    );

    const notified = await getNotifiedCampaignIds(
      baseNow + NOTIFIED_TTL_MS + 1000
    );
    expect(notified).toEqual({
      "fresh-campaign": baseNow + NOTIFIED_TTL_MS + 1000
    });
    expect(localArea._raw.has(NOTIFIED_CAMPAIGNS_KEY)).toBe(true);
    expect(syncArea._raw.has(NOTIFIED_CAMPAIGNS_KEY)).toBe(false);
  });

  it("retains >30-day notified entries present in activeCampaignIds while pruning inactive expired entries", async () => {
    const baseNow = 1_700_000_000_000;
    const laterNow = baseNow + NOTIFIED_TTL_MS + 1000;
    const freshTimestamp = laterNow - 500;

    localArea._raw.set(NOTIFIED_CAMPAIGNS_KEY, {
      "long-active": baseNow,
      "ended-old": baseNow,
      "fresh-campaign": freshTimestamp
    });

    const retained = await getNotifiedCampaignIds(laterNow, ["long-active"]);
    expect(retained).toEqual({
      "long-active": baseNow,
      "fresh-campaign": freshTimestamp
    });

    const updated = await markCampaignsNotified(
      ["new-campaign"],
      laterNow,
      ["long-active"]
    );
    expect(updated).toEqual({
      "long-active": baseNow,
      "fresh-campaign": freshTimestamp,
      "new-campaign": laterNow
    });
    expect(localArea._raw.get(NOTIFIED_CAMPAIGNS_KEY)).toEqual(updated);
  });

  it("isolates campaign cache and notified IDs under incognito keys when inIncognitoContext is true", async () => {
    const regularCache: CampaignCache = {
      fetchedAt: 1_700_000_000_000,
      source: "gql",
      authState: "authenticated",
      campaigns: []
    };
    const incognitoCache: CampaignCache = {
      fetchedAt: 1_700_000_100_000,
      source: "gql",
      authState: "logged_out",
      errorMessage: "Not logged in to Twitch.",
      campaigns: []
    };

    localArea._raw.set(CAMPAIGN_CACHE_KEY, regularCache);
    localArea._raw.set(NOTIFIED_CAMPAIGNS_KEY, { "regular-camp": 1_700_000_000_000 });

    vi.stubGlobal("chrome", {
      extension: { inIncognitoContext: true },
      storage: {
        sync: syncArea,
        local: localArea,
        onChanged: {
          addListener: vi.fn((cb: ChangeListener) => listeners.add(cb)),
          removeListener: vi.fn((cb: ChangeListener) => listeners.delete(cb))
        }
      }
    });

    expect(isIncognitoContext()).toBe(true);
    expect(getCampaignCacheKey()).toBe(CAMPAIGN_CACHE_INCOGNITO_KEY);
    expect(getNotifiedCampaignsKey()).toBe(NOTIFIED_CAMPAIGNS_INCOGNITO_KEY);

    // Does not read regular cache
    expect(await getCampaignCache()).toBeNull();
    expect(await getNotifiedCampaignIds(1_700_000_100_000)).toEqual({});

    // Writes strictly to incognito keys and leaves regular keys untouched
    await saveCampaignCache(incognitoCache);
    await markCampaignsNotified(["incog-camp"], 1_700_000_100_000);

    expect(await getCampaignCache()).toEqual(incognitoCache);
    expect(await getNotifiedCampaignIds(1_700_000_100_000)).toEqual({
      "incog-camp": 1_700_000_100_000
    });
    expect(localArea._raw.get(CAMPAIGN_CACHE_KEY)).toEqual(regularCache);
    expect(localArea._raw.get(CAMPAIGN_CACHE_INCOGNITO_KEY)).toEqual(incognitoCache);
    expect(localArea._raw.get(NOTIFIED_CAMPAIGNS_KEY)).toEqual({
      "regular-camp": 1_700_000_000_000
    });
    expect(localArea._raw.get(NOTIFIED_CAMPAIGNS_INCOGNITO_KEY)).toEqual({
      "incog-camp": 1_700_000_100_000
    });
  });

  it("subscribes and unsubscribes via onStorageChanged", async () => {
    const received: Array<{ area: string; keys: string[] }> = [];
    const unsubscribe = onStorageChanged((changes, areaName) => {
      received.push({ area: areaName, keys: Object.keys(changes) });
    });

    await saveSettings({ enableNotifications: true });
    unsubscribe();
    await saveSettings({ enableNotifications: false });

    expect(received).toEqual([{ area: "sync", keys: [SETTINGS_KEY] }]);
  });

  it("serializes concurrent markCampaignsNotified calls so both IDs are preserved", async () => {
    const originalGet = localArea.get;
    const originalSet = localArea.set;
    localArea.get = vi.fn(async (keys) => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      return originalGet(keys);
    });
    localArea.set = vi.fn(async (items) => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      return originalSet(items);
    });

    const now = 1_700_000_000_000;
    await Promise.all([
      markCampaignsNotified(["camp-a"], now),
      markCampaignsNotified(["camp-b"], now + 1)
    ]);

    const notified = await getNotifiedCampaignIds(now + 2);
    expect(notified).toEqual({
      "camp-a": now,
      "camp-b": now + 1
    });
  });

  it("skips unchanged shards on write, omits empty tail writes, and coalesces concurrent preference mutations", async () => {
    const games = makeSyntheticGames(60);
    await replaceAllGamePreferences(games);
    const meta = syncArea._raw.get(GAMES_META_KEY) as { shardCount: number };
    expect(meta.shardCount).toBeGreaterThanOrEqual(2);

    // Updating a game in the last shard only writes that changed shard + meta
    syncArea.set.mockClear();
    const lastGame = games[games.length - 1];
    await setGamePreference({
      ...lastGame,
      status: lastGame.status === "followed" ? "ignored" : "followed",
      updatedAt: 2_000_000_000_000
    });
    expect(syncArea.set).toHaveBeenCalledTimes(1);
    const writtenPayload = syncArea.set.mock.calls[0][0] as Record<string, unknown>;
    expect(Object.keys(writtenPayload)).toContain(GAMES_META_KEY);
    expect(Object.keys(writtenPayload).length).toBeLessThan(meta.shardCount + 1);

    // Shrinking clears tail shards in the atomic `set` (for cold-wake SW oldValue safety) and removes them
    syncArea.set.mockClear();
    syncArea.remove.mockClear();
    await replaceAllGamePreferences([games[0]]);
    const shrinkPayload = syncArea.set.mock.calls[0][0] as Record<string, unknown>;
    for (let i = 1; i < meta.shardCount; i += 1) {
      expect(shrinkPayload[`${GAMES_SHARD_PREFIX}${i}`]).toEqual([]);
    }
    expect(syncArea.remove).toHaveBeenCalledTimes(1);

    // Coalescing concurrent set/remove mutations batches into a single sync.set
    syncArea.set.mockClear();
    await Promise.all([
      setGamePreference({
        key: "game a",
        displayName: "Game A",
        status: "followed",
        updatedAt: 10
      }),
      setGamePreference({
        key: "game b",
        displayName: "Game B",
        status: "ignored",
        updatedAt: 11
      }),
      removeGamePreference(games[0].key)
    ]);
    expect(syncArea.set).toHaveBeenCalledTimes(1);
    const coalesced = await getGamePreferences();
    expect(Object.keys(coalesced).sort()).toEqual(["game a", "game b"]);
  });

  it("replaceAllGamePreferences deduplicates entries sharing the same twitchGameId", async () => {
    await replaceAllGamePreferences([
      {
        key: "old title",
        displayName: "Old Title",
        status: "ignored",
        twitchGameId: "999",
        slug: "old-slug",
        updatedAt: 100
      },
      {
        key: "new title",
        displayName: "New Title",
        status: "followed",
        twitchGameId: "999",
        updatedAt: 200
      }
    ]);

    const prefs = await getGamePreferences();
    expect(Object.keys(prefs)).toEqual(["new title"]);
    expect(prefs["new title"]).toMatchObject({
      status: "followed",
      twitchGameId: "999",
      slug: "old-slug"
    });
  });
});
