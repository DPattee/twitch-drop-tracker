// @vitest-environment jsdom
/// <reference types="vite/client" />
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import optionsHtmlRaw from "../src/options/options.html?raw";
import popupHtmlRaw from "../src/popup/popup.html?raw";
import {
  ENDING_SOON_MS,
  evaluateCampaign
} from "../src/shared/campaignEvaluator";
import type { RuntimeRequest } from "../src/shared/messages";
import { normalizeGameKey } from "../src/shared/normalize";
import {
  CAMPAIGN_CACHE_INCOGNITO_KEY,
  CAMPAIGN_CACHE_KEY,
  GAMES_META_KEY,
  GAMES_SHARD_PREFIX,
  NOTIFIED_CAMPAIGNS_INCOGNITO_KEY,
  NOTIFIED_CAMPAIGNS_KEY,
  SETTINGS_KEY,
  getNotifiedCampaignIds,
  markCampaignsNotified,
  packShards,
  pruneNotifiedMap,
  withNotifiedLock
} from "../src/shared/storage";
import {
  TwitchGqlError,
  fetchCampaignsWithDiagnostics
} from "../src/shared/twitchGql";
import type {
  CampaignCache,
  CampaignSnapshot,
  ExtensionSettings,
  GamePreference,
  WatchDropStatus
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

const nodeFs = (await import("node:fs" as string)) as {
  readFileSync(filePath: string, encoding: string): string;
  readdirSync(dirPath: string): string[];
  statSync(filePath: string): { isDirectory(): boolean };
};
const nodePath = (await import("node:path" as string)) as {
  resolve(...segments: string[]): string;
  join(...segments: string[]): string;
};
const nodeProcess = (
  globalThis as unknown as { process: { cwd(): string } }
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
  const now = Date.now();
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

function createChromeEnv(options?: {
  inIncognitoContext?: boolean;
  settings?: Partial<ExtensionSettings>;
  games?: GamePreference[];
  cache?: CampaignCache | null;
}) {
  const storageListeners = new Set<StorageChangeListener>();
  const runtimeMessageListeners = new Set<RuntimeMessageListener>();
  const installedListeners = new Set<() => void>();
  const startupListeners = new Set<() => void>();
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
    seedGamesInSync(syncArea, options.games);
  }
  if (options?.cache) {
    const cacheKey = options.inIncognitoContext
      ? CAMPAIGN_CACHE_INCOGNITO_KEY
      : CAMPAIGN_CACHE_KEY;
    localArea._raw.set(cacheKey, structuredClone(options.cache));
  }

  const alarmsMap = new Map<string, chrome.alarms.Alarm>();

  const chromeMock = {
    extension: {
      inIncognitoContext: Boolean(options?.inIncognitoContext)
    },
    runtime: {
      onInstalled: {
        addListener: vi.fn((cb: () => void) => installedListeners.add(cb))
      },
      onStartup: {
        addListener: vi.fn((cb: () => void) => startupListeners.add(cb))
      },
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
      get: vi.fn(async (name: string) => alarmsMap.get(name)),
      create: vi.fn(
        async (
          name: string,
          info: chrome.alarms.AlarmCreateInfo
        ): Promise<void> => {
          alarmsMap.set(name, {
            name,
            scheduledTime: info.when ?? Date.now() + (info.periodInMinutes ?? 0) * 60_000,
            periodInMinutes: info.periodInMinutes,
            persistAcrossSessions: true
          } as chrome.alarms.Alarm);
        }
      ),
      clear: vi.fn(async (name: string) => alarmsMap.delete(name))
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
      getAllCookieStores: vi.fn(async () => [
        { id: options?.inIncognitoContext ? "1" : "0", tabIds: [] as number[] }
      ]),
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
    alarmsMap,
    storageListeners,
    runtimeMessageListeners,
    installedListeners,
    startupListeners,
    alarmListeners,
    notificationClickListeners,
    cookieChangeListeners,
    dispatchRuntimeMessage(msg: RuntimeRequest): Promise<unknown> {
      return new Promise((resolve) => {
        let pendingAsync = false;
        for (const listener of runtimeMessageListeners) {
          let responded = false;
          const asyncResp = listener(msg, {} as chrome.runtime.MessageSender, (res) => {
            responded = true;
            resolve(res);
          });
          if (responded) {
            return;
          }
          if (asyncResp === true) {
            pendingAsync = true;
          }
        }
        if (!pendingAsync) {
          resolve(undefined);
        }
      });
    }
  };
}

function buildCampaignsDom(
  rows: Array<{ gameName: string; campaignName: string; dateText: string }>
): void {
  const rowsHtml = rows
    .map(
      (row, idx) => `
      <div class="accordion-item" data-testid="row-${idx}">
        <button aria-expanded="false">
          <img src="box-${idx}.jpg" alt="${row.gameName}" />
          <div>
            <h3>${row.gameName}</h3>
            <p>${row.campaignName}</p>
            <span>${row.dateText}</span>
          </div>
        </button>
      </div>
    `
    )
    .join("\n");

  document.body.innerHTML = `
    <main>
      <h1>Drops &amp; Rewards</h1>
      <section>
        <h2>All Campaigns</h2>
        ${rowsHtml}
      </section>
    </main>
  `;
}

function jsonResponse(body: unknown, status = 200, headers?: Record<string, string>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...headers }
  });
}

