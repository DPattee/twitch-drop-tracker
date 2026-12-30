import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  CAMPAIGN_CACHE_KEY,
  GAMES_META_KEY,
  GAMES_SHARD_PREFIX,
  SETTINGS_KEY,
  getGamePreferences,
  packShards,
  setGamePreference
} from "../src/shared/storage";
import type { RuntimeRequest } from "../src/shared/messages";
import type { CampaignCache, CampaignSnapshot, GamePreference } from "../src/shared/types";

type StorageChangeListener = (
  changes: Record<string, chrome.storage.StorageChange>,
  areaName: string
) => void;
type CookieChangeListener = (changeInfo: chrome.cookies.CookieChangeInfo) => void;

function cloneValue<T>(value: T): T {
  return value === undefined ? value : (JSON.parse(JSON.stringify(value)) as T);
}

function createMockStorageArea(
  areaName: "sync" | "local",
  listeners: Set<StorageChangeListener>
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

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" }
  });
}

function makeStage1SuccessPayload(campaignId: string, gameName: string) {
  return [
    {
      data: {
        currentUser: {
          id: "u-1",
          login: "viewer_login",
          dropCampaigns: [
            {
              id: campaignId,
              name: `${gameName} Drops`,
              status: "ACTIVE",
              startAt: "2026-12-20T00:00:00.000Z",
              endAt: "2026-12-30T00:00:00.000Z",
              game: {
                id: `game-${campaignId}`,
                name: gameName,
                slug: gameName.toLowerCase().replace(/\s+/g, "-")
              },
              timeBasedDrops: [
                {
                  id: `drop-${campaignId}`,
                  name: "Reward",
                  requiredMinutesWatched: 60,
                  self: { currentMinutesWatched: 0, isClaimed: false }
                }
              ]
            }
          ]
        }
      }
    },
    {
      data: {
        currentUser: {
          id: "u-1",
          inventory: {
            dropCampaignsInProgress: [],
            gameEventDrops: []
          }
        }
      }
    }
  ];
}

function makeAuthCookie(
  overrides: Partial<chrome.cookies.Cookie> = {}
): chrome.cookies.Cookie {
  return {
    name: "auth-token",
    value: "super-secret-twitch-auth-token-value",
    domain: ".twitch.tv",
    hostOnly: false,
    path: "/",
    secure: true,
    httpOnly: false,
    sameSite: "unspecified",
    session: false,
    storeId: "0",
    ...overrides
  };
}

