// @vitest-environment jsdom
/// <reference types="vite/client" />
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import optionsHtmlRaw from "../src/options/options.html?raw";
import popupHtmlRaw from "../src/popup/popup.html?raw";
import {
  buildManifest,
  buildVersion,
  buildVersionName
} from "../scripts/manifestVersion.mjs";
import {
  sanitizeDomFixture,
  sanitizeGqlFixture
} from "../scripts/sanitizeFixture.mjs";
import type { RuntimeRequest } from "../src/shared/messages";
import { normalizeGameKey } from "../src/shared/normalize";
import {
  CAMPAIGN_CACHE_KEY,
  GAMES_META_KEY,
  GAMES_SHARD_PREFIX,
  NOTIFIED_CAMPAIGNS_KEY,
  SETTINGS_KEY,
  SyncQuotaError,
  packShards
} from "../src/shared/storage";
import {
  DETAILS_BATCH_SIZE,
  MAX_STAGE2_CONCURRENCY,
  TwitchGqlError,
  fetchCampaignsWithDiagnostics,
  getTwitchAuthToken
} from "../src/shared/twitchGql";
import type {
  CampaignCache,
  CampaignSnapshot,
  ExtensionSettings,
  GamePreference
} from "../src/shared/types";

type StorageChangeListener = (
  changes: Record<string, chrome.storage.StorageChange>,
  areaName: string
) => void;
type RuntimeMessageListener = (
  message: RuntimeRequest,
  sender: chrome.runtime.MessageSender,
  sendResponse: (response?: unknown) => void
) => boolean | void;
type AlarmListener = (alarm: chrome.alarms.Alarm) => void;
type NotificationClickListener = (notificationId: string) => void;
type CookieChangeListener = (changeInfo: chrome.cookies.CookieChangeInfo) => void;

const nodeChildProcess = (await import("node:child_process" as string)) as {
  execFileSync(
    file: string,
    args: string[],
    options?: { cwd?: string; stdio?: "pipe" | "inherit" }
  ): Uint8Array | string;
};
const nodeFs = (await import("node:fs" as string)) as {
  cpSync(src: string, dest: string, options?: { recursive?: boolean }): void;
  existsSync(filePath: string): boolean;
  mkdtempSync(prefix: string): string;
  readFileSync(filePath: string, encoding: string): string;
  rmSync(filePath: string, options?: { recursive?: boolean; force?: boolean }): void;
  symlinkSync(target: string, dest: string, type?: string): void;
};
const nodeOs = (await import("node:os" as string)) as {
  tmpdir(): string;
};
const nodePath = (await import("node:path" as string)) as {
  join(...segments: string[]): string;
  resolve(...segments: string[]): string;
};
const nodeProcess = (
  globalThis as unknown as {
    process: {
      cwd(): string;
      execPath: string;
      on(event: string, listener: (reason: unknown) => void): void;
      off(event: string, listener: (reason: unknown) => void): void;
    };
  }
).process;

const ROOT_DIR = nodeProcess.cwd();
const POPUP_HTML = popupHtmlRaw;
const OPTIONS_HTML = optionsHtmlRaw;

function loadBodyHtml(rawHtml: string): void {
  const match = rawHtml.match(/<body[^>]*>([\s\S]*?)<\/body>/i);
  const bodyHtml = (match ? match[1] : rawHtml).replace(
    /<script\b[^>]*>[\s\S]*?<\/script>/gi,
    ""
  );
  document.body.innerHTML = bodyHtml;
}

async function flushMicrotasks(ticks = 6): Promise<void> {
  for (let i = 0; i < ticks; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" }
  });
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

