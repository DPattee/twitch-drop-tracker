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
import type { CampaignCache, GamePreference } from "../src/shared/types";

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