describe("M2 Acceptance & Regression Suite", () => {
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

  describe("1. Design Doc Acceptance (REQ-01 through REQ-09)", () => {
    it("REQ-01 & REQ-02: hides ignored rows when enableFiltering is true, renders Follow/Ignore controls, enforces mutual exclusivity, and stops accordion propagation", async () => {
      const env = createChromeEnv({
        settings: { enableFiltering: true },
        games: [
          makePref({ key: "ignored game", displayName: "Ignored Game", status: "ignored" })
        ]
      });
      vi.stubGlobal("chrome", env.chromeMock);
      window.history.replaceState(null, "", "/drops/campaigns");

      buildCampaignsDom([
        { gameName: "Ignored Game", campaignName: "Spring Drops", dateText: "Dec 20 - Dec 30" },
        { gameName: "VALORANT", campaignName: "VCT Drops", dateText: "Dec 20 - Dec 30" }
      ]);

      const content = await import("../src/content/content");
      cleanups.push(() => content.cleanupContentScript());
      await content.reconcilePage();

      const ignoredRow = document.querySelector<HTMLElement>('[data-testid="row-0"]')!;
      const valorantRow = document.querySelector<HTMLElement>('[data-testid="row-1"]')!;
      expect(ignoredRow.classList.contains("tdt-hidden-row")).toBe(true);
      expect(valorantRow.classList.contains("tdt-hidden-row")).toBe(false);

      // Verify .tdt-row-controls and .tdt-row-game-label
      const valControls = valorantRow.querySelector<HTMLElement>(".tdt-row-controls")!;
      expect(valControls).not.toBeNull();
      expect(valControls.querySelector(".tdt-row-game-label")?.textContent).toContain("VALORANT");

      const followBtn = valControls.querySelector<HTMLButtonElement>(".tdt-btn-follow")!;
      const ignoreBtn = valControls.querySelector<HTMLButtonElement>(".tdt-btn-ignore")!;
      const accordionBtn = valorantRow.querySelector<HTMLButtonElement>("button[aria-expanded]")!;

      const accordionSpy = vi.fn();
      for (const evtName of ["click", "mousedown", "pointerdown", "pointerup", "keydown"]) {
        accordionBtn.addEventListener(evtName, accordionSpy);
      }

      // Test mousedown, pointerdown, pointerup, click, Enter, Space never propagate to Twitch accordion
      for (const evtName of ["mousedown", "pointerdown", "pointerup"]) {
        followBtn.dispatchEvent(new MouseEvent(evtName, { bubbles: true, cancelable: true }));
      }
      followBtn.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })
      );
      await flushMicrotasks();
      expect(accordionSpy).not.toHaveBeenCalled();
      expect(followBtn.getAttribute("aria-pressed")).toBe("true");
      expect(followBtn.textContent).toBe("Following");
      expect(ignoreBtn.getAttribute("aria-pressed")).toBe("false");

      // Mutual exclusivity via Space key on Ignore
      ignoreBtn.dispatchEvent(
        new KeyboardEvent("keydown", { key: " ", bubbles: true, cancelable: true })
      );
      await flushMicrotasks();
      expect(accordionSpy).not.toHaveBeenCalled();
      expect(valorantRow.classList.contains("tdt-hidden-row")).toBe(true);

      // Disable enableFiltering -> ignored rows appear
      await env.syncArea.set({
        [SETTINGS_KEY]: {
          enableFiltering: false,
          enableNotifications: false,
          scanIntervalMinutes: 30
        }
      });
      await content.reconcilePage();
      expect(ignoredRow.classList.contains("tdt-hidden-row")).toBe(false);
      expect(valorantRow.classList.contains("tdt-hidden-row")).toBe(false);
    });

    it("REQ-03: enforces temporary toggle mutual exclusivity in popup & content, resets on SPA exit, and unhides on deep-link scrollToGame", async () => {
      // Part A: Content script in-memory state + SPA exit reset + scrollToGame unhide
      const env = createChromeEnv({
        games: [
          makePref({ key: "ignored game", displayName: "Ignored Game", status: "ignored" }),
          makePref({ key: "followed game", displayName: "Followed Game", status: "followed" })
        ]
      });
      vi.stubGlobal("chrome", env.chromeMock);
      window.history.replaceState(null, "", "/drops/campaigns");
      buildCampaignsDom([
        { gameName: "Ignored Game", campaignName: "Camp A", dateText: "Dec 20 - Dec 30" },
        { gameName: "Followed Game", campaignName: "Camp B", dateText: "Dec 20 - Dec 30" },
        { gameName: "Neutral Game", campaignName: "Camp C", dateText: "Dec 20 - Dec 30" }
      ]);

      const content = await import("../src/content/content");
      cleanups.push(() => content.cleanupContentScript());
      await content.reconcilePage();

      const ignoredRow = document.querySelector<HTMLElement>('[data-testid="row-0"]')!;
      const followedRow = document.querySelector<HTMLElement>('[data-testid="row-1"]')!;
      const neutralRow = document.querySelector<HTMLElement>('[data-testid="row-2"]')!;
      ignoredRow.scrollIntoView = vi.fn();

      // Enable tempOnlyFollowed -> neutral & ignored hidden
      const onlyFollowedRes = (await env.dispatchRuntimeMessage({
        type: "SET_TEMP_ONLY_FOLLOWED",
        enabled: true
      })) as { tempOnlyFollowed: boolean; tempShowHidden: boolean };
      expect(onlyFollowedRes.tempOnlyFollowed).toBe(true);
      expect(onlyFollowedRes.tempShowHidden).toBe(false);
      expect(ignoredRow.classList.contains("tdt-hidden-row")).toBe(true);
      expect(neutralRow.classList.contains("tdt-hidden-row")).toBe(true);
      expect(followedRow.classList.contains("tdt-hidden-row")).toBe(false);

      // Enable tempShowHidden -> mutually exclusive clears tempOnlyFollowed and reveals ignored
      const showHiddenRes = (await env.dispatchRuntimeMessage({
        type: "SET_TEMP_SHOW_HIDDEN",
        enabled: true
      })) as { tempOnlyFollowed: boolean; tempShowHidden: boolean };
      expect(showHiddenRes.tempShowHidden).toBe(true);
      expect(showHiddenRes.tempOnlyFollowed).toBe(false);
      expect(ignoredRow.classList.contains("tdt-temp-revealed")).toBe(true);
      expect(ignoredRow.querySelector(".tdt-pill-hidden")?.textContent).toBe("Hidden");
      expect(neutralRow.classList.contains("tdt-hidden-row")).toBe(false);

      // SPA route leave and return resets both temp flags in memory
      window.history.pushState(null, "", "/directory");
      content.handleRouteChange();
      window.history.pushState(null, "", "/drops/campaigns");
      content.handleRouteChange();
      await flushMicrotasks();

      const statusAfterReturn = (await env.dispatchRuntimeMessage({
        type: "GET_PAGE_STATUS"
      })) as { tempOnlyFollowed: boolean; tempShowHidden: boolean };
      expect(statusAfterReturn.tempShowHidden).toBe(false);
      expect(statusAfterReturn.tempOnlyFollowed).toBe(false);
      expect(ignoredRow.classList.contains("tdt-hidden-row")).toBe(true);

      // Deep-link scrollToGame on hidden ignored row while tempOnlyFollowed is active clears tempOnlyFollowed & sets tempShowHidden
      await env.dispatchRuntimeMessage({
        type: "SET_TEMP_ONLY_FOLLOWED",
        enabled: true
      });
      const scrolled = await content.scrollToGame("ignored game");
      expect(scrolled).toBe(true);
      const statusAfterDeepLink = (await env.dispatchRuntimeMessage({
        type: "GET_PAGE_STATUS"
      })) as { tempOnlyFollowed: boolean; tempShowHidden: boolean };
      expect(statusAfterDeepLink.tempOnlyFollowed).toBe(false);
      expect(statusAfterDeepLink.tempShowHidden).toBe(true);
      expect(ignoredRow.classList.contains("tdt-temp-revealed")).toBe(true);
      expect(ignoredRow.classList.contains("tdt-focus-pulse")).toBe(true);
      expect(ignoredRow.scrollIntoView).toHaveBeenCalled();

      // Part B: Popup UI temporary toggle controls reflect mutual exclusivity & labels
      vi.resetModules();
      loadBodyHtml(POPUP_HTML);
      const popupEnv = createChromeEnv();
      let currentPageStatus = {
        ok: true as const,
        url: "https://www.twitch.tv/drops/campaigns",
        pathname: "/drops/campaigns",
        isDropsCampaignsPage: true,
        hiddenCount: 2,
        visibleCount: 4,
        followedCount: 1,
        nonFollowedCount: 3,
        tempShowHidden: false,
        tempOnlyFollowed: false
      };
      popupEnv.chromeMock.tabs.query.mockResolvedValue([
        { id: 7, url: "https://www.twitch.tv/drops/campaigns" } as unknown as chrome.tabs.Tab
      ]);
      popupEnv.chromeMock.tabs.sendMessage.mockImplementation(
        async (_tabId: number, msg: RuntimeRequest) => {
          if (msg.type === "GET_PAGE_STATUS") {
            return currentPageStatus;
          }
          if (msg.type === "SET_TEMP_SHOW_HIDDEN") {
            currentPageStatus = {
              ...currentPageStatus,
              tempShowHidden: msg.enabled,
              tempOnlyFollowed: msg.enabled ? false : currentPageStatus.tempOnlyFollowed
            };
            return currentPageStatus;
          }
          if (msg.type === "SET_TEMP_ONLY_FOLLOWED") {
            currentPageStatus = {
              ...currentPageStatus,
              tempOnlyFollowed: msg.enabled,
              tempShowHidden: msg.enabled ? false : currentPageStatus.tempShowHidden
            };
            return currentPageStatus;
          }
          return undefined;
        }
      );
      vi.stubGlobal("chrome", popupEnv.chromeMock);
      await import("../src/popup/popup");
      await flushMicrotasks();

      const hiddenBtn = document.getElementById("toggle-hidden-btn") as HTMLButtonElement;
      const followedBtn = document.getElementById("toggle-followed-btn") as HTMLButtonElement;
      expect(hiddenBtn.disabled).toBe(false);
      expect(followedBtn.disabled).toBe(false);
      expect(hiddenBtn.textContent?.trim()).toBe("Temporarily show hidden (2)");

      hiddenBtn.click();
      await flushMicrotasks();
      expect(hiddenBtn.textContent?.trim()).toBe("Re-hide ignored (2)");
      expect(hiddenBtn.getAttribute("aria-pressed")).toBe("true");
      expect(followedBtn.getAttribute("aria-pressed")).toBe("false");

      followedBtn.click();
      await flushMicrotasks();
      expect(followedBtn.textContent?.trim()).toBe("Show all games");
      expect(followedBtn.getAttribute("aria-pressed")).toBe("true");
      expect(hiddenBtn.getAttribute("aria-pressed")).toBe("false");
    });

    it("REQ-04: Options page supports auto-save, live search, undo stack (including Clear All Games), and Backup v2 export/import", async () => {
      loadBodyHtml(OPTIONS_HTML);
      const now = Date.now();
      const env = createChromeEnv({
        settings: { enableFiltering: true, enableNotifications: false, scanIntervalMinutes: 30 },
        games: [
          makePref({ key: "valorant", displayName: "VALORANT", status: "followed", twitchGameId: "g1", updatedAt: 1000 }),
          makePref({ key: "rust", displayName: "Rust", status: "ignored", twitchGameId: "g2", updatedAt: 1000 })
        ],
        cache: {
          fetchedAt: now - 60_000,
          source: "gql",
          authState: "authenticated",
          campaigns: [
            makeCampaign({ id: "c1", gameId: "g1", gameName: "VALORANT" })
          ]
        }
      });
      vi.stubGlobal("chrome", env.chromeMock);

      const createObjectUrlSpy = vi.fn((_blob: Blob) => "blob:mock-backup");
      const revokeObjectUrlSpy = vi.fn();
      const origCreateObjectURL = URL.createObjectURL;
      const origRevokeObjectURL = URL.revokeObjectURL;
      URL.createObjectURL = createObjectUrlSpy;
      URL.revokeObjectURL = revokeObjectUrlSpy;
      cleanups.push(() => {
        URL.createObjectURL = origCreateObjectURL;
        URL.revokeObjectURL = origRevokeObjectURL;
      });

      const { parseAndValidateBackup } = await import("../src/options/options");
      await flushMicrotasks();

      // Auto-save settings
      const filteringInput = document.getElementById("enable-filtering") as HTMLInputElement;
      const intervalSelect = document.getElementById("scan-interval") as HTMLSelectElement;
      filteringInput.checked = false;
      filteringInput.dispatchEvent(new Event("change"));
      intervalSelect.value = "60";
      intervalSelect.dispatchEvent(new Event("change"));
      await flushMicrotasks();

      expect(env.syncArea._raw.get(SETTINGS_KEY)).toMatchObject({
        enableFiltering: false,
        scanIntervalMinutes: 60
      });
      expect((document.getElementById("save-indicator") as HTMLElement).hidden).toBe(false);

      // Active drop badge and live search
      expect(document.querySelector("#followed-list .badge-active")?.textContent).toBe("Active drop");
      const searchInput = document.getElementById("game-search") as HTMLInputElement;
      searchInput.value = "rust";
      searchInput.dispatchEvent(new Event("input"));
      expect(document.getElementById("followed-count")?.textContent).toBe("0 / 1");
      expect(document.getElementById("ignored-count")?.textContent).toBe("1 / 1");
      searchInput.value = "";
      searchInput.dispatchEvent(new Event("input"));

      // Clear All Games -> Undo restores all games
      (document.getElementById("clear-games-btn") as HTMLButtonElement).click();
      expect((document.getElementById("clear-confirm-box") as HTMLElement).hidden).toBe(false);
      (document.getElementById("clear-confirm-btn") as HTMLButtonElement).click();
      await flushMicrotasks();

      expect(document.getElementById("followed-count")?.textContent).toBe("0");
      expect(document.getElementById("ignored-count")?.textContent).toBe("0");
      expect((document.getElementById("undo-banner") as HTMLElement).hidden).toBe(false);

      (document.getElementById("undo-btn") as HTMLButtonElement).click();
      await flushMicrotasks();
      expect(document.getElementById("followed-count")?.textContent).toBe("1");
      expect(document.getElementById("ignored-count")?.textContent).toBe("1");

      // Export JSON
      let capturedBlob: Blob | null = null;
      createObjectUrlSpy.mockImplementation((blob: Blob) => {
        capturedBlob = blob;
        return "blob:mock-export";
      });
      (document.getElementById("export-btn") as HTMLButtonElement).click();
      expect(capturedBlob).not.toBeNull();
      const exportedText = await capturedBlob!.text();
      const parsedExport = parseAndValidateBackup(exportedText);
      expect(parsedExport.games).toHaveLength(2);
      expect(parsedExport.settings.scanIntervalMinutes).toBe(60);

      // Import JSON with clamped scanIntervalMinutes & newest-updatedAt conflict resolution
      const importJson = JSON.stringify({
        version: 2,
        exportedAt: new Date().toISOString(),
        settings: { enableFiltering: true, scanIntervalMinutes: 25 },
        games: [
          { key: "valorant", displayName: "VALORANT", status: "ignored", twitchGameId: "g1", updatedAt: 500 }, // older than 1000 -> ignored
          { key: "apex legends", displayName: "Apex Legends", status: "followed", updatedAt: 2000 }
        ]
      });
      const importInput = document.getElementById("import-input") as HTMLInputElement;
      const mockFile = { text: async () => importJson } as unknown as File;
      Object.defineProperty(importInput, "files", { value: [mockFile], configurable: true });
      importInput.dispatchEvent(new Event("change"));
      await flushMicrotasks();

      expect(document.getElementById("followed-count")?.textContent).toBe("2");
      expect(env.syncArea._raw.get(SETTINGS_KEY)).toMatchObject({
        enableFiltering: true,
        scanIntervalMinutes: 30 // 25 clamped to 30
      });
    });

    it("REQ-05: Popup sorts active followed campaigns, dispatches FOCUS_OR_OPEN_CAMPAIGNS with campaignId, supports Watch fallback URL & Inventory link", async () => {
      loadBodyHtml(POPUP_HTML);
      const now = Date.now();

      const env = createChromeEnv({
        games: [
          makePref({ key: "soon", displayName: "Soon Game", status: "followed", twitchGameId: "g-soon", slug: "soon-slug" }),
          makePref({ key: "later", displayName: "Later Game", status: "followed", twitchGameId: "g-later" }),
          makePref({ key: "done", displayName: "Done Game", status: "followed", twitchGameId: "g-done", slug: "done-slug" })
        ],
        cache: {
          fetchedAt: now - 30_000,
          source: "gql",
          authState: "authenticated",
          campaigns: [
            makeCampaign({
              id: "c-done",
              name: "Done Camp",
              gameId: "g-done",
              gameKey: "done",
              gameName: "Done Game",
              gameSlug: "done-slug",
              endAt: new Date(now + 10 * 3600 * 1000).toISOString(),
              watchDrops: [makeDrop({ isClaimed: true, isCollected: true, currentMinutesWatched: 60 })]
            }),
            makeCampaign({
              id: "c-later",
              name: "Later Camp",
              gameId: "g-later",
              gameKey: "later",
              gameName: "Later Game",
              gameSlug: undefined,
              endAt: new Date(now + 72 * 3600 * 1000).toISOString(),
              watchDrops: [makeDrop({ isClaimed: false, isCollected: false })]
            }),
            makeCampaign({
              id: "c-soon",
              name: "Soon Camp",
              gameId: "g-soon",
              gameKey: "soon",
              gameName: "Soon Game",
              gameSlug: "soon-slug",
              endAt: new Date(now + 5 * 3600 * 1000).toISOString(),
              watchDrops: [makeDrop({ isClaimed: false, isCollected: false })]
            }),
            makeCampaign({
              id: "c-expired",
              name: "Expired Camp",
              gameId: "g-soon",
              gameKey: "soon",
              gameName: "Soon Game",
              endAt: new Date(now - 60_000).toISOString(),
              watchDrops: [makeDrop()]
            })
          ]
        }
      });
      vi.stubGlobal("chrome", env.chromeMock);

      await import("../src/popup/popup");
      await flushMicrotasks();

      const inventoryLink = document.getElementById("inventory-link") as HTMLAnchorElement;
      expect(inventoryLink.href).toBe("https://www.twitch.tv/drops/inventory");

      const titles = Array.from(
        document.querySelectorAll<HTMLElement>("#campaigns-list .campaign-game")
      ).map((el) => el.textContent);
      expect(titles).toEqual(["Soon Game", "Later Game", "Done Game"]);

      const cards = document.querySelectorAll<HTMLElement>("#campaigns-list .campaign-card");
      // Click first card trigger -> FOCUS_OR_OPEN_CAMPAIGNS with gameKey & campaignId
      cards[0].querySelector<HTMLButtonElement>(".campaign-card-trigger")!.click();
      await flushMicrotasks();
      expect(env.chromeMock.runtime.sendMessage).toHaveBeenCalledWith({
        type: "FOCUS_OR_OPEN_CAMPAIGNS",
        gameKey: "soon",
        campaignId: "c-soon"
      });

      // Watch button with slug vs search fallback
      cards[0].querySelector<HTMLButtonElement>(".watch-btn")!.click();
      expect(env.chromeMock.tabs.create).toHaveBeenCalledWith({
        url: "https://www.twitch.tv/directory/category/soon-slug?filter=drops"
      });
      cards[1].querySelector<HTMLButtonElement>(".watch-btn")!.click();
      expect(env.chromeMock.tabs.create).toHaveBeenCalledWith({
        url: "https://www.twitch.tv/search?term=Later%20Game"
      });
    });

    it("REQ-06: Background scan queries GQL without opening tabs, updates badge across 48h & expiry boundaries, and notifies /drops/campaigns tabs", async () => {
      vi.useFakeTimers();
      const baseNow = Date.UTC(2026, 11, 25, 12, 0, 0);
      vi.setSystemTime(baseNow);

      const env = createChromeEnv({
        games: [makePref({ key: "valorant", displayName: "VALORANT", status: "followed", twitchGameId: "g-val" })]
      });
      env.chromeMock.tabs.query.mockResolvedValue([
        { id: 12, url: "https://www.twitch.tv/drops/campaigns" } as unknown as chrome.tabs.Tab
      ]);
      vi.stubGlobal("chrome", env.chromeMock);

      // End time is 49 hours from baseNow -> purple initially, then amber at +1h, then cleared at +49h
      const endAt = new Date(baseNow + 49 * 3600 * 1000).toISOString();
      const fetchMock = vi.fn(async () =>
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
                    startAt: new Date(baseNow - 3600_000).toISOString(),
                    endAt,
                    game: { id: "g-val", name: "VALORANT", slug: "valorant" },
                    timeBasedDrops: [
                      {
                        id: "d1",
                        name: "Card",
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
      vi.stubGlobal("fetch", fetchMock);

      const bg = await import("../src/background/background");
      const cache = await bg.runCampaignScan("manual");

      expect(cache.authState).toBe("authenticated");
      expect(env.chromeMock.tabs.create).not.toHaveBeenCalled();
      expect(env.chromeMock.action.setBadgeText).toHaveBeenLastCalledWith({ text: "1" });
      expect(env.chromeMock.action.setBadgeBackgroundColor).toHaveBeenLastCalledWith({
        color: "#9147ff"
      });
      expect(env.chromeMock.tabs.sendMessage).toHaveBeenCalledWith(12, {
        type: "CAMPAIGN_DATA_UPDATED",
        fetchedAt: cache.fetchedAt
      });

      // Boundary 1: advance past 48h mark -> BADGE_REFRESH_ALARM_NAME switches to amber without network fetch
      const alarm = env.alarmsMap.get(bg.BADGE_REFRESH_ALARM_NAME);
      expect(alarm).toBeDefined();
      fetchMock.mockClear();
      vi.setSystemTime(baseNow + 2 * 3600 * 1000);
      for (const listener of env.alarmListeners) {
        listener({
          name: bg.BADGE_REFRESH_ALARM_NAME,
          scheduledTime: Date.now(),
          persistAcrossSessions: true
        } as chrome.alarms.Alarm);
      }
      await vi.advanceTimersByTimeAsync(0);
      expect(fetchMock).not.toHaveBeenCalled();
      expect(env.chromeMock.action.setBadgeText).toHaveBeenLastCalledWith({ text: "1" });
      expect(env.chromeMock.action.setBadgeBackgroundColor).toHaveBeenLastCalledWith({
        color: "#ffb300"
      });

      // Boundary 2: advance past expiry -> badge clears to ""
      vi.setSystemTime(baseNow + 50 * 3600 * 1000);
      for (const listener of env.alarmListeners) {
        listener({
          name: bg.BADGE_REFRESH_ALARM_NAME,
          scheduledTime: Date.now(),
          persistAcrossSessions: true
        } as chrome.alarms.Alarm);
      }
      await vi.advanceTimersByTimeAsync(0);
      expect(fetchMock).not.toHaveBeenCalled();
      expect(env.chromeMock.action.setBadgeText).toHaveBeenLastCalledWith({ text: "" });
    });

    it.each([
      {
        label: "followed uncollected (>48h)",
        hoursLeft: 72,
        watchDrops: [makeDrop({ isClaimed: false, currentMinutesWatched: 0 })],
        ignoredSubDropCount: 0,
        detailsUnavailable: false,
        expectGlowFollowed: true,
        expectGlowExpiring: false,
        expectDimmed: false,
        expectPills: ["0/1 drops"],
        expectUrgentPill: false
      },
      {
        label: "followed uncollected (<=48h)",
        hoursLeft: 12,
        watchDrops: [makeDrop({ isClaimed: false, currentMinutesWatched: 0 })],
        ignoredSubDropCount: 0,
        detailsUnavailable: false,
        expectGlowFollowed: true,
        expectGlowExpiring: true,
        expectDimmed: false,
        expectPills: ["Ends in", "0/1 drops"],
        expectUrgentPill: true
      },
      {
        label: "all claimed (dimmed, suppresses glows)",
        hoursLeft: 12,
        watchDrops: [makeDrop({ isClaimed: true, isCollected: true, currentMinutesWatched: 60 })],
        ignoredSubDropCount: 0,
        detailsUnavailable: false,
        expectGlowFollowed: false,
        expectGlowExpiring: false,
        expectDimmed: true,
        expectPills: ["Collected"],
        expectUrgentPill: false
      },
      {
        label: "all earned & ready to claim (undimmed, suppresses glows)",
        hoursLeft: 12,
        watchDrops: [makeDrop({ isClaimed: false, isCollected: true, currentMinutesWatched: 60 })],
        ignoredSubDropCount: 0,
        detailsUnavailable: false,
        expectGlowFollowed: false,
        expectGlowExpiring: false,
        expectDimmed: false,
        expectPills: ["Ready to claim"],
        expectUrgentPill: false
      },
      {
        label: "partial progress with N ready to claim",
        hoursLeft: 12,
        watchDrops: [
          makeDrop({ id: "d1", isClaimed: false, isCollected: true, currentMinutesWatched: 60 }),
          makeDrop({ id: "d2", isClaimed: false, isCollected: false, currentMinutesWatched: 10 })
        ],
        ignoredSubDropCount: 0,
        detailsUnavailable: false,
        expectGlowFollowed: true,
        expectGlowExpiring: true,
        expectDimmed: false,
        expectPills: ["Ends in", "1 ready to claim", "1/2 drops"],
        expectUrgentPill: true
      },
      {
        label: "sub-only drops (zero watch drops)",
        hoursLeft: 12,
        watchDrops: [],
        ignoredSubDropCount: 2,
        detailsUnavailable: false,
        expectGlowFollowed: false,
        expectGlowExpiring: false,
        expectDimmed: false,
        expectPills: ["Sub-only drops"],
        expectUrgentPill: false
      },
      {
        label: "degraded mode (detailsUnavailable within 48h)",
        hoursLeft: 12,
        watchDrops: [],
        ignoredSubDropCount: 0,
        detailsUnavailable: true,
        expectGlowFollowed: false,
        expectGlowExpiring: false,
        expectDimmed: false,
        expectPills: ["Drop status unknown", "Ends in"],
        expectUrgentPill: false
      }
    ])(
      "REQ-07/08/09 & Degraded-mode parity across content & popup: $label",
      async (tc) => {
        const now = Date.now();
        const campaign = makeCampaign({
          id: "c-parity",
          gameId: "g-parity",
          gameKey: "valorant",
          gameName: "VALORANT",
          endAt: new Date(now + tc.hoursLeft * 3600 * 1000).toISOString(),
          watchDrops: tc.watchDrops,
          ignoredSubDropCount: tc.ignoredSubDropCount,
          ...(tc.detailsUnavailable ? { detailsUnavailable: true } : {})
        });
        const pref = makePref({
          key: "valorant",
          displayName: "VALORANT",
          status: "followed",
          twitchGameId: "g-parity"
        });
        const prefs = { valorant: pref };

        // 1. Check popup card
        vi.resetModules();
        loadBodyHtml(POPUP_HTML);
        const popupEnv = createChromeEnv({ games: [pref] });
        vi.stubGlobal("chrome", popupEnv.chromeMock);
        const { createCampaignCard } = await import("../src/popup/popup");
        const evaluated = evaluateCampaign(campaign, prefs, now);
        const card = createCampaignCard(evaluated, prefs);

        expect(card.classList.contains("tdt-glow-expiring")).toBe(tc.expectGlowExpiring);
        expect(card.classList.contains("tdt-dimmed")).toBe(tc.expectDimmed);
        expect(
          card.querySelector(".campaign-game")?.classList.contains("tdt-glow-followed")
        ).toBe(tc.expectGlowFollowed);
        expect(card.querySelector(".tdt-pill-urgent") !== null).toBe(tc.expectUrgentPill);
        expect(card.querySelector(".campaign-end-date.is-urgent") !== null).toBe(
          tc.expectUrgentPill
        );

        const popupPillTexts = Array.from(card.querySelectorAll(".tdt-pill")).map(
          (el) => el.textContent ?? ""
        );
        for (const expectedText of tc.expectPills) {
          expect(popupPillTexts.some((t) => t.includes(expectedText))).toBe(true);
        }

        // 2. Check content script row & controls
        vi.resetModules();
        window.history.replaceState(null, "", "/drops/campaigns");
        buildCampaignsDom([
          { gameName: "VALORANT", campaignName: "Winter Campaign", dateText: "Dec 20 - Dec 30" }
        ]);
        const contentEnv = createChromeEnv({
          games: [pref],
          cache: {
            fetchedAt: now,
            source: "gql",
            authState: "authenticated",
            campaigns: [campaign]
          }
        });
        vi.stubGlobal("chrome", contentEnv.chromeMock);
        const content = await import("../src/content/content");
        cleanups.push(() => content.cleanupContentScript());
        await content.reconcilePage();

        const rowEl = document.querySelector<HTMLElement>('[data-testid="row-0"]')!;
        const titleEl = rowEl.querySelector<HTMLElement>("h3")!;
        expect(rowEl.classList.contains("tdt-glow-expiring")).toBe(tc.expectGlowExpiring);
        expect(rowEl.classList.contains("tdt-dimmed")).toBe(tc.expectDimmed);
        expect(titleEl.classList.contains("tdt-glow-followed")).toBe(tc.expectGlowFollowed);
        expect(rowEl.querySelector(".tdt-pill-urgent") !== null).toBe(tc.expectUrgentPill);

        const contentPillTexts = Array.from(rowEl.querySelectorAll(".tdt-pill")).map(
          (el) => el.textContent ?? ""
        );
        for (const expectedText of tc.expectPills) {
          expect(contentPillTexts.some((t) => t.includes(expectedText))).toBe(true);
        }
      }
    );
  });

  describe("2. Fixed-Bug Regressions (SPEC Section 3)", () => {
    it("b239207: GQL queries omit owner, boxArtURL, and self.isAccountConnected; popup renders error empty state on authState === error", async () => {
      const sentQueries: string[] = [];
      const sentVariables: Array<Record<string, unknown> | undefined> = [];

      const fetchMock = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
        const ops = JSON.parse(String(init?.body)) as Array<{
          operationName: string;
          query: string;
          variables?: Record<string, unknown>;
        }>;
        for (const op of ops) {
          sentQueries.push(op.query);
          sentVariables.push(op.variables);
        }
        if (ops[0].operationName === "ViewerDropsDashboard") {
          return jsonResponse([
            {
              data: {
                currentUser: {
                  id: "u1",
                  login: "streamer_login",
                  dropCampaigns: [
                    {
                      id: "c-unexpanded",
                      name: "Unexpanded",
                      status: "ACTIVE",
                      startAt: "2026-12-20T00:00:00Z",
                      endAt: "2026-12-30T00:00:00Z",
                      game: { id: "g1", name: "VALORANT", slug: "valorant" }
                    }
                  ]
                }
              }
            },
            { data: { currentUser: { id: "u1", inventory: { dropCampaignsInProgress: [], gameEventDrops: [] } } } }
          ]);
        }
        return jsonResponse([
          {
            data: {
              user: {
                dropCampaign: {
                  id: "c-unexpanded",
                  timeBasedDrops: []
                }
              }
            }
          }
        ]);
      });

      await fetchCampaignsWithDiagnostics("tok", fetchMock as unknown as typeof fetch);
      expect(sentQueries.length).toBe(3);
      for (const q of sentQueries) {
        expect(q).not.toContain("owner");
        expect(q).not.toContain("boxArtURL");
        expect(q).not.toContain("isAccountConnected");
      }
      expect(sentVariables[2]).toEqual({
        dropID: "c-unexpanded",
        channelLogin: "streamer_login"
      });

      // Popup error empty-state message
      vi.resetModules();
      loadBodyHtml(POPUP_HTML);
      const env = createChromeEnv({
        games: [makePref({ key: "valorant", displayName: "VALORANT", status: "followed" })],
        cache: {
          fetchedAt: 0,
          lastAttemptedAt: Date.now(),
          lastErrorAt: Date.now(),
          source: "gql",
          authState: "error",
          errorMessage: "Gateway timeout",
          campaigns: []
        }
      });
      vi.stubGlobal("chrome", env.chromeMock);
      await import("../src/popup/popup");
      await flushMicrotasks();

      const emptyEl = document.getElementById("campaigns-empty") as HTMLElement;
      expect(emptyEl.hidden).toBe(false);
      expect(emptyEl.textContent).toBe("Unable to load active Drops campaigns. Try Refresh again.");
    });

    it("63ba1b0: handles timeout, 429 Retry-After, 5xx bounded retries, 401 fast-abort, Stage 2 partialFailure, cookies.onChanged generation guard, and preserves fetchedAt on error", async () => {
      const sleepCalls: number[] = [];
      const sleep = async (ms: number) => {
        sleepCalls.push(ms);
      };

      // 429 Retry-After (clamped at 30s) + 503 -> 200
      let attempt = 0;
      const retryFetch = vi.fn(async () => {
        attempt += 1;
        if (attempt === 1) {
          return jsonResponse({}, 429, { "Retry-After": "120" }); // clamped to 30_000
        }
        if (attempt === 2) {
          return jsonResponse({}, 503);
        }
        return jsonResponse([
          { data: { currentUser: { id: "u1", login: "v", dropCampaigns: [] } } },
          { data: { currentUser: { id: "u1", inventory: { dropCampaignsInProgress: [], gameEventDrops: [] } } } }
        ]);
      });

      const okRes = await fetchCampaignsWithDiagnostics(
        "tok",
        retryFetch as unknown as typeof fetch,
        { sleep, retryDelayMs: 100, maxRetries: 2 }
      );
      expect(okRes.campaigns).toEqual([]);
      expect(sleepCalls).toEqual([30_000, 200]);

      // 401 fast-abort (only 1 call, zero retries)
      const unauthFetch = vi.fn(async () => jsonResponse({}, 401));
      await expect(
        fetchCampaignsWithDiagnostics("tok", unauthFetch as unknown as typeof fetch, { sleep })
      ).rejects.toMatchObject({ authState: "logged_out" });
      expect(unauthFetch).toHaveBeenCalledTimes(1);

      // Timeout AbortController triggers retry and fails with error
      const hungFetch = vi.fn(
        (_url: RequestInfo | URL, init?: RequestInit) =>
          new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () => {
              const err = new Error("Aborted");
              err.name = "AbortError";
              reject(err);
            });
          })
      );
      await expect(
        fetchCampaignsWithDiagnostics("tok", hungFetch as unknown as typeof fetch, {
          timeoutMs: 5,
          maxRetries: 1,
          sleep
        })
      ).rejects.toBeInstanceOf(TwitchGqlError);
      expect(hungFetch).toHaveBeenCalledTimes(2);

      // Stage 2 partial failure -> detailsUnavailable + warningMessage
      const partialFetch = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
        const ops = JSON.parse(String(init?.body)) as Array<{ operationName: string }>;
        if (ops[0].operationName === "ViewerDropsDashboard") {
          return jsonResponse([
            {
              data: {
                currentUser: {
                  id: "u1",
                  login: "viewer",
                  dropCampaigns: [
                    {
                      id: "c-partial",
                      name: "Partial",
                      status: "ACTIVE",
                      startAt: "2026-12-20T00:00:00Z",
                      endAt: "2026-12-30T00:00:00Z",
                      game: { id: "g1", name: "VALORANT", slug: "valorant" }
                    }
                  ]
                }
              }
            },
            { data: { currentUser: { id: "u1", inventory: { dropCampaignsInProgress: [], gameEventDrops: [] } } } }
          ]);
        }
        return jsonResponse([{ data: { user: { dropCampaign: null } }, errors: [{ message: "not found" }] }]);
      });
      const partialRes = await fetchCampaignsWithDiagnostics(
        "tok",
        partialFetch as unknown as typeof fetch,
        { maxRetries: 0 }
      );
      expect(partialRes.partialFailure).toBe(true);
      expect(partialRes.warningMessage).toBeTruthy();
      expect(partialRes.campaigns[0].detailsUnavailable).toBe(true);

      // Background: fetchedAt preserved on error + cookies.onChanged generation guard
      vi.resetModules();
      const priorFetchedAt = 1_700_000_111_000;
      const priorCampaign = makeCampaign({ id: "prior-c" });
      const bgEnv = createChromeEnv({
        cache: {
          fetchedAt: priorFetchedAt,
          source: "gql",
          authState: "authenticated",
          campaigns: [priorCampaign]
        }
      });
      vi.stubGlobal("chrome", bgEnv.chromeMock);

      let resolveSlowFetch!: (r: Response) => void;
      const bgFetch = vi.fn(
        () =>
          new Promise<Response>((resolve) => {
            resolveSlowFetch = resolve;
          })
      );
      vi.stubGlobal("fetch", bgFetch);

      const bg = await import("../src/background/background");
      const scanPromise = bg.runCampaignScan("manual");
      await flushMicrotasks();

      // Cookie removed while scan is in flight -> invalidates & prevents stale scan from overwriting logged_out
      await bg.handleAuthCookieChanged({
        removed: true,
        cause: "explicit",
        cookie: {
          name: "auth-token",
          value: "old",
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
      resolveSlowFetch(
        jsonResponse([
          { data: { currentUser: { id: "u1", login: "v", dropCampaigns: [] } } },
          { data: { currentUser: { id: "u1", inventory: { dropCampaignsInProgress: [], gameEventDrops: [] } } } }
        ])
      );
      await scanPromise;
      expect(
        (bgEnv.localArea._raw.get(CAMPAIGN_CACHE_KEY) as CampaignCache).authState
      ).toBe("logged_out");

      // Error scan preserves prior fetchedAt & campaigns while setting lastAttemptedAt/lastErrorAt
      bgEnv.localArea._raw.set(CAMPAIGN_CACHE_KEY, {
        fetchedAt: priorFetchedAt,
        source: "gql",
        authState: "authenticated",
        campaigns: [priorCampaign]
      });
      bgFetch.mockImplementation(async () => {
        throw new Error("Network down");
      });
      const errCache = await bg.runCampaignScan("manual");
      expect(errCache.authState).toBe("error");
      expect(errCache.fetchedAt).toBe(priorFetchedAt);
      expect(errCache.campaigns).toEqual([priorCampaign]);
      expect(typeof errCache.lastAttemptedAt).toBe("number");
      expect(typeof errCache.lastErrorAt).toBe("number");
    });

    it("bd7b68b: MutationObserver attaches ONLY on /drops/campaigns* and detaches + clears transient state on SPA leave", async () => {
      const env = createChromeEnv();
      vi.stubGlobal("chrome", env.chromeMock);
      window.history.replaceState(null, "", "/directory/game/VALORANT");

      const content = await import("../src/content/content");
      cleanups.push(() => content.cleanupContentScript());

      expect(content.isDropsCampaignsPage()).toBe(false);
      expect(content.isObserverAttached()).toBe(false);

      // Navigate into /drops/campaigns
      window.history.pushState(null, "", "/drops/campaigns");
      content.handleRouteChange();
      await flushMicrotasks();
      expect(content.isDropsCampaignsPage()).toBe(true);
      expect(content.isObserverAttached()).toBe(true);

      // Enable tempShowHidden, then leave via SPA route
      await env.dispatchRuntimeMessage({ type: "SET_TEMP_SHOW_HIDDEN", enabled: true });
      window.history.pushState(null, "", "/drops/inventory");
      content.handleRouteChange();
      await flushMicrotasks();

      expect(content.isDropsCampaignsPage()).toBe(false);
      expect(content.isObserverAttached()).toBe(false);

      const status = (await env.dispatchRuntimeMessage({
        type: "GET_PAGE_STATUS"
      })) as { tempShowHidden: boolean; isDropsCampaignsPage: boolean };
      expect(status.isDropsCampaignsPage).toBe(false);
      expect(status.tempShowHidden).toBe(false);
    });

    it("06e1bae & bd3d2d9: local TZ date parsing, 1/3 ratio rejection, slash DD/MM vs MM/DD, async pendingDeepLink & hash cleanup, and multi-campaign disambiguation", async () => {
      const { parseFallbackEndDate } = await import("../src/content/domParser");

      const refNow = Date.UTC(2026, 11, 20, 12, 0, 0);
      // Timezone-less date resolves in local timezone
      const expectedLocal = new Date(2026, 11, 28, 23, 59, 0).toISOString();
      expect(parseFallbackEndDate("Dec 28, 2026, 11:59 PM", refNow)).toBe(expectedLocal);

      // Bare ratio "1/3" rejected
      expect(parseFallbackEndDate("1/3", refNow)).toBeNull();
      expect(parseFallbackEndDate("1/3 drops", refNow)).toBeNull();

      // Slash disambiguation: >12 and range-level consistency and locale
      const gt12 = parseFallbackEndDate("25/12/2026 10:00 AM UTC", refNow);
      expect(gt12).toBe("2026-12-25T10:00:00.000Z");

      const rangeDisambig = parseFallbackEndDate("20/12/2026 - 01/05/2027 UTC", refNow);
      expect(rangeDisambig).toBe("2027-05-01T23:59:59.000Z");

      const enGb = parseFallbackEndDate("05/01/2027 UTC", refNow, { locale: "en-GB" });
      expect(enGb).toBe("2027-01-05T23:59:59.000Z");
      const enUs = parseFallbackEndDate("05/01/2027 UTC", refNow, { locale: "en-US" });
      expect(enUs).toBe("2027-05-01T23:59:59.000Z");

      // pendingDeepLink async row arrival + hash cleanup + multi-campaign disambiguation
      vi.resetModules();
      const now = Date.now();
      const endA = new Date(now + 24 * 3600 * 1000);
      const endB = new Date(now + 96 * 3600 * 1000);
      const env = createChromeEnv({
        games: [makePref({ key: "rust", displayName: "Rust", status: "followed", twitchGameId: "g-rust" })],
        cache: {
          fetchedAt: now,
          source: "gql",
          authState: "authenticated",
          campaigns: [
            makeCampaign({
              id: "rust-a",
              name: "Twitch Rivals",
              gameId: "g-rust",
              gameKey: "rust",
              gameName: "Rust",
              endAt: endA.toISOString()
            }),
            makeCampaign({
              id: "rust-b",
              name: "Charity Drops",
              gameId: "g-rust",
              gameKey: "rust",
              gameName: "Rust",
              endAt: endB.toISOString()
            })
          ]
        }
      });
      vi.stubGlobal("chrome", env.chromeMock);
      window.history.replaceState(
        null,
        "",
        "/drops/campaigns#tdt-game=rust&tdt-campaign=rust-b"
      );
      document.body.innerHTML = "<main></main>";

      const content = await import("../src/content/content");
      cleanups.push(() => content.cleanupContentScript());
      await content.reconcilePage();

      // Rows arrive asynchronously after initial load
      buildCampaignsDom([
        {
          gameName: "Rust",
          campaignName: "Other Label",
          dateText: `Ends ${endA.toISOString().slice(0, 10)} UTC`
        },
        {
          gameName: "Rust",
          campaignName: "Charity Drops",
          dateText: `Ends ${endB.toISOString().slice(0, 10)} UTC`
        }
      ]);
      const row1 = document.querySelector<HTMLElement>('[data-testid="row-1"]')!;
      row1.scrollIntoView = vi.fn();

      await content.reconcilePage();
      await flushMicrotasks();

      expect(row1.getAttribute("data-tdt-campaign-id")).toBe("rust-b");
      expect(row1.scrollIntoView).toHaveBeenCalled();
      expect(window.location.hash).toBe("");
    });

    it("d78549d, 1603c6d, bf2f27c: incognito isolation, cookie store scoping, onStartup alarm preservation, notification capping/seeding, and withNotifiedLock", async () => {
      // 1. Incognito split isolation + cookie store scoping
      const incEnv = createChromeEnv({
        inIncognitoContext: true,
        games: [makePref({ key: "valorant", displayName: "VALORANT", status: "followed", twitchGameId: "g1" })],
        settings: { enableNotifications: true, scanIntervalMinutes: 30 }
      });
      incEnv.chromeMock.cookies.getAllCookieStores.mockResolvedValue([
        { id: "1", tabIds: [5] }
      ]);
      vi.stubGlobal("chrome", incEnv.chromeMock);

      const bg = await import("../src/background/background");

      // Fire cookie change for storeId "0" (regular) -> ignored in incognito store "1"
      await bg.handleAuthCookieChanged({
        removed: true,
        cause: "explicit",
        cookie: {
          name: "auth-token",
          value: "x",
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
      expect(incEnv.localArea._raw.has(CAMPAIGN_CACHE_INCOGNITO_KEY)).toBe(false);
      expect(incEnv.localArea._raw.has(CAMPAIGN_CACHE_KEY)).toBe(false);

      // 2. onStartup preserves matching alarm period without calling alarms.create
      await bg.configureAlarm(30);
      expect(incEnv.chromeMock.alarms.create).toHaveBeenCalledTimes(1);
      incEnv.chromeMock.alarms.create.mockClear();
      await bg.configureAlarm(30);
      expect(incEnv.chromeMock.alarms.create).not.toHaveBeenCalled();

      // 3. MAX_NOTIFICATIONS_PER_SCAN = 3 (4 new -> 2 individual + 1 summary = 3 created, all 4 marked notified)
      const now = Date.now();
      const fourCampaigns = [1, 2, 3, 4].map((n) => ({
        id: `c-${n}`,
        name: `Camp ${n}`,
        status: "ACTIVE",
        startAt: new Date(now - 3600_000).toISOString(),
        endAt: new Date(now + 24 * 3600_000).toISOString(),
        game: { id: `g-${n}`, name: `Game ${n}`, slug: `game-${n}` },
        timeBasedDrops: [
          { id: `d-${n}`, name: "Drop", requiredMinutesWatched: 60, self: { currentMinutesWatched: 0, isClaimed: false } }
        ]
      }));
      seedGamesInSync(
        incEnv.syncArea,
        [1, 2, 3, 4].map((n) =>
          makePref({ key: `game ${n}`, displayName: `Game ${n}`, status: "followed", twitchGameId: `g-${n}` })
        )
      );
      vi.stubGlobal(
        "fetch",
        vi.fn(async () =>
          jsonResponse([
            { data: { currentUser: { id: "u1", login: "viewer", dropCampaigns: fourCampaigns } } },
            { data: { currentUser: { id: "u1", inventory: { dropCampaignsInProgress: [], gameEventDrops: [] } } } }
          ])
        )
      );

      await bg.runCampaignScan("manual");
      expect(incEnv.chromeMock.notifications.create).toHaveBeenCalledTimes(
        bg.MAX_NOTIFICATIONS_PER_SCAN
      );
      const notifiedIncognito = incEnv.localArea._raw.get(
        NOTIFIED_CAMPAIGNS_INCOGNITO_KEY
      ) as Record<string, number>;
      expect(Object.keys(notifiedIncognito).sort()).toEqual(["c-1", "c-2", "c-3", "c-4"]);
      expect(incEnv.localArea._raw.has(NOTIFIED_CAMPAIGNS_KEY)).toBe(false);

      // 4. enableNotifications false -> true seeds active cached IDs without burst
      incEnv.chromeMock.notifications.create.mockClear();
      await incEnv.syncArea.set({
        [SETTINGS_KEY]: {
          enableFiltering: true,
          enableNotifications: false,
          scanIntervalMinutes: 30
        }
      });
      await flushMicrotasks();
      incEnv.localArea._raw.set(CAMPAIGN_CACHE_INCOGNITO_KEY, {
        fetchedAt: now,
        source: "gql",
        authState: "authenticated",
        campaigns: [makeCampaign({ id: "seeded-camp", gameId: "g-1", gameName: "Game 1" })]
      });
      await incEnv.syncArea.set({
        [SETTINGS_KEY]: {
          enableFiltering: true,
          enableNotifications: true,
          scanIntervalMinutes: 30
        }
      });
      await flushMicrotasks();
      expect(incEnv.chromeMock.notifications.create).not.toHaveBeenCalled();
      const seededMap = incEnv.localArea._raw.get(
        NOTIFIED_CAMPAIGNS_INCOGNITO_KEY
      ) as Record<string, number>;
      expect("seeded-camp" in seededMap).toBe(true);

      // 5. withNotifiedLock serializes concurrent markCampaignsNotified calls
      const lockOrder: string[] = [];
      await Promise.all([
        withNotifiedLock(async () => {
          lockOrder.push("1-start");
          await new Promise((r) => setTimeout(r, 10));
          lockOrder.push("1-end");
        }),
        withNotifiedLock(async () => {
          lockOrder.push("2-start");
          lockOrder.push("2-end");
        })
      ]);
      expect(lockOrder).toEqual(["1-start", "1-end", "2-start", "2-end"]);

      await Promise.all([
        markCampaignsNotified(["lock-a"], now, ["lock-a", "lock-b"]),
        markCampaignsNotified(["lock-b"], now, ["lock-a", "lock-b"])
      ]);
      const finalNotified = await getNotifiedCampaignIds(now, ["lock-a", "lock-b"]);
      expect("lock-a" in finalNotified).toBe(true);
      expect("lock-b" in finalNotified).toBe(true);
      expect(pruneNotifiedMap({ old: 1 }, 10 ** 12, ["old"])).toEqual({ old: 1 });
    });

    it("566cbf3: static scan confirms zero deprecated unload listeners anywhere in src/", () => {
      const srcDir = nodePath.resolve(ROOT_DIR, "src");
      const files: string[] = [];
      const walk = (dir: string) => {
        for (const entry of nodeFs.readdirSync(dir)) {
          const full = nodePath.join(dir, entry);
          if (nodeFs.statSync(full).isDirectory()) {
            walk(full);
          } else if (/\.(ts|js|html)$/.test(entry)) {
            files.push(full);
          }
        }
      };
      walk(srcDir);
      expect(files.length).toBeGreaterThan(0);

      for (const file of files) {
        const content = nodeFs.readFileSync(file, "utf8");
        expect(content).not.toMatch(/addEventListener\(\s*["']unload["']/);
        expect(content).not.toMatch(/\bonunload\s*=/);
      }
    });

    it("3a360bb: Options #settings-feedback shows error on write failure and both popup & options expose lastAttemptedAt/lastErrorAt tooltips", async () => {
      const now = Date.now();
      const errorCache: CampaignCache = {
        fetchedAt: now - 3600_000,
        lastAttemptedAt: now - 120_000,
        lastErrorAt: now - 120_000,
        source: "gql",
        authState: "error",
        errorMessage: "503 Unavailable",
        campaigns: []
      };

      // Popup tooltips
      loadBodyHtml(POPUP_HTML);
      const popupEnv = createChromeEnv({ cache: errorCache });
      vi.stubGlobal("chrome", popupEnv.chromeMock);
      await import("../src/popup/popup");
      await flushMicrotasks();

      const lastUpdated = document.getElementById("last-updated") as HTMLElement;
      expect(lastUpdated.title).toContain("Last attempt:");
      expect(lastUpdated.title).toContain("Last error:");

      // Options tooltips & #settings-feedback on write error
      vi.resetModules();
      loadBodyHtml(OPTIONS_HTML);
      const optEnv = createChromeEnv({ cache: errorCache });
      optEnv.syncArea.set.mockRejectedValueOnce(new Error("MAX_WRITE_OPERATIONS_PER_MINUTE"));
      vi.stubGlobal("chrome", optEnv.chromeMock);
      await import("../src/options/options");
      await flushMicrotasks();

      const cacheStatusText = document.getElementById("cache-status-text") as HTMLElement;
      expect(cacheStatusText.title).toContain("Last attempt:");
      expect(cacheStatusText.title).toContain("Last error:");

      const enableFiltering = document.getElementById("enable-filtering") as HTMLInputElement;
      enableFiltering.checked = false;
      enableFiltering.dispatchEvent(new Event("change"));
      await flushMicrotasks();

      const feedback = document.getElementById("settings-feedback") as HTMLElement;
      expect(feedback.hidden).toBe(false);
      expect(feedback.classList.contains("is-error")).toBe(true);
      expect(feedback.textContent).toContain("Failed to save settings");
    });
  });
});