function makeCampaign(
  overrides: Partial<CampaignSnapshot> = {}
): CampaignSnapshot {
  const now = Date.now();
  return {
    id: "camp-1",
    name: "Winter Campaign",
    status: "ACTIVE",
    gameId: "gid-1",
    gameKey: "valorant",
    gameName: "VALORANT",
    gameSlug: "valorant",
    startAt: new Date(now - 3600_000).toISOString(),
    endAt: new Date(now + 72 * 3600_000).toISOString(),
    watchDrops: [
      {
        id: "drop-1",
        name: "Drop 1",
        requiredMinutesWatched: 60,
        currentMinutesWatched: 0,
        isClaimed: false,
        isCollected: false
      }
    ],
    ignoredSubDropCount: 0,
    ...overrides
  };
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
    set: vi.fn(async (items: Record<string, unknown>): Promise<void> => {
      const changes: Record<string, chrome.storage.StorageChange> = {};
      for (const [k, v] of Object.entries(items)) {
        const oldValue = store.has(k) ? structuredClone(store.get(k)) : undefined;
        store.set(k, structuredClone(v));
        changes[k] = { oldValue, newValue: structuredClone(v) };
      }
      for (const listener of listeners) {
        listener(changes, areaName);
      }
    }),
    remove: vi.fn(async (keys: string | string[]): Promise<void> => {
      const list = Array.isArray(keys) ? keys : [keys];
      const changes: Record<string, chrome.storage.StorageChange> = {};
      for (const k of list) {
        if (store.has(k)) {
          const oldValue = structuredClone(store.get(k));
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

function createChromeEnv(options?: {
  settings?: Partial<ExtensionSettings>;
  games?: GamePreference[];
  cache?: CampaignCache | null;
}) {
  const storageListeners = new Set<StorageChangeListener>();
  const runtimeMessageListeners = new Set<RuntimeMessageListener>();
  const alarmListeners = new Set<AlarmListener>();
  const notificationClickListeners = new Set<NotificationClickListener>();
  const cookieChangeListeners = new Set<CookieChangeListener>();

  const syncArea = createMockStorageArea("sync", storageListeners);
  const localArea = createMockStorageArea("local", storageListeners);

  syncArea._raw.set(SETTINGS_KEY, {
    enableFiltering: true,
    enableNotifications: false,
    scanIntervalMinutes: 30,
    ...options?.settings
  });

  if (options?.games && options.games.length > 0) {
    const shards = packShards(options.games);
    syncArea._raw.set(GAMES_META_KEY, {
      version: 2,
      shardCount: shards.length,
      updatedAt: 1_700_000_000_000
    });
    shards.forEach((shard, idx) => {
      syncArea._raw.set(`${GAMES_SHARD_PREFIX}${idx}`, shard);
    });
  }

  if (options?.cache) {
    localArea._raw.set(CAMPAIGN_CACHE_KEY, structuredClone(options.cache));
  }

  const chromeMock = {
    extension: { inIncognitoContext: false },
    runtime: {
      onInstalled: { addListener: vi.fn() },
      onStartup: { addListener: vi.fn() },
      onMessage: {
        addListener: vi.fn((cb: RuntimeMessageListener) =>
          runtimeMessageListeners.add(cb)
        ),
        removeListener: vi.fn((cb: RuntimeMessageListener) =>
          runtimeMessageListeners.delete(cb)
        )
      },
      sendMessage: vi.fn(async () => ({ ok: true })),
      openOptionsPage: vi.fn(async () => undefined)
    },
    alarms: {
      onAlarm: {
        addListener: vi.fn((cb: AlarmListener) => alarmListeners.add(cb))
      },
      get: vi.fn(async () => undefined),
      create: vi.fn(async () => undefined),
      clear: vi.fn(async () => true)
    },
    notifications: {
      onClicked: {
        addListener: vi.fn((cb: NotificationClickListener) =>
          notificationClickListeners.add(cb)
        )
      },
      create: vi.fn(async (id: string) => id),
      clear: vi.fn(async () => true)
    },
    action: {
      setBadgeText: vi.fn(async () => undefined),
      setBadgeBackgroundColor: vi.fn(async () => undefined)
    },
    cookies: {
      get: vi.fn(async () => ({ value: "test-oauth-token" })),
      getAllCookieStores: vi.fn(async () => [{ id: "0", tabIds: [] as number[] }]),
      onChanged: {
        addListener: vi.fn((cb: CookieChangeListener) =>
          cookieChangeListeners.add(cb)
        )
      }
    },
    tabs: {
      query: vi.fn(async (): Promise<chrome.tabs.Tab[]> => []),
      sendMessage: vi.fn(
        async (_tabId: number, _message: RuntimeRequest): Promise<unknown> => undefined
      ),
      update: vi.fn(async () => undefined),
      create: vi.fn(async () => ({ id: 99 }))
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
  };

  return {
    chromeMock,
    syncArea,
    localArea,
    storageListeners,
    alarmListeners,
    notificationClickListeners,
    cookieChangeListeners
  };
}

describe("M2 Resilience, Concurrency, Edge Cases & Build Verification", () => {
  let cleanups: Array<() => void> = [];

  beforeEach(() => {
    vi.resetModules();
    document.body.innerHTML = "";
    window.history.replaceState(null, "", "/");
    cleanups = [];
  });

  afterEach(() => {
    for (const fn of cleanups.splice(0)) {
      try {
        fn();
      } catch {
        // ignore cleanup errors
      }
    }
    window.dispatchEvent(new Event("pagehide"));
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  describe("1. Twitch GQL Error Handling & Stage 2 Concurrency", () => {
    it("classifies non-array top-level JSON auth errors as logged_out", async () => {
      const fetchMsgAuth = vi.fn(async () =>
        jsonResponse({ status: 401, message: "invalid oauth token" })
      );
      await expect(
        fetchCampaignsWithDiagnostics("tok", fetchMsgAuth as unknown as typeof fetch, {
          maxRetries: 0
        })
      ).rejects.toMatchObject({ authState: "logged_out" });

      const fetchErrorsAuth = vi.fn(async () =>
        jsonResponse({ errors: [{ message: "User is not logged in" }] })
      );
      await expect(
        fetchCampaignsWithDiagnostics("tok", fetchErrorsAuth as unknown as typeof fetch, {
          maxRetries: 0
        })
      ).rejects.toMatchObject({ authState: "logged_out" });
    });

    it("throws TwitchGqlError when Stage 1 has errors and currentUser.dropCampaigns or inventory is null", async () => {
      const nullCampaignsFetch = vi.fn(async () =>
        jsonResponse([
          {
            data: { currentUser: { id: "u1", login: "viewer", dropCampaigns: null } },
            errors: [{ message: "dropCampaigns resolver failed" }]
          },
          {
            data: { currentUser: { id: "u1", inventory: { dropCampaignsInProgress: [], gameEventDrops: [] } } }
          }
        ])
      );
      await expect(
        fetchCampaignsWithDiagnostics("tok", nullCampaignsFetch as unknown as typeof fetch, {
          maxRetries: 0
        })
      ).rejects.toMatchObject({
        authState: "error",
        message: "dropCampaigns resolver failed"
      });

      const nullInventoryFetch = vi.fn(async () =>
        jsonResponse([
          {
            data: { currentUser: { id: "u1", login: "viewer", dropCampaigns: [] } }
          },
          {
            data: { currentUser: { id: "u1", inventory: null } },
            errors: [{ message: "inventory service unavailable" }]
          }
        ])
      );
      await expect(
        fetchCampaignsWithDiagnostics("tok", nullInventoryFetch as unknown as typeof fetch, {
          maxRetries: 0
        })
      ).rejects.toMatchObject({
        authState: "error",
        message: "inventory service unavailable"
      });
    });

    it("handles chrome.cookies.get rejection gracefully in getTwitchAuthToken", async () => {
      vi.stubGlobal("chrome", {
        cookies: {
          get: vi.fn(async () => {
            throw new Error("Cookie store locked");
          })
        }
      });

      const token = await getTwitchAuthToken("0");
      expect(token).toBeNull();
    });

    it("bounds Stage 2 concurrency to MAX_STAGE2_CONCURRENCY, preserves deterministic order, and fast-aborts on logged_out", async () => {
      const totalCampaigns = DETAILS_BATCH_SIZE * 2 + 5; // 3 Stage 2 batches
      const now = Date.now();
      const stage1Campaigns = Array.from({ length: totalCampaigns }, (_, idx) => ({
        id: `c-${String(idx).padStart(3, "0")}`,
        name: `Camp ${idx}`,
        status: "ACTIVE",
        startAt: new Date(now - 3600_000).toISOString(),
        endAt: new Date(now + 48 * 3600_000).toISOString(),
        game: { id: `g-${idx}`, name: `Game ${idx}`, slug: `game-${idx}` }
      }));

      let currentStage2InFlight = 0;
      let peakStage2InFlight = 0;

      const boundedFetch = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
        const ops = JSON.parse(String(init?.body)) as Array<{
          operationName: string;
          variables?: { dropID?: string };
        }>;
        if (ops[0].operationName === "ViewerDropsDashboard") {
          return jsonResponse([
            { data: { currentUser: { id: "u1", login: "viewer", dropCampaigns: stage1Campaigns } } },
            { data: { currentUser: { id: "u1", inventory: { dropCampaignsInProgress: [], gameEventDrops: [] } } } }
          ]);
        }

        currentStage2InFlight += 1;
        peakStage2InFlight = Math.max(peakStage2InFlight, currentStage2InFlight);
        try {
          // Reverse delay slightly on earlier chunks to verify deterministic output ordering
          const firstId = ops[0].variables?.dropID ?? "";
          await new Promise((r) => setTimeout(r, firstId === "c-000" ? 15 : 5));
          return jsonResponse(
            ops.map((op) => ({
              data: {
                user: {
                  dropCampaign: {
                    id: op.variables?.dropID,
                    timeBasedDrops: [
                      {
                        id: `drop-${op.variables?.dropID}`,
                        name: "Reward",
                        requiredMinutesWatched: 60,
                        self: { currentMinutesWatched: 0, isClaimed: false }
                      }
                    ]
                  }
                }
              }
            }))
          );
        } finally {
          currentStage2InFlight -= 1;
        }
      });

      const res = await fetchCampaignsWithDiagnostics(
        "tok",
        boundedFetch as unknown as typeof fetch
      );
      expect(peakStage2InFlight).toBe(MAX_STAGE2_CONCURRENCY);
      expect(res.partialFailure).toBe(false);
      expect(res.campaigns).toHaveLength(totalCampaigns);
      expect(res.campaigns.map((c) => c.id)).toEqual(stage1Campaigns.map((c) => c.id));
      expect(res.campaigns.every((c) => c.watchDrops.length === 1)).toBe(true);

      // Fast-abort on 401 in Stage 2
      let stage2Calls = 0;
      const abortFetch = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
        const ops = JSON.parse(String(init?.body)) as Array<{ operationName: string }>;
        if (ops[0].operationName === "ViewerDropsDashboard") {
          return jsonResponse([
            { data: { currentUser: { id: "u1", login: "viewer", dropCampaigns: stage1Campaigns } } },
            { data: { currentUser: { id: "u1", inventory: { dropCampaignsInProgress: [], gameEventDrops: [] } } } }
          ]);
        }
        stage2Calls += 1;
        return jsonResponse({}, 401);
      });

      await expect(
        fetchCampaignsWithDiagnostics("tok", abortFetch as unknown as typeof fetch)
      ).rejects.toMatchObject({ authState: "logged_out" });
      // At most the initial concurrent batch (<= MAX_STAGE2_CONCURRENCY) runs before aborting
      expect(stage2Calls).toBeLessThanOrEqual(MAX_STAGE2_CONCURRENCY);
    });
  });

  describe("2. Background SW Concurrency, Cold-Wake Hydration & Error Boundaries", () => {
    it("does NOT drop concurrent external tdt_games_* or tdt_settings writes during an in-flight runCampaignScan", async () => {
      const now = Date.now();
      const env = createChromeEnv({
        games: []
      });
      vi.stubGlobal("chrome", env.chromeMock);

      let resolveFetch!: (r: Response) => void;
      vi.stubGlobal(
        "fetch",
        vi.fn(
          () =>
            new Promise<Response>((resolve) => {
              resolveFetch = resolve;
            })
        )
      );

      const bg = await import("../src/background/background");
      const scanPromise = bg.runCampaignScan("manual");
      await flushMicrotasks();

      // External write arrives while GQL fetch is still in flight
      const shards = packShards([
        makePref({ key: "valorant", displayName: "VALORANT", status: "followed", twitchGameId: "g-val" })
      ]);
      await env.syncArea.set({
        [GAMES_META_KEY]: { version: 2, shardCount: shards.length, updatedAt: now },
        [`${GAMES_SHARD_PREFIX}0`]: shards[0]
      });

      // Now complete scan with an active uncollected campaign for VALORANT
      resolveFetch(
        jsonResponse([
          {
            data: {
              currentUser: {
                id: "u1",
                login: "viewer",
                dropCampaigns: [
                  {
                    id: "c-val",
                    name: "VCT",
                    status: "ACTIVE",
                    startAt: new Date(now - 3600_000).toISOString(),
                    endAt: new Date(now + 72 * 3600_000).toISOString(),
                    game: { id: "g-val", name: "VALORANT", slug: "valorant" },
                    timeBasedDrops: [
                      {
                        id: "d1",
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
          { data: { currentUser: { id: "u1", inventory: { dropCampaignsInProgress: [], gameEventDrops: [] } } } }
        ])
      );
      await scanPromise;
      await flushMicrotasks();

      expect(env.chromeMock.action.setBadgeText).toHaveBeenLastCalledWith({ text: "1" });
    });

    it("hydrates missing shards into knownShards on MV3 cold-wake onStorageChanged", async () => {
      const now = Date.now();
      // Build 2 shards cleanly using many entries so shard 0 and shard 1 both exist
      const manyGames: GamePreference[] = [];
      for (let i = 0; i < 60; i += 1) {
        manyGames.push(
          makePref({
            key: `game-${String(i).padStart(2, "0")}-${"x".repeat(120)}`,
            displayName: `Game ${String(i).padStart(2, "0")} ${"X".repeat(120)}`,
            status: "followed",
            twitchGameId: `g-${i}`,
            updatedAt: 1000
          })
        );
      }
      const shards = packShards(manyGames);
      expect(shards.length).toBeGreaterThanOrEqual(2);

      const env = createChromeEnv({
        cache: {
          fetchedAt: now,
          source: "gql",
          authState: "authenticated",
          campaigns: [
            makeCampaign({
              id: "camp-shard-1",
              gameId: shards[1][0].twitchGameId!,
              gameName: shards[1][0].displayName
            })
          ]
        }
      });
      // Seed shard 0 & shard 1 directly in raw storage before cold import (knownShards starts empty)
      env.syncArea._raw.set(GAMES_META_KEY, {
        version: 2,
        shardCount: shards.length,
        updatedAt: 1000
      });
      shards.forEach((s, i) => env.syncArea._raw.set(`${GAMES_SHARD_PREFIX}${i}`, s));
      vi.stubGlobal("chrome", env.chromeMock);

      await import("../src/background/background");
      env.syncArea.get.mockClear();

      // Simulate cold-wake partial shard change on shard 1 + meta (shard 0 omitted from changes)
      const updatedShard1 = [...shards[1]];
      updatedShard1[0] = { ...updatedShard1[0], status: "followed", updatedAt: 2000 };
      const oldShard1 = [...shards[1]];
      oldShard1[0] = { ...oldShard1[0], status: "ignored", updatedAt: 1000 };

      for (const listener of env.storageListeners) {
        listener(
          {
            [GAMES_META_KEY]: {
              oldValue: { version: 2, shardCount: shards.length, updatedAt: 1000 },
              newValue: { version: 2, shardCount: shards.length, updatedAt: 2000 }
            },
            [`${GAMES_SHARD_PREFIX}1`]: {
              oldValue: oldShard1,
              newValue: updatedShard1
            }
          },
          "sync"
        );
      }
      await flushMicrotasks();

      // Cold wake fetched missing shard 0 once and seeded the newly followed campaign
      const getCalls = env.syncArea.get.mock.calls.map((c) => c[0]);
      expect(getCalls.some((arg) => Array.isArray(arg) && arg.includes(`${GAMES_SHARD_PREFIX}0`))).toBe(true);
      const notified = env.localArea._raw.get(NOTIFIED_CAMPAIGNS_KEY) as Record<string, number>;
      expect("camp-shard-1" in notified).toBe(true);

      // Second update to shard 1 should NOT re-fetch shard 0 because knownShards was hydrated
      env.syncArea.get.mockClear();
      for (const listener of env.storageListeners) {
        listener(
          {
            [GAMES_META_KEY]: {
              oldValue: { version: 2, shardCount: shards.length, updatedAt: 2000 },
              newValue: { version: 2, shardCount: shards.length, updatedAt: 3000 }
            },
            [`${GAMES_SHARD_PREFIX}1`]: {
              oldValue: updatedShard1,
              newValue: updatedShard1
            }
          },
          "sync"
        );
      }
      await flushMicrotasks();
      const secondGetCalls = env.syncArea.get.mock.calls.map((c) => c[0]);
      expect(secondGetCalls.some((arg) => Array.isArray(arg) && arg.includes(`${GAMES_SHARD_PREFIX}0`))).toBe(false);
    });

    it("alarm, cookie, notification, and storage event boundaries never emit unhandled rejections", async () => {
      const unhandled: unknown[] = [];
      const onUnhandled = (reason: unknown) => {
        unhandled.push(reason);
      };
      nodeProcess.on("unhandledRejection", onUnhandled);

      try {
        const env = createChromeEnv();
        env.localArea.get.mockRejectedValue(new Error("local storage unavailable"));
        env.localArea.set.mockRejectedValue(new Error("local storage write error"));
        env.syncArea.get.mockRejectedValue(new Error("sync unavailable"));
        env.chromeMock.cookies.get.mockRejectedValue(new Error("cookies unavailable"));
        env.chromeMock.notifications.clear.mockRejectedValue(new Error("clear failed"));
        env.chromeMock.tabs.query.mockRejectedValue(new Error("tabs unavailable"));
        vi.stubGlobal("chrome", env.chromeMock);

        const bg = await import("../src/background/background");

        for (const listener of env.alarmListeners) {
          listener({
            name: bg.BADGE_REFRESH_ALARM_NAME,
            scheduledTime: Date.now(),
            persistAcrossSessions: true
          } as chrome.alarms.Alarm);
          listener({
            name: "tdt-periodic-scan",
            scheduledTime: Date.now(),
            persistAcrossSessions: true
          } as chrome.alarms.Alarm);
        }
        for (const listener of env.notificationClickListeners) {
          listener("camp-missing");
        }
        for (const listener of env.cookieChangeListeners) {
          listener({
            removed: false,
            cause: "explicit",
            cookie: {
              name: "auth-token",
              value: "abc",
              domain: ".twitch.tv",
              hostOnly: false,
              path: "/",
              secure: true,
              httpOnly: false,
              sameSite: "unspecified",
              session: false,
              storeId: "0"
            }
          });
        }
        for (const listener of env.storageListeners) {
          listener({ [SETTINGS_KEY]: { oldValue: undefined, newValue: { scanIntervalMinutes: 15 } } }, "sync");
        }

        await flushMicrotasks(10);
        expect(unhandled).toEqual([]);
      } finally {
        nodeProcess.off("unhandledRejection", onUnhandled);
      }
    });
  });

  describe("3. Content Script Resilience & XSS Safety", () => {
    it("invalidates hydrated snapshot off /drops/campaigns, reuses snapshot on MutationObserver vs fresh read on reconcilePage(), and handles malformed deep links", async () => {
      const env = createChromeEnv({
        games: [makePref({ key: "valorant", displayName: "VALORANT", status: "followed" })]
      });
      vi.stubGlobal("chrome", env.chromeMock);
      window.history.replaceState(null, "", "/drops/campaigns");
      document.body.innerHTML = `
        <main>
          <div class="accordion-item" data-testid="row-0">
            <button aria-expanded="false">
              <img src="box.jpg" alt="VALORANT" />
              <h3>VALORANT</h3>
              <span>Dec 20 - Dec 30</span>
            </button>
          </div>
        </main>
      `;

      const content = await import("../src/content/content");
      cleanups.push(() => content.cleanupContentScript());
      await content.reconcilePage();

      // MutationObserver debounced reconcile reuses hydratedSnapshot (0 storage reads)
      env.syncArea.get.mockClear();
      env.localArea.get.mockClear();

      const mainEl = document.querySelector("main")!;
      const extraRow = document.createElement("div");
      extraRow.innerHTML = `
        <button aria-expanded="false">
          <img src="box2.jpg" alt="Rust" />
          <h3>Rust</h3>
          <span>Dec 20 - Dec 30</span>
        </button>
      `;
      mainEl.appendChild(extraRow);

      await new Promise((r) => setTimeout(r, 140));
      expect(env.syncArea.get).not.toHaveBeenCalled();
      expect(env.localArea.get).not.toHaveBeenCalled();
      expect(extraRow.querySelector(".tdt-row-controls")).not.toBeNull();

      // Explicit reconcilePage() performs fresh reads
      await content.reconcilePage();
      expect(env.syncArea.get).toHaveBeenCalled();
      expect(env.localArea.get).toHaveBeenCalled();

      // Navigate off /drops/campaigns, fire storage.onChanged, then navigate back -> reads updated prefs
      window.history.pushState(null, "", "/directory");
      content.handleRouteChange();
      await env.syncArea.set({
        [GAMES_META_KEY]: { version: 2, shardCount: 1, updatedAt: Date.now() },
        [`${GAMES_SHARD_PREFIX}0`]: [
          makePref({ key: "valorant", displayName: "VALORANT", status: "ignored" })
        ]
      });
      window.history.pushState(null, "", "/drops/campaigns");
      content.handleRouteChange();
      await flushMicrotasks();

      const row0 = document.querySelector<HTMLElement>('[data-testid="row-0"]')!;
      expect(row0.classList.contains("tdt-hidden-row")).toBe(true);

      // Malformed #tdt- deep-link hashes ignored safely
      expect(content.extractDeepLinkTarget("#tdt-game=%E0%A4%A")).toBeNull();
      expect(content.extractDeepLinkTarget("#tdt-game=")).toBeNull();
      expect(content.extractDeepLinkTarget("#tdt-game=!!!")).toBeNull();
      expect(content.extractDeepLinkTarget("#other=1")).toBeNull();
    });

    it("shows .tdt-toast on SyncQuotaError and renders XSS payloads strictly as text", async () => {
      const xssGameName = '<img src=x onerror=alert(1)> Game';
      const xssCampaignName = '<script>alert("xss")</script> Drops';
      const env = createChromeEnv({
        cache: {
          fetchedAt: Date.now(),
          source: "gql",
          authState: "authenticated",
          campaigns: [
            makeCampaign({
              id: "xss-camp",
              name: xssCampaignName,
              gameId: "g-xss",
              gameKey: normalizeGameKey(xssGameName),
              gameName: xssGameName
            })
          ]
        }
      });
      vi.stubGlobal("chrome", env.chromeMock);
      window.history.replaceState(null, "", "/drops/campaigns");
      document.body.innerHTML = `
        <main>
          <div class="accordion-item" data-testid="row-xss">
            <button aria-expanded="false">
              <img src="box.jpg" alt="box" />
              <h3></h3>
              <p></p>
              <span>Dec 20 - Dec 30</span>
            </button>
          </div>
        </main>
      `;
      document.querySelector("h3")!.textContent = xssGameName;
      document.querySelector("p")!.textContent = xssCampaignName;

      const content = await import("../src/content/content");
      cleanups.push(() => content.cleanupContentScript());
      await content.reconcilePage();

      const controls = document.querySelector(".tdt-row-controls")!;
      expect(controls.querySelector("script")).toBeNull();
      expect(controls.querySelector("img")).toBeNull();
      expect(controls.querySelector(".tdt-row-game-name")?.textContent).toBe(xssGameName);

      // Force SyncQuotaError when toggling Follow -> renders .tdt-toast via textContent
      env.syncArea.set.mockRejectedValueOnce(new SyncQuotaError("Quota exceeded <script>alert(1)</script>"));
      controls.querySelector<HTMLButtonElement>(".tdt-btn-follow")!.click();
      await flushMicrotasks();

      const toast = document.querySelector(".tdt-toast")!;
      expect(toast).not.toBeNull();
      expect(toast.querySelector("script")).toBeNull();
      expect(toast.querySelector(".tdt-toast-message")?.textContent?.toLowerCase()).toContain(
        "quota exceeded"
      );
    });
  });

  describe("4. Popup & Options Resilience, Sequence Guards & XSS Safety", () => {
    it("Popup monotonic renderSeq prevents stale async storage reads from overwriting newer UI & ignores tdt_notified_campaigns* changes", async () => {
      loadBodyHtml(POPUP_HTML);
      const now = Date.now();
      const env = createChromeEnv({
        games: [makePref({ key: "first", displayName: "First Game", status: "followed", twitchGameId: "g1" })],
        cache: {
          fetchedAt: now,
          source: "gql",
          authState: "authenticated",
          campaigns: [makeCampaign({ id: "c1", gameId: "g1", gameKey: "first", gameName: "First Game" })]
        }
      });

      // Make first get() call slow so a subsequent storage change completes first
      const origGet = env.localArea.get;
      let releaseFirstLocalRead!: () => void;
      let callCount = 0;
      env.localArea.get = vi.fn(async (keys) => {
        callCount += 1;
        if (callCount === 1) {
          await new Promise<void>((r) => {
            releaseFirstLocalRead = r;
          });
        }
        return origGet(keys);
      });
      vi.stubGlobal("chrome", env.chromeMock);

      await import("../src/popup/popup");
      await flushMicrotasks();

      // Trigger newer storage update before slow initial read resolves
      await env.localArea.set({
        [CAMPAIGN_CACHE_KEY]: {
          fetchedAt: now + 1000,
          source: "gql",
          authState: "authenticated",
          campaigns: [makeCampaign({ id: "c2", gameId: "g1", gameKey: "first", gameName: "Newer Title" })]
        }
      });
      await flushMicrotasks();

      // Now release the stale first read
      releaseFirstLocalRead();
      await flushMicrotasks();

      expect(document.querySelector("#campaigns-list .campaign-game")?.textContent).toBe(
        "Newer Title"
      );

      // Unrelated tdt_notified_campaigns* local change does NOT trigger re-render reads
      env.syncArea.get.mockClear();
      env.localArea.get.mockClear();
      await env.localArea.set({ [NOTIFIED_CAMPAIGNS_KEY]: { c2: now } });
      await flushMicrotasks();
      expect(env.syncArea.get).not.toHaveBeenCalled();
      expect(env.localArea.get).not.toHaveBeenCalled();
    });

    it("Popup & Options render untrusted XSS payloads strictly as text without injecting HTML elements", async () => {
      const xssGame = '<img src=x onerror=alert(1)>';
      const xssCampaign = '<script>alert(2)</script>';
      const xssError = '<img src=x onerror=alert(3)> error';

      loadBodyHtml(POPUP_HTML);
      const env = createChromeEnv({
        games: [makePref({ key: normalizeGameKey(xssGame), displayName: xssGame, status: "followed", twitchGameId: "gx" })],
        cache: {
          fetchedAt: Date.now(),
          source: "gql",
          authState: "authenticated",
          partialFailure: true,
          warningMessage: xssError,
          campaigns: [
            makeCampaign({
              id: "cx",
              name: xssCampaign,
              gameId: "gx",
              gameKey: normalizeGameKey(xssGame),
              gameName: xssGame
            })
          ]
        }
      });
      vi.stubGlobal("chrome", env.chromeMock);
      await import("../src/popup/popup");
      await flushMicrotasks();

      expect(document.getElementById("auth-banner")?.querySelector("img")).toBeNull();
      expect(document.getElementById("auth-banner")?.textContent).toBe(xssError);
      const list = document.getElementById("campaigns-list")!;
      expect(list.querySelector("img")).toBeNull();
      expect(list.querySelector("script")).toBeNull();
      expect(list.querySelector(".campaign-game")?.textContent).toBe(xssGame);
      expect(list.querySelector(".campaign-name")?.textContent).toBe(xssCampaign);

      // Options page XSS check
      vi.resetModules();
      loadBodyHtml(OPTIONS_HTML);
      vi.stubGlobal("chrome", env.chromeMock);
      await import("../src/options/options");
      await flushMicrotasks();

      const followedList = document.getElementById("followed-list")!;
      expect(followedList.querySelector("img")).toBeNull();
      expect(followedList.querySelector("script")).toBeNull();
      expect(followedList.querySelector(".game-name")?.textContent).toBe(xssGame);
    });

    it("Options rejects invalid Backup JSON, reverts UI on settings write error, and prevents stale loadSeq overwrites", async () => {
      loadBodyHtml(OPTIONS_HTML);
      const env = createChromeEnv({
        settings: { enableFiltering: true, enableNotifications: false, scanIntervalMinutes: 30 },
        games: [makePref({ key: "valorant", displayName: "VALORANT", status: "followed" })]
      });

      // Delay initial getGamePreferences so a newer onStorageChanged wins
      const origSyncGet = env.syncArea.get;
      let releaseSlowPrefs!: () => void;
      let syncGetCalls = 0;
      env.syncArea.get = vi.fn(async (keys) => {
        syncGetCalls += 1;
        if (syncGetCalls === 2) {
          await new Promise<void>((r) => {
            releaseSlowPrefs = r;
          });
        }
        return origSyncGet(keys);
      });
      vi.stubGlobal("chrome", env.chromeMock);

      const { parseAndValidateBackup } = await import("../src/options/options");
      await flushMicrotasks();

      // Newer update arrives via storage change
      const newerShards = packShards([
        makePref({ key: "rust", displayName: "Rust", status: "followed" })
      ]);
      await env.syncArea.set({
        [GAMES_META_KEY]: { version: 2, shardCount: 1, updatedAt: Date.now() },
        [`${GAMES_SHARD_PREFIX}0`]: newerShards[0]
      });
      await flushMicrotasks();
      releaseSlowPrefs();
      await flushMicrotasks();

      expect(document.querySelector("#followed-list .game-name")?.textContent).toBe("Rust");

      // Invalid Backup JSON cases
      const invalidInputs = [
        "{not-json",
        "[]",
        JSON.stringify({ version: 1, games: [] }),
        JSON.stringify({ version: 2, games: "not-array" }),
        JSON.stringify({ version: 2, games: [{ displayName: "", status: "followed" }] }),
        JSON.stringify({ version: 2, games: [{ displayName: "Game", status: "bad" }] }),
        JSON.stringify({ version: 2, games: [], settings: "invalid" })
      ];
      for (const bad of invalidInputs) {
        expect(() => parseAndValidateBackup(bad)).toThrow();
      }

      // File import UI shows #backup-feedback.is-error without modifying existing games
      const importInput = document.getElementById("import-input") as HTMLInputElement;
      const badFile = { text: async () => "{bad" } as unknown as File;
      Object.defineProperty(importInput, "files", { value: [badFile], configurable: true });
      importInput.dispatchEvent(new Event("change"));
      await flushMicrotasks();
      const backupFeedback = document.getElementById("backup-feedback")!;
      expect(backupFeedback.hidden).toBe(false);
      expect(backupFeedback.classList.contains("is-error")).toBe(true);
      expect(document.querySelector("#followed-list .game-name")?.textContent).toBe("Rust");

      // Settings write error reverts checkbox & select back to persisted state
      const filteringInput = document.getElementById("enable-filtering") as HTMLInputElement;
      const intervalSelect = document.getElementById("scan-interval") as HTMLSelectElement;
      env.syncArea.set.mockRejectedValueOnce(new Error("Sync write rejected"));
      filteringInput.checked = false;
      filteringInput.dispatchEvent(new Event("change"));
      await flushMicrotasks();
      expect(filteringInput.checked).toBe(true);

      env.syncArea.set.mockRejectedValueOnce(new Error("Sync write rejected"));
      intervalSelect.value = "60";
      intervalSelect.dispatchEvent(new Event("change"));
      await flushMicrotasks();
      expect(intervalSelect.value).toBe("30");
    });
  });

  describe("5. Build, Bundle Format & Packaging Edge Cases", () => {
    it("manifestVersion handles 4-segment versions, 65535 boundaries, missing version field, and invalid dates", () => {
      expect(buildVersion("1.2.3.4", { isRelease: false, commitCount: 99 })).toBe("1.2.3.4");
      expect(buildVersion("0.3.65535", { isRelease: false, commitCount: 65535 })).toBe("0.3.65535.65535");
      expect(() => buildVersion("0.3.65536", { isRelease: true, commitCount: null })).toThrow();
      expect(() =>
        buildVersionName("0.3.0", { isRelease: false, sha: "abc", dirty: false, now: new Date("bad") })
      ).toThrow();

      const noVersionSource = { manifest_version: 3, name: "App" };
      const devManifest = buildManifest(noVersionSource, {
        baseVersion: "0.3.0",
        isRelease: false,
        sha: null,
        commitCount: 5,
        dirty: false,
        now: new Date(2026, 0, 2, 3, 4, 5)
      });
      expect(devManifest.version).toBe("0.3.0.5");
      expect(devManifest.version_name).toBe("0.3.0 (local • 03:04:05)");
      expect(devManifest.name).toBe("App (Dev)");

      const relManifest = buildManifest(
        { manifest_version: 3, name: "App", version: "0.3.0", version_name: "stale" },
        { baseVersion: "0.3.0", isRelease: true, sha: "abc", commitCount: 5, dirty: true }
      );
      expect(relManifest.version).toBe("0.3.0");
      expect("version_name" in relManifest).toBe(false);
      expect(relManifest.name).toBe("App");
    });

    it("sanitizeFixture handles circular refs, nested user fields, and DOM event/script stripping", () => {
      const circular: Record<string, unknown> = {
        auth_token: "secret",
        currentUser: { id: "12345", login: "real_user", displayName: "Real User" }
      };
      circular.self = circular;

      const sanitizedGql = sanitizeGqlFixture(circular) as Record<string, unknown>;
      expect(sanitizedGql.auth_token).toBe("[REDACTED]");
      expect(sanitizedGql.self).toBe("[CIRCULAR]");
      expect(sanitizedGql.currentUser).toEqual({
        id: "redacted-user-id",
        login: "redacted_viewer",
        displayName: "Redacted Viewer"
      });

      const dirtyDom = `
        <html><body>
          <nav>Ignore me</nav>
          <main data-auth-token="oauth:supersecrettoken123">
            <!-- comment -->
            <script>evil()</script>
            <style>.x{}</style>
            <a href="javascript:alert(1)" onclick="steal()">Link</a>
          </main>
        </body></html>
      `;
      const cleanDom = sanitizeDomFixture(dirtyDom);
      expect(cleanDom.startsWith("<main")).toBe(true);
      expect(cleanDom).not.toContain("<script");
      expect(cleanDom).not.toContain("<style");
      expect(cleanDom).not.toContain("onclick=");
      expect(cleanDom).not.toContain("data-auth-token");
      expect(cleanDom).not.toContain("javascript:");
      expect(cleanDom).not.toContain("supersecrettoken123");
    });

    it("build.mjs emits IIFE content.js, ESM background/popup/options, and stamps dev vs clean release manifests", () => {
      const tmpRoot = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), "tdt-build-test-"));
      try {
        for (const dir of ["src", "scripts", "icons"]) {
          nodeFs.cpSync(nodePath.join(ROOT_DIR, dir), nodePath.join(tmpRoot, dir), { recursive: true });
        }
        nodeFs.cpSync(nodePath.join(ROOT_DIR, "package.json"), nodePath.join(tmpRoot, "package.json"));
        nodeFs.cpSync(nodePath.join(ROOT_DIR, "manifest.json"), nodePath.join(tmpRoot, "manifest.json"));
        nodeFs.symlinkSync(
          nodePath.join(ROOT_DIR, "node_modules"),
          nodePath.join(tmpRoot, "node_modules"),
          "dir"
        );

        const sourceManifestBefore = nodeFs.readFileSync(nodePath.join(tmpRoot, "manifest.json"), "utf8");

        // 1. Dev build
        nodeChildProcess.execFileSync(nodeProcess.execPath, ["scripts/build.mjs"], {
          cwd: tmpRoot,
          stdio: "pipe"
        });

        const devDistDir = nodePath.join(tmpRoot, "dist");
        const contentJs = nodeFs.readFileSync(nodePath.join(devDistDir, "content.js"), "utf8");
        expect(contentJs).toMatch(/^\s*(?:"use strict";\s*)?\(\(\)\s*=>\s*\{/);
        expect(contentJs).not.toMatch(/^\s*export\s+/m);

        for (const esmFile of ["background.js", "popup/popup.js", "options/options.js"]) {
          expect(nodeFs.existsSync(nodePath.join(devDistDir, esmFile))).toBe(true);
        }

        const devManifest = JSON.parse(
          nodeFs.readFileSync(nodePath.join(devDistDir, "manifest.json"), "utf8")
        ) as Record<string, unknown>;
        expect(devManifest.name).toBe("Twitch Drop Tracker (Dev)");
        expect(typeof devManifest.version_name).toBe("string");
        expect(nodeFs.readFileSync(nodePath.join(tmpRoot, "manifest.json"), "utf8")).toBe(
          sourceManifestBefore
        );

        // 2. Release build
        nodeChildProcess.execFileSync(nodeProcess.execPath, ["scripts/build.mjs", "--release"], {
          cwd: tmpRoot,
          stdio: "pipe"
        });

        const relManifest = JSON.parse(
          nodeFs.readFileSync(nodePath.join(devDistDir, "manifest.json"), "utf8")
        ) as Record<string, unknown>;
        expect(relManifest.name).toBe("Twitch Drop Tracker");
        expect(relManifest.version).toBe("0.3.0");
        expect("version_name" in relManifest).toBe(false);
        expect(nodeFs.existsSync(nodePath.join(devDistDir, "content.js.map"))).toBe(false);
      } finally {
        nodeFs.rmSync(tmpRoot, { recursive: true, force: true });
      }
    });
  });
});