describe("background backfillGameMetadata rename deduplication", () => {
  let listeners: Set<StorageChangeListener>;
  let syncArea: ReturnType<typeof createMockStorageArea>;
  let localArea: ReturnType<typeof createMockStorageArea>;

  beforeEach(() => {
    vi.resetModules();

    listeners = new Set<StorageChangeListener>();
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
        get: vi.fn(async () => ({ value: "secret-auth-token" })),
        onChanged: { addListener: vi.fn() }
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
          addListener: vi.fn((cb: StorageChangeListener) => listeners.add(cb)),
          removeListener: vi.fn((cb: StorageChangeListener) =>
            listeners.delete(cb)
          )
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

describe("background service worker", () => {
  let storageListeners: Set<StorageChangeListener>;
  let cookieListeners: Set<CookieChangeListener>;
  let syncArea: ReturnType<typeof createMockStorageArea>;
  let localArea: ReturnType<typeof createMockStorageArea>;
  let currentToken: string | null;
  let mockTabsQuery: ReturnType<typeof vi.fn>;
  let mockTabsSendMessage: ReturnType<typeof vi.fn>;
  let mockSetBadgeText: ReturnType<typeof vi.fn>;
  let mockSetBadgeBg: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.resetModules();

    storageListeners = new Set<StorageChangeListener>();
    cookieListeners = new Set<CookieChangeListener>();
    syncArea = createMockStorageArea("sync", storageListeners);
    localArea = createMockStorageArea("local", storageListeners);
    currentToken = "super-secret-twitch-auth-token-value";

    mockTabsQuery = vi.fn(async () => [{ id: 101 }]);
    mockTabsSendMessage = vi.fn(async () => ({ ok: true }));
    mockSetBadgeText = vi.fn(async () => undefined);
    mockSetBadgeBg = vi.fn(async () => undefined);

    vi.stubGlobal("chrome", {
      runtime: {
        onInstalled: { addListener: vi.fn() },
        onStartup: { addListener: vi.fn() },
        onMessage: { addListener: vi.fn() },
        openOptionsPage: vi.fn()
      },
      alarms: {
        get: vi.fn(async () => undefined),
        create: vi.fn(async () => undefined),
        clear: vi.fn(async () => true),
        onAlarm: { addListener: vi.fn() }
      },
      action: {
        setBadgeText: mockSetBadgeText,
        setBadgeBackgroundColor: mockSetBadgeBg
      },
      notifications: {
        create: vi.fn(async () => "notif-1"),
        clear: vi.fn(async () => true),
        onClicked: { addListener: vi.fn() }
      },
      cookies: {
        get: vi.fn(async () =>
          currentToken ? { value: currentToken } : null
        ),
        onChanged: {
          addListener: vi.fn((cb: CookieChangeListener) =>
            cookieListeners.add(cb)
          )
        }
      },
      tabs: {
        query: mockTabsQuery,
        sendMessage: mockTabsSendMessage,
        update: vi.fn(async () => undefined),
        create: vi.fn(async () => ({ id: 202 }))
      },
      windows: {
        update: vi.fn(async () => undefined)
      },
      storage: {
        sync: syncArea,
        local: localArea,
        onChanged: {
          addListener: vi.fn((cb: StorageChangeListener) =>
            storageListeners.add(cb)
          ),
          removeListener: vi.fn((cb: StorageChangeListener) =>
            storageListeners.delete(cb)
          )
        }
      }
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("deduplicates concurrent runCampaignScan calls via inFlightScan", async () => {
    let resolveFetch!: (res: Response) => void;
    const deferredFetch = vi.fn<typeof fetch>(
      () =>
        new Promise<Response>((resolve) => {
          resolveFetch = resolve;
        })
    );
    vi.stubGlobal("fetch", deferredFetch);

    const { runCampaignScan } = await import("../src/background/background");

    const p1 = runCampaignScan("manual");
    const p2 = runCampaignScan("alarm");

    expect(p1).toBe(p2);

    await vi.waitFor(() => {
      expect(deferredFetch).toHaveBeenCalledTimes(1);
    });

    resolveFetch(jsonResponse(makeStage1SuccessPayload("camp-1", "VALORANT")));
    const [r1, r2] = await Promise.all([p1, p2]);

    expect(r1).toEqual(r2);
    expect(r1.authState).toBe("authenticated");
    expect(r1.campaigns).toHaveLength(1);

    // Subsequent call after completion starts a fresh scan
    const p3 = runCampaignScan("manual");
    expect(p3).not.toBe(p1);
    await vi.waitFor(() => {
      expect(deferredFetch).toHaveBeenCalledTimes(2);
    });
    resolveFetch(jsonResponse(makeStage1SuccessPayload("camp-2", "Rust")));
    const r3 = await p3;
    expect(r3.campaigns[0].id).toBe("camp-2");
  });

  it("preserves prior successful fetchedAt and campaigns on error while setting lastAttemptedAt and lastErrorAt", async () => {
    const priorFetchedAt = 1_700_000_000_000;
    const priorCache: CampaignCache = {
      fetchedAt: priorFetchedAt,
      lastAttemptedAt: priorFetchedAt,
      source: "gql",
      authState: "authenticated",
      campaigns: [
        {
          id: "camp-prior",
          name: "Prior Campaign",
          status: "ACTIVE",
          gameId: "g-1",
          gameKey: "valorant",
          gameName: "VALORANT",
          startAt: "2026-12-20T00:00:00.000Z",
          endAt: "2026-12-30T00:00:00.000Z",
          watchDrops: [],
          ignoredSubDropCount: 0
        }
      ]
    };
    localArea._raw.set(CAMPAIGN_CACHE_KEY, priorCache);

    // HTTP 400 triggers immediate non-retryable TwitchGqlError(..., "error")
    const failingFetch = vi
      .fn<typeof fetch>()
      .mockResolvedValue(new Response("bad request", { status: 400 }));
    vi.stubGlobal("fetch", failingFetch);

    const { runCampaignScan } = await import("../src/background/background");
    const beforeMs = Date.now();
    const result = await runCampaignScan("manual");
    const afterMs = Date.now();

    expect(result.authState).toBe("error");
    expect(result.fetchedAt).toBe(priorFetchedAt);
    expect(result.campaigns).toEqual(priorCache.campaigns);
    expect(result.lastAttemptedAt).toBeGreaterThanOrEqual(beforeMs);
    expect(result.lastAttemptedAt).toBeLessThanOrEqual(afterMs);
    expect(result.lastErrorAt).toBeGreaterThanOrEqual(beforeMs);
    expect(result.lastErrorAt).toBeLessThanOrEqual(afterMs);
    expect(result.errorMessage).toContain("HTTP 400");

    const stored = localArea._raw.get(CAMPAIGN_CACHE_KEY) as CampaignCache;
    expect(stored.fetchedAt).toBe(priorFetchedAt);
    expect(stored.lastErrorAt).toBe(result.lastErrorAt);
  });

  it("handles chrome.cookies.onChanged for auth-token on logout, overwrite, and account switch without logging or persisting the token", async () => {
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const infoSpy = vi.spyOn(console, "info").mockImplementation(() => {});
    const debugSpy = vi.spyOn(console, "debug").mockImplementation(() => {});

    const existingCache: CampaignCache = {
      fetchedAt: 1_700_000_000_000,
      source: "gql",
      authState: "authenticated",
      campaigns: [
        {
          id: "camp-old",
          name: "Old Account Drops",
          status: "ACTIVE",
          gameId: "g-old",
          gameKey: "rust",
          gameName: "Rust",
          startAt: "2026-12-20T00:00:00.000Z",
          endAt: "2026-12-30T00:00:00.000Z",
          watchDrops: [],
          ignoredSubDropCount: 0
        }
      ]
    };
    localArea._raw.set(CAMPAIGN_CACHE_KEY, existingCache);

    const switchFetch = vi
      .fn<typeof fetch>()
      .mockResolvedValue(
        jsonResponse(makeStage1SuccessPayload("camp-new-acct", "Apex Legends"))
      );
    vi.stubGlobal("fetch", switchFetch);

    await import("../src/background/background");
    expect(cookieListeners.size).toBe(1);
    const [onCookieChanged] = Array.from(cookieListeners);

    // 1. Ignores unrelated cookie names and non-twitch.tv domains
    onCookieChanged({
      removed: true,
      cause: "explicit",
      cookie: makeAuthCookie({ name: "other-cookie" })
    });
    onCookieChanged({
      removed: true,
      cause: "explicit",
      cookie: makeAuthCookie({ domain: ".example.com" })
    });
    expect(localArea._raw.get(CAMPAIGN_CACHE_KEY)).toEqual(existingCache);

    // 2. Ignores transient overwrite removal
    onCookieChanged({
      removed: true,
      cause: "overwrite",
      cookie: makeAuthCookie()
    });
    expect(localArea._raw.get(CAMPAIGN_CACHE_KEY)).toEqual(existingCache);

    // 3. Explicit logout invalidates cache and clears badge
    onCookieChanged({
      removed: true,
      cause: "explicit",
      cookie: makeAuthCookie()
    });

    await vi.waitFor(() => {
      const cache = localArea._raw.get(CAMPAIGN_CACHE_KEY) as CampaignCache;
      expect(cache.authState).toBe("logged_out");
      expect(cache.campaigns).toEqual([]);
      expect(cache.fetchedAt).toBe(0);
      expect(mockSetBadgeText).toHaveBeenCalledWith({ text: "" });
      expect(mockTabsSendMessage).toHaveBeenCalledWith(
        101,
        expect.objectContaining({ type: "CAMPAIGN_DATA_UPDATED" })
      );
    });

    // 4. Account switch (removed: false) invalidates and refreshes for new account
    const newToken = "new-account-secret-token-xyz";
    currentToken = newToken;
    onCookieChanged({
      removed: false,
      cause: "explicit",
      cookie: makeAuthCookie({ value: newToken })
    });

    await vi.waitFor(() => {
      const cache = localArea._raw.get(CAMPAIGN_CACHE_KEY) as CampaignCache;
      expect(cache.authState).toBe("authenticated");
      expect(cache.campaigns).toHaveLength(1);
      expect(cache.campaigns[0].id).toBe("camp-new-acct");
    });

    // Ensure auth-token value is never logged or persisted in storage
    const allConsoleCalls = [
      ...logSpy.mock.calls,
      ...warnSpy.mock.calls,
      ...errorSpy.mock.calls,
      ...infoSpy.mock.calls,
      ...debugSpy.mock.calls
    ]
      .flat()
      .map(String)
      .join("\n");

    expect(allConsoleCalls).not.toContain(
      "super-secret-twitch-auth-token-value"
    );
    expect(allConsoleCalls).not.toContain(newToken);

    const serializedStorage = JSON.stringify({
      local: Array.from(localArea._raw.entries()),
      sync: Array.from(syncArea._raw.entries())
    });
    expect(serializedStorage).not.toContain(
      "super-secret-twitch-auth-token-value"
    );
    expect(serializedStorage).not.toContain(newToken);
  });

  it("does not overwrite logged_out cache, restore badge, or notify when logout happens during post-fetch scan persistence", async () => {
    syncArea._raw.set(SETTINGS_KEY, {
      enableFiltering: true,
      enableNotifications: true,
      scanIntervalMinutes: 30
    });
    await setGamePreference({
      key: "rust",
      displayName: "Rust",
      status: "followed",
      updatedAt: 100
    });

    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>().mockResolvedValue(
        jsonResponse(makeStage1SuccessPayload("camp-race", "Rust"))
      )
    );

    const { handleAuthCookieChanged, runCampaignScan } = await import(
      "../src/background/background"
    );

    // Pause scan's first chrome.storage.local.set (saveCampaignCache) so logout runs mid-write
    const origLocalSet = localArea.set;
    let firstLocalSet = true;
    let releaseFirstLocalSet!: () => void;
    localArea.set = vi.fn(async (items: Record<string, unknown>) => {
      if (firstLocalSet) {
        firstLocalSet = false;
        await new Promise<void>((resolve) => {
          releaseFirstLocalSet = resolve;
        });
      }
      return origLocalSet(items);
    });

    const scanPromise = runCampaignScan("manual");
    await vi.waitFor(() => {
      expect(releaseFirstLocalSet).toBeDefined();
    });

    const logoutPromise = handleAuthCookieChanged({
      removed: true,
      cause: "explicit",
      cookie: makeAuthCookie()
    });

    await logoutPromise;
    releaseFirstLocalSet();
    await scanPromise;

    const storedCache = localArea._raw.get(CAMPAIGN_CACHE_KEY) as CampaignCache;
    expect(storedCache.authState).toBe("logged_out");
    expect(storedCache.campaigns).toEqual([]);
    expect(mockSetBadgeText.mock.calls.at(-1)?.[0]).toEqual({ text: "" });
    expect(chrome.notifications.create).not.toHaveBeenCalled();
  });
});

type MessageListener = (
  message: RuntimeRequest,
  sender: chrome.runtime.MessageSender,
  sendResponse: (response?: unknown) => void
) => boolean | void;

interface MockChromeHarness {
  tabsCreate: ReturnType<typeof vi.fn>;
  tabsQuery: ReturnType<typeof vi.fn>;
  tabsUpdate: ReturnType<typeof vi.fn>;
  tabsSendMessage: ReturnType<typeof vi.fn>;
  windowsUpdate: ReturnType<typeof vi.fn>;
  invokeMessage: (message: RuntimeRequest) => Promise<unknown>;
}

function installChromeMock(
  existingTabs: Array<Partial<chrome.tabs.Tab>> = []
): MockChromeHarness {
  const localStore = new Map<string, unknown>();
  const syncStore = new Map<string, unknown>();
  const messageListeners: MessageListener[] = [];

  const tabsCreate = vi.fn(async (props: chrome.tabs.CreateProperties) => ({
    id: 99,
    url: props.url
  }));
  const tabsQuery = vi.fn(async () => existingTabs);
  const tabsUpdate = vi.fn(async () => ({}));
  const tabsSendMessage = vi.fn(async () => ({ ok: true }));
  const windowsUpdate = vi.fn(async () => ({}));

  const makeArea = (store: Map<string, unknown>) => ({
    get: vi.fn(async (keys?: string | string[] | null) => {
      const out: Record<string, unknown> = {};
      if (typeof keys === "string") {
        if (store.has(keys)) out[keys] = store.get(keys);
      } else if (Array.isArray(keys)) {
        for (const key of keys) {
          if (store.has(key)) out[key] = store.get(key);
        }
      } else {
        for (const [key, val] of store.entries()) {
          out[key] = val;
        }
      }
      return out;
    }),
    set: vi.fn(async (items: Record<string, unknown>) => {
      for (const [key, val] of Object.entries(items)) {
        store.set(key, val);
      }
    }),
    remove: vi.fn(async (keys: string | string[]) => {
      const list = Array.isArray(keys) ? keys : [keys];
      for (const key of list) {
        store.delete(key);
      }
    })
  });

  vi.stubGlobal("chrome", {
    runtime: {
      onInstalled: { addListener: vi.fn() },
      onStartup: { addListener: vi.fn() },
      onMessage: {
        addListener: vi.fn((cb: MessageListener) => {
          messageListeners.push(cb);
        })
      },
      openOptionsPage: vi.fn()
    },
    alarms: {
      onAlarm: { addListener: vi.fn() },
      get: vi.fn(async () => undefined),
      create: vi.fn(async () => {}),
      clear: vi.fn(async () => true)
    },
    notifications: {
      onClicked: { addListener: vi.fn() },
      create: vi.fn(async () => "notif-id"),
      clear: vi.fn(async () => true)
    },
    action: {
      setBadgeText: vi.fn(async () => {}),
      setBadgeBackgroundColor: vi.fn(async () => {})
    },
    cookies: {
      get: vi.fn(async () => null),
      onChanged: { addListener: vi.fn() }
    },
    tabs: {
      query: tabsQuery,
      create: tabsCreate,
      update: tabsUpdate,
      sendMessage: tabsSendMessage
    },
    windows: {
      update: windowsUpdate
    },
    storage: {
      local: makeArea(localStore),
      sync: makeArea(syncStore),
      onChanged: { addListener: vi.fn(), removeListener: vi.fn() }
    }
  });

  const invokeMessage = (message: RuntimeRequest): Promise<unknown> =>
    new Promise((resolve) => {
      const listener = messageListeners[messageListeners.length - 1];
      const keepAlive = listener(
        message,
        {} as chrome.runtime.MessageSender,
        (response) => resolve(response)
      );
      if (keepAlive === false) {
        // Synchronous listener already called sendResponse.
      }
    });

  return {
    tabsCreate,
    tabsQuery,
    tabsUpdate,
    tabsSendMessage,
    windowsUpdate,
    invokeMessage
  };
}

describe("background deep-link handling", () => {
  beforeEach(() => {
    vi.resetModules();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("FOCUS_OR_OPEN_CAMPAIGNS preserves campaignId in hash when opening a new tab", async () => {
    const harness = installChromeMock([]);
    await import("../src/background/background");

    const response = await harness.invokeMessage({
      type: "FOCUS_OR_OPEN_CAMPAIGNS",
      gameKey: "valorant",
      campaignId: "camp-123"
    });

    expect(response).toEqual({ ok: true });
    expect(harness.tabsCreate).toHaveBeenCalledWith({
      url: "https://www.twitch.tv/drops/campaigns#tdt-game=valorant&tdt-campaign=camp-123"
    });
  });

  it("FOCUS_OR_OPEN_CAMPAIGNS omits tdt-campaign when campaignId is absent", async () => {
    const harness = installChromeMock([]);
    await import("../src/background/background");

    await harness.invokeMessage({
      type: "FOCUS_OR_OPEN_CAMPAIGNS",
      gameKey: "valorant"
    });

    expect(harness.tabsCreate).toHaveBeenCalledWith({
      url: "https://www.twitch.tv/drops/campaigns#tdt-game=valorant"
    });
  });

  it("FOCUS_OR_OPEN_CAMPAIGNS focuses existing tab and sends SCROLL_TO_GAME with campaignId", async () => {
    const harness = installChromeMock([{ id: 42, windowId: 7 }]);
    await import("../src/background/background");

    await harness.invokeMessage({
      type: "FOCUS_OR_OPEN_CAMPAIGNS",
      gameKey: "valorant",
      campaignId: "camp-123"
    });

    expect(harness.windowsUpdate).toHaveBeenCalledWith(7, { focused: true });
    expect(harness.tabsUpdate).toHaveBeenCalledWith(42, { active: true });
    expect(harness.tabsSendMessage).toHaveBeenCalledWith(42, {
      type: "SCROLL_TO_GAME",
      gameKey: "valorant",
      campaignId: "camp-123"
    });
    expect(harness.tabsCreate).not.toHaveBeenCalled();
  });
});

function makeCampaignSnapshot(
  id: string,
  gameId: string,
  gameName: string,
  options: {
    status?: "ACTIVE" | "UPCOMING" | "EXPIRED";
    collected?: boolean;
  } = {}
): CampaignSnapshot {
  const status = options.status ?? "ACTIVE";
  const collected = options.collected ?? false;
  return {
    id,
    name: `${gameName} Drops`,
    status,
    gameId,
    gameKey: gameName.toLowerCase(),
    gameName,
    gameSlug: gameName.toLowerCase().replace(/\s+/g, "-"),
    startAt: "2026-12-01T00:00:00.000Z",
    endAt: "2099-12-31T23:59:59.000Z",
    watchDrops: [
      {
        id: `${id}-drop-1`,
        name: "Reward",
        requiredMinutesWatched: 60,
        currentMinutesWatched: collected ? 60 : 0,
        isClaimed: collected,
        isCollected: collected
      }
    ],
    ignoredSubDropCount: 0
  };
}

function mockGqlStage1Response(campaigns: CampaignSnapshot[]): Response {
  const dashboardEnvelope = {
    data: {
      currentUser: {
        id: "user-1",
        login: "viewer",
        dropCampaigns: campaigns.map((c) => ({
          id: c.id,
          name: c.name,
          status: c.status,
          startAt: c.startAt,
          endAt: c.endAt,
          game: {
            id: c.gameId,
            name: c.gameName,
            slug: c.gameSlug ?? c.gameKey
          },
          timeBasedDrops: c.watchDrops.map((d) => ({
            id: d.id,
            name: d.name,
            requiredMinutesWatched: d.requiredMinutesWatched,
            self: {
              currentMinutesWatched: d.currentMinutesWatched,
              isClaimed: d.isClaimed
            }
          })),
          eventBasedDrops: []
        }))
      }
    }
  };

  const inventoryEnvelope = {
    data: {
      currentUser: {
        id: "user-1",
        inventory: {
          dropCampaignsInProgress: [],
          gameEventDrops: []
        }
      }
    }
  };

  return new Response(JSON.stringify([dashboardEnvelope, inventoryEnvelope]), {
    status: 200,
    headers: { "Content-Type": "application/json" }
  });
}

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 6; i += 1) {
    await Promise.resolve();
  }
}

describe("background service worker notifications", () => {
  let storageListeners: Set<StorageChangeListener>;
  let syncArea: ReturnType<typeof createMockStorageArea>;
  let localArea: ReturnType<typeof createMockStorageArea>;
  let notificationClickListeners: Array<(notificationId: string) => void>;
  let startupListeners: Array<() => void>;
  let alarmListeners: Array<(alarm: chrome.alarms.Alarm) => void>;
  let alarmsStore: Map<string, chrome.alarms.Alarm>;
  let chromeMock: {
    storage: {
      sync: ReturnType<typeof createMockStorageArea>;
      local: ReturnType<typeof createMockStorageArea>;
      onChanged: {
        addListener: ReturnType<typeof vi.fn>;
        removeListener: ReturnType<typeof vi.fn>;
      };
    };
    runtime: {
      onInstalled: { addListener: ReturnType<typeof vi.fn> };
      onStartup: { addListener: ReturnType<typeof vi.fn> };
      onMessage: { addListener: ReturnType<typeof vi.fn> };
      openOptionsPage: ReturnType<typeof vi.fn>;
    };
    alarms: {
      onAlarm: { addListener: ReturnType<typeof vi.fn> };
      get: ReturnType<typeof vi.fn>;
      create: ReturnType<typeof vi.fn>;
      clear: ReturnType<typeof vi.fn>;
    };
    notifications: {
      onClicked: { addListener: ReturnType<typeof vi.fn> };
      create: ReturnType<typeof vi.fn>;
      clear: ReturnType<typeof vi.fn>;
    };
    action: {
      setBadgeText: ReturnType<typeof vi.fn>;
      setBadgeBackgroundColor: ReturnType<typeof vi.fn>;
    };
    cookies: {
      get: ReturnType<typeof vi.fn>;
      onChanged: { addListener: ReturnType<typeof vi.fn> };
    };
    tabs: {
      query: ReturnType<typeof vi.fn>;
      update: ReturnType<typeof vi.fn>;
      create: ReturnType<typeof vi.fn>;
      sendMessage: ReturnType<typeof vi.fn>;
    };
    windows: {
      update: ReturnType<typeof vi.fn>;
    };
  };

  let storage: typeof import("../src/shared/storage");
  let twitchGql: typeof import("../src/shared/twitchGql");
  let background: typeof import("../src/background/background");

  beforeEach(async () => {
    vi.resetModules();

    storageListeners = new Set();
    syncArea = createMockStorageArea("sync", storageListeners);
    localArea = createMockStorageArea("local", storageListeners);
    notificationClickListeners = [];
    startupListeners = [];
    alarmListeners = [];
    alarmsStore = new Map();

    chromeMock = {
      storage: {
        sync: syncArea,
        local: localArea,
        onChanged: {
          addListener: vi.fn((cb: StorageChangeListener) =>
            storageListeners.add(cb)
          ),
          removeListener: vi.fn((cb: StorageChangeListener) =>
            storageListeners.delete(cb)
          )
        }
      },
      runtime: {
        onInstalled: { addListener: vi.fn() },
        onStartup: {
          addListener: vi.fn((cb: () => void) => {
            startupListeners.push(cb);
          })
        },
        onMessage: { addListener: vi.fn() },
        openOptionsPage: vi.fn()
      },
      alarms: {
        onAlarm: {
          addListener: vi.fn((cb: (alarm: chrome.alarms.Alarm) => void) => {
            alarmListeners.push(cb);
          })
        },
        get: vi.fn(async (name: string) => alarmsStore.get(name)),
        create: vi.fn(
          async (name: string, alarmInfo: chrome.alarms.AlarmCreateInfo) => {
            alarmsStore.set(name, {
              name,
              scheduledTime:
                alarmInfo.when ??
                Date.now() + (alarmInfo.periodInMinutes ?? 0) * 60_000,
              periodInMinutes: alarmInfo.periodInMinutes,
              persistAcrossSessions: true
            });
          }
        ),
        clear: vi.fn(async (name: string) => alarmsStore.delete(name))
      },
      notifications: {
        onClicked: {
          addListener: vi.fn((cb: (notificationId: string) => void) => {
            notificationClickListeners.push(cb);
          })
        },
        create: vi.fn(async (id: string) => id),
        clear: vi.fn(async () => true)
      },
      action: {
        setBadgeText: vi.fn(async () => undefined),
        setBadgeBackgroundColor: vi.fn(async () => undefined)
      },
      cookies: {
        get: vi.fn(async () => ({ value: "mock-oauth-token" })),
        onChanged: { addListener: vi.fn() }
      },
      tabs: {
        query: vi.fn(async () => []),
        update: vi.fn(async () => undefined),
        create: vi.fn(async () => ({ id: 99 })),
        sendMessage: vi.fn(async () => undefined)
      },
      windows: {
        update: vi.fn(async () => undefined)
      }
    };

    vi.stubGlobal("chrome", chromeMock);

    storage = await import("../src/shared/storage");
    twitchGql = await import("../src/shared/twitchGql");
    background = await import("../src/background/background");
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("caps >3 newly discovered active campaigns to 2 individual + 1 summary notification and marks all IDs notified", async () => {
    const games: GamePreference[] = [
      { key: "game one", displayName: "Game One", status: "followed", twitchGameId: "g1", updatedAt: 1 },
      { key: "game two", displayName: "Game Two", status: "followed", twitchGameId: "g2", updatedAt: 1 },
      { key: "game three", displayName: "Game Three", status: "followed", twitchGameId: "g3", updatedAt: 1 },
      { key: "game four", displayName: "Game Four", status: "followed", twitchGameId: "g4", updatedAt: 1 }
    ];
    await storage.replaceAllGamePreferences(games);
    await storage.saveSettings({ enableNotifications: true });

    const campaigns = [
      makeCampaignSnapshot("c1", "g1", "Game One"),
      makeCampaignSnapshot("c2", "g2", "Game Two"),
      makeCampaignSnapshot("c3", "g3", "Game Three"),
      makeCampaignSnapshot("c4", "g4", "Game Four")
    ];

    vi.stubGlobal(
      "fetch",
      vi.fn(async () => mockGqlStage1Response(campaigns))
    );

    await background.runCampaignScan("manual");

    expect(chromeMock.notifications.create).toHaveBeenCalledTimes(3);
    expect(chromeMock.notifications.create).toHaveBeenNthCalledWith(
      1,
      "c1",
      expect.objectContaining({ title: "Active Twitch Drop: Game One" })
    );
    expect(chromeMock.notifications.create).toHaveBeenNthCalledWith(
      2,
      "c2",
      expect.objectContaining({ title: "Active Twitch Drop: Game Two" })
    );
    expect(chromeMock.notifications.create).toHaveBeenNthCalledWith(
      3,
      expect.stringMatching(/^tdt-batch-\d+$/),
      expect.objectContaining({
        title: "2 more active Twitch Drops",
        message: "Game Three, Game Four"
      })
    );

    const notified = await storage.getNotifiedCampaignIds();
    expect(Object.keys(notified).sort()).toEqual(["c1", "c2", "c3", "c4"]);

    // Subsequent scan should not re-notify any of the 4 campaigns.
    chromeMock.notifications.create.mockClear();
    await background.runCampaignScan("manual");
    expect(chromeMock.notifications.create).not.toHaveBeenCalled();
  });

  it("seeds currently active cached campaigns when enableNotifications toggles false -> true without bursting on next scan", async () => {
    const games: GamePreference[] = [
      { key: "valorant", displayName: "VALORANT", status: "followed", twitchGameId: "g1", updatedAt: 1 },
      { key: "rust", displayName: "Rust", status: "followed", twitchGameId: "g2", updatedAt: 1 }
    ];
    await storage.replaceAllGamePreferences(games);

    const activeCampaigns = [
      makeCampaignSnapshot("c1", "g1", "VALORANT"),
      makeCampaignSnapshot("c2", "g2", "Rust")
    ];
    const cache: CampaignCache = {
      fetchedAt: Date.now(),
      source: "gql",
      authState: "authenticated",
      campaigns: activeCampaigns
    };
    await storage.saveCampaignCache(cache);
    await storage.saveSettings({ enableNotifications: false });

    await storage.saveSettings({ enableNotifications: true });

    await vi.waitFor(async () => {
      const notified = await storage.getNotifiedCampaignIds();
      expect(Object.keys(notified).sort()).toEqual(["c1", "c2"]);
    });

    vi.stubGlobal(
      "fetch",
      vi.fn(async () => mockGqlStage1Response(activeCampaigns))
    );

    await background.runCampaignScan("manual");
    expect(chromeMock.notifications.create).not.toHaveBeenCalled();
  });

  it("seeds active cached campaigns for a newly followed game and ignores shard-boundary shifts of already-followed games", async () => {
    const cacheCampaigns = [
      makeCampaignSnapshot("camp-alpha", "g-alpha", "Alpha"),
      makeCampaignSnapshot("camp-beta", "g-beta", "Beta")
    ];
    await storage.saveCampaignCache({
      fetchedAt: Date.now(),
      source: "gql",
      authState: "authenticated",
      campaigns: cacheCampaigns
    });
    await storage.saveSettings({ enableNotifications: true });

    // 1. Newly following Beta via tdt_games_* shard change seeds camp-beta.
    await storage.setGamePreference({
      key: "beta",
      displayName: "Beta",
      status: "followed",
      twitchGameId: "g-beta",
      updatedAt: 100
    });

    await vi.waitFor(async () => {
      const notified = await storage.getNotifiedCampaignIds();
      expect(notified["camp-beta"]).toEqual(expect.any(Number));
    });

    // 2. Clear notified map, then simulate a shard-boundary shift where already-followed
    // Alpha moves from tdt_games_0 to tdt_games_1 (must NOT be treated as newly followed).
    localArea._raw.delete(storage.NOTIFIED_CAMPAIGNS_KEY);

    const alphaPref: GamePreference = {
      key: "alpha",
      displayName: "Alpha",
      status: "followed",
      twitchGameId: "g-alpha",
      updatedAt: 100
    };
    const spacerPref: GamePreference = {
      key: "000-spacer",
      displayName: "000 Spacer",
      status: "ignored",
      twitchGameId: "g-spacer",
      updatedAt: 101
    };

    for (const listener of storageListeners) {
      listener(
        {
          [`${storage.GAMES_SHARD_PREFIX}0`]: {
            oldValue: [alphaPref],
            newValue: [spacerPref]
          },
          [`${storage.GAMES_SHARD_PREFIX}1`]: {
            oldValue: undefined,
            newValue: [alphaPref]
          }
        },
        "sync"
      );
    }

    await flushMicrotasks();

    const notifiedAfterShift = await storage.getNotifiedCampaignIds();
    expect(notifiedAfterShift["camp-alpha"]).toBeUndefined();
  });

  it("handles notifications.onClicked for cached, missing, and batch IDs with /drops/campaigns fallback and always clears notification", async () => {
    await storage.saveCampaignCache({
      fetchedAt: Date.now(),
      source: "gql",
      authState: "authenticated",
      campaigns: [makeCampaignSnapshot("camp-1", "g1", "VALORANT")]
    });

    expect(notificationClickListeners.length).toBe(1);
    const onClicked = notificationClickListeners[0];

    // Cached campaign ID -> opens deep-linked /drops/campaigns#tdt-game=... and clears notification
    onClicked("camp-1");
    await vi.waitFor(() => {
      expect(chromeMock.notifications.clear).toHaveBeenCalledWith("camp-1");
    });
    expect(chromeMock.tabs.create).toHaveBeenCalledWith({
      url: "https://www.twitch.tv/drops/campaigns#tdt-game=valorant&tdt-campaign=camp-1"
    });

    chromeMock.tabs.create.mockClear();
    chromeMock.notifications.clear.mockClear();

    // Missing / batch notification ID -> falls back to /drops/campaigns and still clears notification
    onClicked("tdt-batch-1700000000000");
    await vi.waitFor(() => {
      expect(chromeMock.notifications.clear).toHaveBeenCalledWith(
        "tdt-batch-1700000000000"
      );
    });
    expect(chromeMock.tabs.create).toHaveBeenCalledWith({
      url: "https://www.twitch.tv/drops/campaigns"
    });
  });

  it("preserves matching scan alarm on onStartup and recreates only when scanIntervalMinutes changes", async () => {
    await storage.saveSettings({ scanIntervalMinutes: 30 });
    await flushMicrotasks();
    chromeMock.alarms.get.mockClear();
    chromeMock.alarms.create.mockClear();

    // Seed existing alarm matching periodInMinutes: 30
    alarmsStore.set("tdt-periodic-scan", {
      name: "tdt-periodic-scan",
      scheduledTime: Date.now() + 10 * 60_000,
      periodInMinutes: 30,
      persistAcrossSessions: true
    });

    expect(startupListeners.length).toBe(1);
    startupListeners[0]();
    await flushMicrotasks();

    expect(chromeMock.alarms.get).toHaveBeenCalledWith("tdt-periodic-scan");
    expect(chromeMock.alarms.create).not.toHaveBeenCalled();

    // Change interval to 15 -> configureAlarm recreates with periodInMinutes: 15
    await background.configureAlarm(15);
    expect(chromeMock.alarms.create).toHaveBeenCalledTimes(1);
    expect(chromeMock.alarms.create).toHaveBeenCalledWith("tdt-periodic-scan", {
      periodInMinutes: 15
    });
  });

  it("schedules tdt-badge-refresh at 48h/expiry boundaries in manual mode and updates badge on alarm without GQL fetch", async () => {
    const baseNow = Date.UTC(2026, 11, 20, 12, 0, 0);
    vi.useFakeTimers();
    vi.setSystemTime(baseNow);

    const prefs: Record<string, GamePreference> = {
      valorant: {
        key: "valorant",
        displayName: "VALORANT",
        status: "followed",
        twitchGameId: "g1",
        updatedAt: 1
      }
    };
    await storage.replaceAllGamePreferences(Object.values(prefs));
    await storage.saveSettings({ scanIntervalMinutes: 0 });

    const ending72h = new Date(baseNow + 72 * 3600_000).toISOString();
    const ending12h = new Date(baseNow + 12 * 3600_000).toISOString();

    const farCampaign = makeCampaignSnapshot("c-far", "g1", "VALORANT");
    farCampaign.endAt = ending72h;
    const nearCampaign = makeCampaignSnapshot("c-near", "g1", "VALORANT");
    nearCampaign.endAt = ending12h;

    // Pure transition math: 72h uncollected -> transitions into 48h expiring window at +24h
    expect(
      background.computeNextBadgeTransitionMs([farCampaign], prefs, baseNow)
    ).toBe(baseNow + 24 * 3600_000 + 50);

    // 12h uncollected (already <48h) -> transitions at expiry (+12h)
    expect(
      background.computeNextBadgeTransitionMs([nearCampaign], prefs, baseNow)
    ).toBe(baseNow + 12 * 3600_000 + 50);

    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);

    await storage.saveCampaignCache({
      fetchedAt: baseNow,
      source: "gql",
      authState: "authenticated",
      campaigns: [farCampaign]
    });
    await flushMicrotasks();

    expect(chromeMock.alarms.create).toHaveBeenCalledWith(
      background.BADGE_REFRESH_ALARM_NAME,
      { when: baseNow + 24 * 3600_000 + 50 }
    );
    expect(chromeMock.action.setBadgeText).toHaveBeenLastCalledWith({ text: "1" });
    expect(chromeMock.action.setBadgeBackgroundColor).toHaveBeenLastCalledWith({
      color: "#9147ff"
    });

    // Advance time past the 48h threshold and fire BADGE_REFRESH_ALARM_NAME
    chromeMock.action.setBadgeText.mockClear();
    chromeMock.action.setBadgeBackgroundColor.mockClear();
    vi.setSystemTime(baseNow + 24 * 3600_000 + 100);

    expect(alarmListeners.length).toBe(1);
    alarmListeners[0]({
      name: background.BADGE_REFRESH_ALARM_NAME,
      scheduledTime: baseNow + 24 * 3600_000 + 50,
      persistAcrossSessions: true
    });
    await flushMicrotasks();

    expect(fetchSpy).not.toHaveBeenCalled();
    expect(chromeMock.action.setBadgeText).toHaveBeenLastCalledWith({ text: "1" });
    expect(chromeMock.action.setBadgeBackgroundColor).toHaveBeenLastCalledWith({
      color: "#ffb300"
    });
    expect(chromeMock.alarms.create).toHaveBeenLastCalledWith(
      background.BADGE_REFRESH_ALARM_NAME,
      { when: baseNow + 72 * 3600_000 + 50 }
    );

    // Advance past campaign expiry -> badge is no longer expiring and refresh alarm clears without any fetch
    chromeMock.alarms.clear.mockClear();
    vi.setSystemTime(baseNow + 72 * 3600_000 + 100);
    alarmListeners[0]({
      name: background.BADGE_REFRESH_ALARM_NAME,
      scheduledTime: baseNow + 72 * 3600_000 + 50,
      persistAcrossSessions: true
    });
    await flushMicrotasks();

    expect(fetchSpy).not.toHaveBeenCalled();
    expect(chromeMock.action.setBadgeBackgroundColor).toHaveBeenLastCalledWith({
      color: "#9147ff"
    });
    expect(chromeMock.alarms.clear).toHaveBeenCalledWith(
      background.BADGE_REFRESH_ALARM_NAME
    );
  });

  it("forwards optional storeId in getTwitchAuthToken to chrome.cookies.get", async () => {
    expect(await twitchGql.getTwitchAuthToken("store-incognito")).toBe(
      "mock-oauth-token"
    );
    expect(chromeMock.cookies.get).toHaveBeenLastCalledWith({
      url: "https://www.twitch.tv",
      name: "auth-token",
      storeId: "store-incognito"
    });

    expect(await twitchGql.getTwitchAuthToken()).toBe("mock-oauth-token");
    expect(chromeMock.cookies.get).toHaveBeenLastCalledWith({
      url: "https://www.twitch.tv",
      name: "auth-token"
    });
  });

  it("does not falsely seed an already-followed game when removeGamePreference shrinks shards and removes a tail shard", async () => {
    const padGames: GamePreference[] = Array.from({ length: 13 }, (_, i) => {
      const idx = String(i).padStart(2, "0");
      return {
        key: `alpha-${idx}`,
        displayName: `Alpha ${idx} ${"A".repeat(180)}`,
        slug: `alpha-${idx}-${"a".repeat(180)}`,
        status: "ignored" as const,
        twitchGameId: `g-alpha-${idx}`,
        updatedAt: 100
      };
    });

    // Pack across 2 shards (each entry fits under PR #13's 200-char field caps):
    // shard 0 = alpha-00..alpha-10, shard 1 = [alpha-11, zeta (followed)]
    await storage.replaceAllGamePreferences([
      ...padGames,
      {
        key: "zeta",
        displayName: `Zeta ${"Z".repeat(180)}`,
        slug: `zeta-${"z".repeat(180)}`,
        status: "followed",
        twitchGameId: "g-zeta",
        updatedAt: 100
      }
    ]);

    const metaBefore = syncArea._raw.get(storage.GAMES_META_KEY) as {
      shardCount: number;
    };
    expect(metaBefore.shardCount).toBe(2);

    await storage.saveSettings({ enableNotifications: true });
    await flushMicrotasks();
    await storage.saveCampaignCache({
      fetchedAt: Date.now(),
      source: "gql",
      authState: "authenticated",
      campaigns: [makeCampaignSnapshot("camp-zeta", "g-zeta", "Zeta")]
    });
    await flushMicrotasks();
    localArea._raw.delete(storage.NOTIFIED_CAMPAIGNS_KEY);

    // Removing alpha-00 (and alpha-01 if needed) shrinks the list into 1 shard and removes tdt_games_1.
    // zeta was ALREADY followed and must NOT be falsely seeded as newly followed.
    await storage.removeGamePreference("alpha-00");
    await flushMicrotasks();
    const metaMid = syncArea._raw.get(storage.GAMES_META_KEY) as {
      shardCount: number;
    };
    if (metaMid.shardCount > 1) {
      await storage.removeGamePreference("alpha-01");
      await flushMicrotasks();
    }

    const metaAfter = syncArea._raw.get(storage.GAMES_META_KEY) as {
      shardCount: number;
    };
    expect(metaAfter.shardCount).toBe(1);

    const notified = await storage.getNotifiedCampaignIds();
    expect(notified["camp-zeta"]).toBeUndefined();
  });

  it("handles shard creation via setGamePreference without falsely seeding shifted followed games while seeding newly followed games", async () => {
    // Pack 11 games + zeta just below the 6,500-byte single-shard limit
    // (each entry respects PR #13's 200-char field caps).
    const padGames: GamePreference[] = Array.from({ length: 12 }, (_, i) => {
      const idx = String(i).padStart(2, "0");
      return {
        key: `beta-${idx}`,
        displayName: `Beta ${idx} ${"B".repeat(180)}`,
        slug: `beta-${idx}-${"b".repeat(180)}`,
        status: "followed" as const,
        twitchGameId: `g-beta-${idx}`,
        updatedAt: 100
      };
    });

    await storage.replaceAllGamePreferences([
      ...padGames,
      {
        key: "zeta",
        displayName: `Zeta ${"Z".repeat(180)}`,
        slug: `zeta-${"z".repeat(180)}`,
        status: "followed",
        twitchGameId: "g-zeta",
        updatedAt: 100
      }
    ]);

    const metaBefore = syncArea._raw.get(storage.GAMES_META_KEY) as {
      shardCount: number;
    };
    expect(metaBefore.shardCount).toBe(1);

    await storage.saveSettings({ enableNotifications: true });
    await flushMicrotasks();
    await storage.saveCampaignCache({
      fetchedAt: Date.now(),
      source: "gql",
      authState: "authenticated",
      campaigns: [
        makeCampaignSnapshot("camp-alpha", "g-alpha", "Alpha"),
        makeCampaignSnapshot("camp-zeta", "g-zeta", "Zeta")
      ]
    });
    await flushMicrotasks();
    localArea._raw.delete(storage.NOTIFIED_CAMPAIGNS_KEY);

    await storage.setGamePreference({
      key: "alpha",
      displayName: `Alpha ${"A".repeat(180)}`,
      slug: `alpha-${"a".repeat(180)}`,
      status: "followed",
      twitchGameId: "g-alpha",
      updatedAt: 200
    });
    await flushMicrotasks();

    const metaAfter = syncArea._raw.get(storage.GAMES_META_KEY) as {
      shardCount: number;
    };
    expect(metaAfter.shardCount).toBe(2);

    const notified = await storage.getNotifiedCampaignIds();
    expect(notified["camp-alpha"]).toEqual(expect.any(Number));
    expect(notified["camp-zeta"]).toBeUndefined();
  });

  it("seeds only ACTIVE campaigns when enableNotifications toggles false -> true with mixed ACTIVE/EXPIRED cache and no-ops on logged_out cache", async () => {
    await storage.saveCampaignCache({
      fetchedAt: Date.now(),
      source: "gql",
      authState: "authenticated",
      campaigns: [
        makeCampaignSnapshot("camp-active", "g1", "Game 1", { status: "ACTIVE" }),
        makeCampaignSnapshot("camp-expired", "g2", "Game 2", { status: "EXPIRED" })
      ]
    });
    await storage.saveSettings({ enableNotifications: false });
    await storage.saveSettings({ enableNotifications: true });
    await flushMicrotasks();

    const notified = await storage.getNotifiedCampaignIds();
    expect(Object.keys(notified)).toEqual(["camp-active"]);

    // Toggle back to false, replace with logged_out cache, toggle to true -> no crash, nothing seeded
    await storage.saveSettings({ enableNotifications: false });
    localArea._raw.delete(storage.NOTIFIED_CAMPAIGNS_KEY);
    await storage.saveCampaignCache({
      fetchedAt: Date.now(),
      source: "gql",
      authState: "logged_out",
      errorMessage: "Not logged in to Twitch.",
      campaigns: []
    });
    await storage.saveSettings({ enableNotifications: true });
    await flushMicrotasks();

    expect(await storage.getNotifiedCampaignIds()).toEqual({});
  });

  it("handles computeNextBadgeTransitionMs edge cases (past endAt, 0 watch drops, allCollected) and clears badge refresh alarm when none remain", async () => {
    const baseNow = Date.UTC(2026, 11, 20, 12, 0, 0);
    vi.useFakeTimers();
    vi.setSystemTime(baseNow);

    const prefs: Record<string, GamePreference> = {
      valorant: {
        key: "valorant",
        displayName: "VALORANT",
        status: "followed",
        twitchGameId: "g1",
        updatedAt: 1
      }
    };
    await storage.replaceAllGamePreferences(Object.values(prefs));

    const pastCampaign = makeCampaignSnapshot("c-past", "g1", "VALORANT");
    pastCampaign.endAt = new Date(baseNow - 60_000).toISOString();
    expect(
      background.computeNextBadgeTransitionMs([pastCampaign], prefs, baseNow)
    ).toBeNull();

    // 0 watch drops: should consider endAtMs only, not 48h expiring boundary
    const zeroDropCampaign = makeCampaignSnapshot("c-zero", "g1", "VALORANT");
    zeroDropCampaign.watchDrops = [];
    zeroDropCampaign.endAt = new Date(baseNow + 72 * 3600_000).toISOString();
    expect(
      background.computeNextBadgeTransitionMs([zeroDropCampaign], prefs, baseNow)
    ).toBe(baseNow + 72 * 3600_000 + 50);

    // allCollected === true: should consider endAtMs only, not 48h expiring boundary
    const collectedCampaign = makeCampaignSnapshot("c-done", "g1", "VALORANT", {
      collected: true
    });
    collectedCampaign.endAt = new Date(baseNow + 72 * 3600_000).toISOString();
    expect(
      background.computeNextBadgeTransitionMs([collectedCampaign], prefs, baseNow)
    ).toBe(baseNow + 72 * 3600_000 + 50);

    // Saving cache with only past campaign clears BADGE_REFRESH_ALARM_NAME
    alarmsStore.set(background.BADGE_REFRESH_ALARM_NAME, {
      name: background.BADGE_REFRESH_ALARM_NAME,
      scheduledTime: baseNow + 10_000,
      persistAcrossSessions: true
    });
    await storage.saveCampaignCache({
      fetchedAt: baseNow,
      source: "gql",
      authState: "authenticated",
      campaigns: [pastCampaign]
    });
    await flushMicrotasks();

    expect(chromeMock.alarms.clear).toHaveBeenCalledWith(
      background.BADGE_REFRESH_ALARM_NAME
    );
  });

  it("clears scan alarm and does not create it on onInstalled/onStartup when scanIntervalMinutes === 0", async () => {
    await storage.saveSettings({ scanIntervalMinutes: 0 });
    await flushMicrotasks();

    alarmsStore.set("tdt-periodic-scan", {
      name: "tdt-periodic-scan",
      scheduledTime: Date.now() + 60_000,
      periodInMinutes: 30,
      persistAcrossSessions: true
    });
    chromeMock.alarms.clear.mockClear();
    chromeMock.alarms.create.mockClear();

    const onInstalledCall = chromeMock.runtime.onInstalled.addListener.mock
      .calls[0]?.[0] as (() => void) | undefined;
    expect(onInstalledCall).toBeDefined();
    onInstalledCall?.();
    await flushMicrotasks();

    expect(chromeMock.alarms.clear).toHaveBeenCalledWith("tdt-periodic-scan");
    expect(chromeMock.alarms.create).not.toHaveBeenCalledWith(
      "tdt-periodic-scan",
      expect.anything()
    );

    chromeMock.alarms.clear.mockClear();
    chromeMock.alarms.create.mockClear();
    startupListeners[0]?.();
    await flushMicrotasks();

    expect(chromeMock.alarms.clear).toHaveBeenCalledWith("tdt-periodic-scan");
    expect(chromeMock.alarms.create).not.toHaveBeenCalledWith(
      "tdt-periodic-scan",
      expect.anything()
    );
  });

  it("does not falsely seed an already-followed game on cold-wake SW when removeGamePreference shrinks shards", async () => {
    const longAlphaName = `Alpha ${"A".repeat(3800)}`;
    const longBetaName = `Beta ${"B".repeat(1500)}`;
    const longZetaName = `Zeta ${"Z".repeat(2500)}`;

    const alphaPref: GamePreference = {
      key: "alpha",
      displayName: longAlphaName,
      status: "ignored",
      twitchGameId: "g-alpha",
      updatedAt: 100
    };
    const betaPref: GamePreference = {
      key: "beta",
      displayName: longBetaName,
      status: "ignored",
      twitchGameId: "g-beta",
      updatedAt: 100
    };
    const zetaPref: GamePreference = {
      key: "zeta",
      displayName: longZetaName,
      status: "followed",
      twitchGameId: "g-zeta",
      updatedAt: 100
    };

    // Pre-populate storage while SW is NOT loaded (simulating cold SW with empty knownShards)
    syncArea._raw.set(storage.SETTINGS_KEY, {
      enableFiltering: true,
      enableNotifications: true,
      scanIntervalMinutes: 30
    });
    syncArea._raw.set(storage.GAMES_META_KEY, {
      version: 2,
      shardCount: 2,
      updatedAt: 100
    });
    syncArea._raw.set(`${storage.GAMES_SHARD_PREFIX}0`, [alphaPref, betaPref]);
    syncArea._raw.set(`${storage.GAMES_SHARD_PREFIX}1`, [zetaPref]);
    localArea._raw.set(storage.CAMPAIGN_CACHE_KEY, {
      fetchedAt: Date.now(),
      source: "gql",
      authState: "authenticated",
      campaigns: [makeCampaignSnapshot("camp-zeta", "g-zeta", "Zeta")]
    });
    localArea._raw.delete(storage.NOTIFIED_CAMPAIGNS_KEY);

    // Cold-import background with empty knownShards
    vi.resetModules();
    storageListeners.clear();
    storage = await import("../src/shared/storage");
    background = await import("../src/background/background");

    await storage.removeGamePreference("alpha");
    await flushMicrotasks();

    const notified = await storage.getNotifiedCampaignIds();
    expect(notified["camp-zeta"]).toBeUndefined();
  });

  it("does not falsely seed an already-followed game on cold-wake SW when sync.remove completes before sync.get runs", async () => {
    const longAlphaName = `Alpha ${"A".repeat(3800)}`;
    const longBetaName = `Beta ${"B".repeat(1500)}`;
    const longZetaName = `Zeta ${"Z".repeat(2500)}`;

    const alphaPref: GamePreference = {
      key: "alpha",
      displayName: longAlphaName,
      status: "ignored",
      twitchGameId: "g-alpha",
      updatedAt: 100
    };
    const betaPref: GamePreference = {
      key: "beta",
      displayName: longBetaName,
      status: "ignored",
      twitchGameId: "g-beta",
      updatedAt: 100
    };
    const zetaPref: GamePreference = {
      key: "zeta",
      displayName: longZetaName,
      status: "followed",
      twitchGameId: "g-zeta",
      updatedAt: 100
    };

    syncArea._raw.set(storage.SETTINGS_KEY, {
      enableFiltering: true,
      enableNotifications: true,
      scanIntervalMinutes: 30
    });
    syncArea._raw.set(storage.GAMES_META_KEY, {
      version: 2,
      shardCount: 2,
      updatedAt: 100
    });
    syncArea._raw.set(`${storage.GAMES_SHARD_PREFIX}0`, [alphaPref, betaPref]);
    syncArea._raw.set(`${storage.GAMES_SHARD_PREFIX}1`, [zetaPref]);
    localArea._raw.set(storage.CAMPAIGN_CACHE_KEY, {
      fetchedAt: Date.now(),
      source: "gql",
      authState: "authenticated",
      campaigns: [makeCampaignSnapshot("camp-zeta", "g-zeta", "Zeta")]
    });
    localArea._raw.delete(storage.NOTIFIED_CAMPAIGNS_KEY);

    // Simulate real Chrome MV3 IPC where onStorageChanged is delivered asynchronously
    // after writeGamePreferences's set + remove have both completed in another context.
    const originalSet = syncArea.set;
    const originalRemove = syncArea.remove;
    const queuedEvents: Array<Record<string, chrome.storage.StorageChange>> = [];
    syncArea.set = vi.fn(async (items: Record<string, unknown>) => {
      const changes: Record<string, chrome.storage.StorageChange> = {};
      for (const [k, v] of Object.entries(items)) {
        const oldValue = syncArea._raw.has(k) ? cloneValue(syncArea._raw.get(k)) : undefined;
        syncArea._raw.set(k, cloneValue(v));
        changes[k] = { oldValue, newValue: cloneValue(v) };
      }
      queuedEvents.push(changes);
    });
    syncArea.remove = vi.fn(async (keys: string | string[]) => {
      const keyList = Array.isArray(keys) ? keys : [keys];
      const changes: Record<string, chrome.storage.StorageChange> = {};
      for (const k of keyList) {
        if (syncArea._raw.has(k)) {
          const oldValue = cloneValue(syncArea._raw.get(k));
          syncArea._raw.delete(k);
          changes[k] = { oldValue };
        }
      }
      if (Object.keys(changes).length > 0) {
        queuedEvents.push(changes);
      }
    });

    await storage.removeGamePreference("alpha");

    // Cold-boot background service worker AFTER set + remove completed
    vi.resetModules();
    storageListeners.clear();
    storage = await import("../src/shared/storage");
    background = await import("../src/background/background");

    for (const ev of queuedEvents) {
      for (const listener of storageListeners) {
        listener(ev, "sync");
      }
    }
    await flushMicrotasks();

    syncArea.set = originalSet;
    syncArea.remove = originalRemove;

    const notified = await storage.getNotifiedCampaignIds();
    expect(notified["camp-zeta"]).toBeUndefined();
  });

  it("ignores expired campaigns with stale status ACTIVE when notifying and seeding", async () => {
    const expiredEndAt = new Date(Date.now() - 60_000).toISOString();
    const games: GamePreference[] = [
      {
        key: "valorant",
        displayName: "VALORANT",
        status: "followed",
        twitchGameId: "g-exp",
        updatedAt: 100
      }
    ];
    await storage.replaceAllGamePreferences(games);

    const expiredCampaign: CampaignSnapshot = {
      ...makeCampaignSnapshot("camp-expired-active", "g-exp", "VALORANT"),
      status: "ACTIVE",
      endAt: expiredEndAt
    };

    // 1. Toggling notifications on does NOT seed expired stale-ACTIVE campaign
    await storage.saveCampaignCache({
      fetchedAt: Date.now(),
      source: "gql",
      authState: "authenticated",
      campaigns: [expiredCampaign]
    });
    await storage.saveSettings({ enableNotifications: false });
    await storage.saveSettings({ enableNotifications: true });
    await flushMicrotasks();

    expect(await storage.getNotifiedCampaignIds()).toEqual({});

    // 2. Scan does NOT fire a notification for expired stale-ACTIVE campaign
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => mockGqlStage1Response([expiredCampaign]))
    );
    await background.runCampaignScan("manual");

    expect(chromeMock.notifications.create).not.toHaveBeenCalled();
    expect(await storage.getNotifiedCampaignIds()).toEqual({});
  });

  it("ignores chrome.cookies.onChanged events from a different cookie storeId under split incognito", async () => {
    const existingCache: CampaignCache = {
      fetchedAt: 1_700_000_000_000,
      source: "gql",
      authState: "authenticated",
      campaigns: [makeCampaignSnapshot("camp-reg", "g-1", "VALORANT")]
    };
    localArea._raw.set(storage.CAMPAIGN_CACHE_KEY, existingCache);

    await background.handleAuthCookieChanged({
      removed: true,
      cause: "explicit",
      cookie: makeAuthCookie({ storeId: "1" })
    });

    expect(localArea._raw.get(storage.CAMPAIGN_CACHE_KEY)).toEqual(existingCache);

    // Incognito context with getAllCookieStores returning ["1"] ignores regular store "0"
    vi.stubGlobal("chrome", {
      ...chromeMock,
      extension: { inIncognitoContext: true },
      cookies: {
        ...chromeMock.cookies,
        getAllCookieStores: vi.fn(async () => [{ id: "1", tabIds: [] }])
      }
    });
    const incogCache: CampaignCache = {
      fetchedAt: 1_700_000_100_000,
      source: "gql",
      authState: "authenticated",
      campaigns: [makeCampaignSnapshot("camp-incog", "g-2", "Rust")]
    };
    localArea._raw.set(storage.CAMPAIGN_CACHE_INCOGNITO_KEY, incogCache);

    await background.handleAuthCookieChanged({
      removed: true,
      cause: "explicit",
      cookie: makeAuthCookie({ storeId: "0" })
    });

    expect(localArea._raw.get(storage.CAMPAIGN_CACHE_INCOGNITO_KEY)).toEqual(
      incogCache
    );
    expect(localArea._raw.get(storage.CAMPAIGN_CACHE_KEY)).toEqual(existingCache);
  });
});
