import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  GAMES_META_KEY,
  GAMES_SHARD_PREFIX,
  SETTINGS_KEY,
  getGamePreferences,
  packShards
} from "../src/shared/storage";
import type { GamePreference } from "../src/shared/types";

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

  return {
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
}

function seedGamesInSync(
  syncArea: ReturnType<typeof createMockStorageArea>,
  games: GamePreference[]
): void {
  const shards = packShards(games);
  syncArea._raw.set(GAMES_META_KEY, {
    version: 2,
    shardCount: shards.length,
    updatedAt: 1_700_000_000_000
  });
  for (let i = 0; i < shards.length; i += 1) {
    syncArea._raw.set(`${GAMES_SHARD_PREFIX}${i}`, shards[i]);
  }
}

describe("background backfillGameMetadata rename deduplication", () => {
  let listeners: Set<ChangeListener>;
  let syncArea: ReturnType<typeof createMockStorageArea>;
  let localArea: ReturnType<typeof createMockStorageArea>;

  beforeEach(() => {
    vi.resetModules();

    listeners = new Set<ChangeListener>();
    syncArea = createMockStorageArea("sync", listeners);
    localArea = createMockStorageArea("local", listeners);
    syncArea._raw.set(SETTINGS_KEY, {
      enableFiltering: true,
      enableNotifications: false,
      scanIntervalMinutes: 30
    });

    vi.stubGlobal("chrome", {
      runtime: {
        onInstalled: { addListener: vi.fn() },
        onStartup: { addListener: vi.fn() },
        onMessage: { addListener: vi.fn() },
        openOptionsPage: vi.fn()
      },
      alarms: {
        onAlarm: { addListener: vi.fn() },
        create: vi.fn(async () => undefined),
        clear: vi.fn(async () => true)
      },
      notifications: {
        onClicked: { addListener: vi.fn() },
        create: vi.fn(async () => "notif-1")
      },
      action: {
        setBadgeText: vi.fn(async () => undefined),
        setBadgeBackgroundColor: vi.fn(async () => undefined)
      },
      cookies: {
        get: vi.fn(async () => ({ value: "secret-auth-token" }))
      },
      tabs: {
        query: vi.fn(async () => []),
        update: vi.fn(async () => undefined),
        create: vi.fn(async () => undefined),
        sendMessage: vi.fn(async () => undefined)
      },
      windows: {
        update: vi.fn(async () => undefined)
      },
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

  it("renames an existing GamePreference in place when twitchGameId matches and gameName changed", async () => {
    seedGamesInSync(syncArea, [
      {
        key: "valorant",
        displayName: "VALORANT",
        status: "followed",
        twitchGameId: "516575",
        slug: "valorant",
        updatedAt: 100
      }
    ]);

    const futureEndAt = new Date(Date.now() + 72 * 60 * 60 * 1000).toISOString();
    const pastStartAt = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();

    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        const body = JSON.stringify([
          {
            data: {
              currentUser: {
                id: "u1",
                login: "viewer1",
                dropCampaigns: [
                  {
                    id: "camp-renamed",
                    name: "Season Launch Drops",
                    status: "ACTIVE",
                    startAt: pastStartAt,
                    endAt: futureEndAt,
                    game: {
                      id: "516575",
                      name: "VALORANT: Project A",
                      slug: "valorant-project-a",
                      boxArtURL: "https://example.com/box.jpg"
                    },
                    owner: { id: "o1", name: "Riot" },
                    self: { isAccountConnected: true },
                    timeBasedDrops: [
                      {
                        id: "drop-1",
                        name: "Title",
                        requiredMinutesWatched: 60,
                        benefitEdges: [],
                        self: { currentMinutesWatched: 0, isClaimed: false }
                      }
                    ],
                    eventBasedDrops: []
                  }
                ]
              }
            }
          },
          {
            data: {
              currentUser: {
                id: "u1",
                inventory: {
                  dropCampaignsInProgress: []
                }
              }
            }
          }
        ]);
        return new Response(body, {
          status: 200,
          headers: { "Content-Type": "application/json" }
        });
      })
    );

    const { runCampaignScan } = await import("../src/background/background");
    const cache = await runCampaignScan("manual");
    expect(cache.authState).toBe("authenticated");

    const prefs = await getGamePreferences();
    expect(prefs["valorant"]).toBeUndefined();
    expect(prefs["valorant project a"]).toMatchObject({
      key: "valorant project a",
      displayName: "VALORANT: Project A",
      status: "followed",
      twitchGameId: "516575",
      slug: "valorant-project-a"
    });
    expect(Object.keys(prefs)).toEqual(["valorant project a"]);

    // Verify auth-token is never persisted in sync or local storage
    const allSync = JSON.stringify(Array.from(syncArea._raw.entries()));
    const allLocal = JSON.stringify(Array.from(localArea._raw.entries()));
    expect(allSync).not.toContain("secret-auth-token");
    expect(allLocal).not.toContain("secret-auth-token");
  });
});
