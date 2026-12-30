// @vitest-environment jsdom
/// <reference types="vite/client" />
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import optionsHtml from "../src/options/options.html?raw";
import {
  CAMPAIGN_CACHE_KEY,
  GAMES_META_KEY,
  GAMES_SHARD_PREFIX,
  SETTINGS_KEY,
  getGamePreferences,
  getSettings,
  packShards
} from "../src/shared/storage";
import type { CampaignCache, CampaignSnapshot, ExtensionSettings, GamePreference } from "../src/shared/types";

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

function loadOptionsBodyHtml(): string {
  const bodyMatch = optionsHtml.match(/<body[^>]*>([\s\S]*?)<\/body>/i);
  const inner = bodyMatch ? bodyMatch[1] : optionsHtml;
  return inner.replace(/<script[\s\S]*?<\/script>/gi, "");
}

async function flushPromises(): Promise<void> {
  await new Promise((resolvePromise) => setTimeout(resolvePromise, 0));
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

describe("options page storage quota and rate-limit error handling", () => {
  let listeners: Set<ChangeListener>;
  let syncArea: ReturnType<typeof createMockStorageArea>;
  let localArea: ReturnType<typeof createMockStorageArea>;

  beforeEach(() => {
    vi.resetModules();
    document.body.innerHTML = loadOptionsBodyHtml();

    listeners = new Set<ChangeListener>();
    syncArea = createMockStorageArea("sync", listeners);
    localArea = createMockStorageArea("local", listeners);
    syncArea._raw.set(SETTINGS_KEY, {
      enableFiltering: true,
      enableNotifications: false,
      scanIntervalMinutes: 30
    });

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
    window.dispatchEvent(new Event("beforeunload"));
    vi.unstubAllGlobals();
  });

  async function initOptionsPage(initialGames: GamePreference[] = []): Promise<void> {
    if (initialGames.length > 0) {
      seedGamesInSync(syncArea, initialGames);
    }
    await import("../src/options/options");
    await vi.waitFor(() => {
      const followedList = document.getElementById("followed-list");
      expect(followedList?.children.length).toBeGreaterThan(0);
    });
  }

  it("surfaces error feedback when add fails due to sync rate limit", async () => {
    await initOptionsPage();

    syncArea.set.mockRejectedValueOnce(
      new Error("MAX_WRITE_OPERATIONS_PER_MINUTE quota exceeded")
    );

    const input = document.getElementById("add-game-input") as HTMLInputElement;
    const form = document.getElementById("add-game-form") as HTMLFormElement;
    const feedback = document.getElementById("add-game-feedback") as HTMLParagraphElement;

    input.value = "VALORANT";
    form.dispatchEvent(new Event("submit", { cancelable: true }));

    await vi.waitFor(() => {
      expect(feedback.hidden).toBe(false);
    });
    expect(feedback.classList.contains("is-error")).toBe(true);
    expect(feedback.textContent).toContain("rate limit");
    expect(document.querySelectorAll("#followed-list .game-row")).toHaveLength(0);
  });

  it("surfaces error feedback when remove or move fails due to storage rejection", async () => {
    await initOptionsPage([
      {
        key: "valorant",
        displayName: "VALORANT",
        status: "followed",
        updatedAt: 100
      }
    ]);

    const feedback = document.getElementById("add-game-feedback") as HTMLParagraphElement;
    const undoBanner = document.getElementById("undo-banner") as HTMLDivElement;

    // Fail on remove ("Un-follow")
    syncArea.set.mockRejectedValueOnce(new Error("QUOTA_BYTES quota exceeded"));
    const removeBtn = document.querySelector<HTMLButtonElement>(
      "#followed-list .game-row .btn-primary"
    )!;
    removeBtn.click();

    await vi.waitFor(() => {
      expect(feedback.hidden).toBe(false);
    });
    expect(feedback.classList.contains("is-error")).toBe(true);
    expect(feedback.textContent).toContain("102,400");
    expect(undoBanner.hidden).toBe(true);
    expect(document.querySelectorAll("#followed-list .game-row")).toHaveLength(1);

    // Fail on move ("Move to Ignored")
    syncArea.set.mockRejectedValueOnce(
      new Error("MAX_WRITE_OPERATIONS_PER_MINUTE quota exceeded")
    );
    const moveBtn = document.querySelector<HTMLButtonElement>(
      "#followed-list .game-row .btn-secondary"
    )!;
    moveBtn.click();

    await vi.waitFor(() => {
      expect(feedback.textContent).toContain("rate limit");
    });
    expect(feedback.hidden).toBe(false);
    expect(feedback.classList.contains("is-error")).toBe(true);
    expect(document.querySelectorAll("#followed-list .game-row")).toHaveLength(1);
    expect(document.querySelectorAll("#ignored-list .game-row")).toHaveLength(0);
  });

  it("preserves lastRemoved and undo banner when undo storage write fails, allowing retry", async () => {
    await initOptionsPage([
      {
        key: "valorant",
        displayName: "VALORANT",
        status: "followed",
        updatedAt: 100
      }
    ]);

    const removeBtn = document.querySelector<HTMLButtonElement>(
      "#followed-list .game-row .btn-primary"
    )!;
    removeBtn.click();

    const undoBanner = document.getElementById("undo-banner") as HTMLDivElement;
    const undoBtn = document.getElementById("undo-btn") as HTMLButtonElement;
    const feedback = document.getElementById("add-game-feedback") as HTMLParagraphElement;

    await vi.waitFor(() => {
      expect(undoBanner.hidden).toBe(false);
    });
    expect(document.querySelectorAll("#followed-list .game-row")).toHaveLength(0);

    // First undo attempt fails with rate-limit error
    syncArea.set.mockRejectedValueOnce(
      new Error("MAX_WRITE_OPERATIONS_PER_MINUTE quota exceeded")
    );
    undoBtn.click();

    await vi.waitFor(() => {
      expect(feedback.hidden).toBe(false);
      expect(feedback.textContent).toContain("rate limit");
    });
    expect(feedback.classList.contains("is-error")).toBe(true);
    // Undo banner and pending entry MUST remain intact so user can retry
    expect(undoBanner.hidden).toBe(false);
    expect(document.querySelectorAll("#followed-list .game-row")).toHaveLength(0);

    // Retry undo after rate limit clears
    undoBtn.click();

    await vi.waitFor(() => {
      expect(undoBanner.hidden).toBe(true);
      expect(document.querySelectorAll("#followed-list .game-row")).toHaveLength(1);
    });
  });

  it("surfaces error feedback when JSON import exceeds sync quota or rejects on write", async () => {
    await initOptionsPage();

    const importInput = document.getElementById("import-input") as HTMLInputElement;
    const backupFeedback = document.getElementById(
      "backup-feedback"
    ) as HTMLParagraphElement;

    // 550 synthetic games exceed MAX_SYNC_TOTAL_BYTES pre-flight check
    const oversizedGames = Array.from({ length: 550 }, (_, i) => ({
      key: `synthetic game ${String(i).padStart(4, "0")} é`,
      displayName: `Synthetic Game #${i} — Édition Spéciale`,
      status: i % 2 === 0 ? "followed" : "ignored",
      twitchGameId: String(100000 + i),
      slug: `synthetic-game-${i}`,
      updatedAt: 1_700_000_000_000 + i
    }));
    const payload = JSON.stringify({
      version: 2,
      exportedAt: "2026-12-26T00:00:00.000Z",
      games: oversizedGames
    });
    const file = new File([payload], "backup.json", { type: "application/json" });
    Object.defineProperty(importInput, "files", {
      value: [file],
      configurable: true
    });

    importInput.dispatchEvent(new Event("change"));

    await vi.waitFor(() => {
      expect(backupFeedback.hidden).toBe(false);
    });
    expect(backupFeedback.classList.contains("is-error")).toBe(true);
    expect(backupFeedback.textContent).toContain("Import failed:");
    expect(backupFeedback.textContent).toContain("102400");
    expect(syncArea.set).not.toHaveBeenCalled();
  });

  it("surfaces error feedback when Clear All Games fails due to storage rejection", async () => {
    await initOptionsPage([
      {
        key: "warframe",
        displayName: "Warframe",
        status: "followed",
        updatedAt: 100
      }
    ]);

    const clearGamesBtn = document.getElementById("clear-games-btn") as HTMLButtonElement;
    const clearConfirmBtn = document.getElementById(
      "clear-confirm-btn"
    ) as HTMLButtonElement;
    const backupFeedback = document.getElementById(
      "backup-feedback"
    ) as HTMLParagraphElement;

    clearGamesBtn.click();
    syncArea.set.mockRejectedValueOnce(
      new Error("MAX_WRITE_OPERATIONS_PER_MINUTE quota exceeded")
    );
    clearConfirmBtn.click();

    await vi.waitFor(() => {
      expect(backupFeedback.hidden).toBe(false);
    });
    expect(backupFeedback.classList.contains("is-error")).toBe(true);
    expect(backupFeedback.textContent).toContain("Failed to clear games:");
    expect(backupFeedback.textContent).toContain("rate limit");
    expect(document.querySelectorAll("#followed-list .game-row")).toHaveLength(1);

    await flushPromises();
  });

  it("clamps imported scanIntervalMinutes like 0.001 to 15 without injecting custom options and respects updatedAt conflicts", async () => {
    await initOptionsPage([
      {
        key: "local newer",
        displayName: "Local Newer",
        status: "followed",
        twitchGameId: "1001",
        updatedAt: 5000
      },
      {
        key: "old local name",
        displayName: "Old Local Name",
        status: "ignored",
        twitchGameId: "2002",
        slug: "old-slug",
        updatedAt: 1000
      }
    ]);

    const { parseAndValidateBackup } = await import("../src/options/options");
    const importJson = JSON.stringify({
      version: 2,
      exportedAt: "2026-12-26T00:00:00.000Z",
      settings: {
        enableFiltering: false,
        scanIntervalMinutes: 0.001
      },
      games: [
        // Missing updatedAt -> defaults to 0 -> must NOT overwrite Local Newer (updatedAt 5000)
        {
          key: "local newer",
          displayName: "Local Newer Overwrite Attempt",
          status: "ignored",
          twitchGameId: "1001"
        },
        // Newer timestamp across key rename -> replaces Old Local Name
        {
          key: "new imported name",
          displayName: "New Imported Name",
          status: "followed",
          twitchGameId: "2002",
          updatedAt: 9000
        }
      ]
    });

    const parsed = parseAndValidateBackup(importJson);
    expect(parsed.settings.scanIntervalMinutes).toBe(15);
    expect(parsed.games.find((g) => g.key === "local newer")?.updatedAt).toBe(0);

    const importInput = document.getElementById("import-input") as HTMLInputElement;
    const backupFeedback = document.getElementById(
      "backup-feedback"
    ) as HTMLParagraphElement;
    const scanSelect = document.getElementById("scan-interval") as HTMLSelectElement;

    const file = new File([importJson], "backup.json", {
      type: "application/json"
    });
    Object.defineProperty(importInput, "files", {
      value: [file],
      configurable: true
    });
    importInput.dispatchEvent(new Event("change"));

    await vi.waitFor(() => {
      expect(backupFeedback.hidden).toBe(false);
      expect(backupFeedback.classList.contains("is-success")).toBe(true);
    });

    // Scan interval select only ever contains the 4 canonical options and selects "15"
    expect(Array.from(scanSelect.options).map((opt) => opt.value)).toEqual([
      "0",
      "15",
      "30",
      "60"
    ]);
    expect(scanSelect.value).toBe("15");
    expect((await getSettings()).scanIntervalMinutes).toBe(15);

    const prefs = await getGamePreferences();
    expect(prefs["local newer"].status).toBe("followed");
    expect(prefs["old local name"]).toBeUndefined();
    expect(prefs["new imported name"]).toEqual({
      key: "new imported name",
      displayName: "New Imported Name",
      status: "followed",
      twitchGameId: "2002",
      slug: "old-slug",
      updatedAt: 9000
    });
  });

  it("links twitchGameId from campaign cache on manual Add game and deduplicates renamed games", async () => {
    const cache: CampaignCache = {
      fetchedAt: 1_700_000_000_000,
      source: "gql",
      authState: "authenticated",
      campaigns: [
        {
          id: "camp-1",
          name: "Season Drops",
          gameId: "55555",
          gameName: "New Game Title",
          gameKey: "new game title",
          gameSlug: "new-game-title",
          status: "ACTIVE",
          startAt: "2026-12-20T00:00:00Z",
          endAt: "2026-12-30T00:00:00Z",
          watchDrops: [],
          ignoredSubDropCount: 0
        }
      ]
    };
    localArea._raw.set(CAMPAIGN_CACHE_KEY, cache);

    await initOptionsPage([
      {
        key: "old game title",
        displayName: "Old Game Title",
        status: "ignored",
        twitchGameId: "55555",
        updatedAt: 100
      }
    ]);

    const input = document.getElementById("add-game-input") as HTMLInputElement;
    const form = document.getElementById("add-game-form") as HTMLFormElement;
    const feedback = document.getElementById(
      "add-game-feedback"
    ) as HTMLParagraphElement;

    input.value = "New Game Title";
    form.dispatchEvent(new Event("submit", { cancelable: true }));

    await vi.waitFor(() => {
      expect(feedback.hidden).toBe(false);
      expect(feedback.classList.contains("is-success")).toBe(true);
    });

    const prefs = await getGamePreferences();
    expect(prefs["old game title"]).toBeUndefined();
    expect(prefs["new game title"]).toMatchObject({
      key: "new game title",
      displayName: "New Game Title",
      status: "followed",
      twitchGameId: "55555",
      slug: "new-game-title"
    });
    expect(document.querySelectorAll("#followed-list .game-row")).toHaveLength(1);
    expect(document.querySelectorAll("#ignored-list .game-row")).toHaveLength(0);
  });
});

describe("options page incognito live cache updates", () => {
  let listeners: Set<ChangeListener>;
  let syncArea: ReturnType<typeof createMockStorageArea>;
  let localArea: ReturnType<typeof createMockStorageArea>;

  beforeEach(() => {
    vi.resetModules();
    document.body.innerHTML = loadOptionsBodyHtml();

    listeners = new Set();
    syncArea = createMockStorageArea("sync", listeners);
    localArea = createMockStorageArea("local", listeners);

    vi.stubGlobal("chrome", {
      extension: { inIncognitoContext: true },
      storage: {
        sync: syncArea,
        local: localArea,
        onChanged: {
          addListener: vi.fn((cb: ChangeListener) => listeners.add(cb)),
          removeListener: vi.fn((cb: ChangeListener) =>
            listeners.delete(cb)
          )
        }
      }
    });
  });

  afterEach(() => {
    window.dispatchEvent(new Event("beforeunload"));
    document.body.innerHTML = "";
    vi.unstubAllGlobals();
  });

  it("updates Active drop badges live from tdt_campaign_cache_incognito and ignores regular tdt_campaign_cache", async () => {
    const storage = await import("../src/shared/storage");
    const followedGame: GamePreference = {
      key: "valorant",
      displayName: "VALORANT",
      status: "followed",
      twitchGameId: "g-val",
      updatedAt: 100
    };
    await storage.replaceAllGamePreferences([followedGame]);

    await import("../src/options/options");

    // Wait for initial render
    await vi.waitFor(() => {
      expect(document.querySelector("#followed-list .game-name")?.textContent).toBe(
        "VALORANT"
      );
    });
    expect(document.querySelector("#followed-list .badge-active")).toBeNull();

    const activeCache: CampaignCache = {
      fetchedAt: Date.now(),
      source: "gql",
      authState: "authenticated",
      campaigns: [
        {
          id: "camp-val-1",
          name: "VALORANT Drops",
          status: "ACTIVE",
          gameId: "g-val",
          gameKey: "valorant",
          gameName: "VALORANT",
          startAt: "2026-12-01T00:00:00.000Z",
          endAt: "2099-12-31T23:59:59.000Z",
          watchDrops: [],
          ignoredSubDropCount: 0
        }
      ]
    };

    // Regular cache write must be ignored in incognito context
    await localArea.set({ [storage.CAMPAIGN_CACHE_KEY]: activeCache });
    await Promise.resolve();
    expect(document.querySelector("#followed-list .badge-active")).toBeNull();

    // Incognito cache write must trigger live badge update
    await localArea.set({
      [storage.CAMPAIGN_CACHE_INCOGNITO_KEY]: activeCache
    });

    await vi.waitFor(() => {
      const badge = document.querySelector("#followed-list .badge-active");
      expect(badge?.textContent).toBe("Active drop");
    });
  });
});

function loadPolishOptionsBody(): void {
  const bodyMatch = optionsHtml.match(/<body[^>]*>([\s\S]*?)<\/body>/i);
  const bodyHtml = (bodyMatch ? bodyMatch[1] : optionsHtml).replace(
    /<script[\s\S]*?<\/script>/gi,
    ""
  );
  document.body.innerHTML = bodyHtml;
}

function clonePolishValue<T>(value: T): T {
  return value === undefined ? value : (JSON.parse(JSON.stringify(value)) as T);
}

function createPolishChromeMock(options?: {
  settings?: ExtensionSettings;
  prefs?: GamePreference[];
  cache?: CampaignCache | null;
  sendMessageImpl?: (message: unknown) => Promise<unknown>;
}) {
  const listeners = new Set<ChangeListener>();
  const syncStore = new Map<string, unknown>();
  const localStore = new Map<string, unknown>();

  if (options?.settings) {
    syncStore.set(SETTINGS_KEY, clonePolishValue(options.settings));
  }
  if (options?.prefs && options.prefs.length > 0) {
    const shards = packShards(options.prefs);
    syncStore.set(GAMES_META_KEY, {
      version: 2,
      shardCount: shards.length,
      updatedAt: Date.now()
    });
    shards.forEach((shard, idx) => {
      syncStore.set(`${GAMES_SHARD_PREFIX}${idx}`, clonePolishValue(shard));
    });
  }
  if (options?.cache) {
    localStore.set(CAMPAIGN_CACHE_KEY, clonePolishValue(options.cache));
  }

  function makeArea(store: Map<string, unknown>, areaName: "sync" | "local") {
    return {
      get: vi.fn(
        async (
          keys?: string | string[] | Record<string, unknown> | null
        ): Promise<Record<string, unknown>> => {
          const result: Record<string, unknown> = {};
          if (keys === undefined || keys === null) {
            for (const [k, v] of store.entries()) {
              result[k] = clonePolishValue(v);
            }
            return result;
          }
          if (typeof keys === "string") {
            if (store.has(keys)) {
              result[keys] = clonePolishValue(store.get(keys));
            }
            return result;
          }
          if (Array.isArray(keys)) {
            for (const k of keys) {
              if (store.has(k)) {
                result[k] = clonePolishValue(store.get(k));
              }
            }
            return result;
          }
          for (const [k, fallback] of Object.entries(keys)) {
            result[k] = store.has(k) ? clonePolishValue(store.get(k)) : fallback;
          }
          return result;
        }
      ),
      set: vi.fn(async (items: Record<string, unknown>): Promise<void> => {
        const changes: Record<string, chrome.storage.StorageChange> = {};
        for (const [k, v] of Object.entries(items)) {
          const oldValue = store.has(k) ? clonePolishValue(store.get(k)) : undefined;
          store.set(k, clonePolishValue(v));
          changes[k] = { oldValue, newValue: clonePolishValue(v) };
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
            const oldValue = clonePolishValue(store.get(k));
            store.delete(k);
            changes[k] = { oldValue };
          }
        }
        if (Object.keys(changes).length > 0) {
          for (const listener of listeners) {
            listener(changes, areaName);
          }
        }
      })
    };
  }

  const sendMessage = vi.fn(
    options?.sendMessageImpl ?? (async () => ({ ok: true }))
  );

  const chromeMock = {
    storage: {
      sync: makeArea(syncStore, "sync"),
      local: makeArea(localStore, "local"),
      onChanged: {
        addListener: vi.fn((fn: ChangeListener) => {
          listeners.add(fn);
        }),
        removeListener: vi.fn((fn: ChangeListener) => {
          listeners.delete(fn);
        })
      }
    },
    runtime: {
      sendMessage
    }
  };

  return { chromeMock, sendMessage, localStore };
}

function makePolishCampaign(
  overrides: Partial<CampaignSnapshot> = {}
): CampaignSnapshot {
  const now = Date.now();
  return {
    id: overrides.id ?? "camp-1",
    name: overrides.name ?? "Season Drops",
    status: overrides.status ?? "ACTIVE",
    gameId: overrides.gameId ?? "g-1",
    gameKey: overrides.gameKey ?? "valorant",
    gameName: overrides.gameName ?? "VALORANT",
    startAt: overrides.startAt ?? new Date(now - 3600_000).toISOString(),
    endAt: overrides.endAt ?? new Date(now + 24 * 3600_000).toISOString(),
    watchDrops: overrides.watchDrops ?? [],
    ignoredSubDropCount: overrides.ignoredSubDropCount ?? 0
  };
}

describe("options UI polish", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-25T12:00:00.000Z"));
    document.body.innerHTML = "";
    loadPolishOptionsBody();
  });

  afterEach(() => {
    window.dispatchEvent(new Event("pagehide"));
    vi.useRealTimers();
    vi.unstubAllGlobals();
    document.body.innerHTML = "";
  });

  it("Refresh button sends REFRESH_CAMPAIGNS, updates #cache-status-text, and renders Active drop badges", async () => {
    const now = Date.now();
    const refreshedCache: CampaignCache = {
      fetchedAt: now,
      source: "gql",
      authState: "authenticated",
      campaigns: [
        makePolishCampaign({
          id: "camp-val",
          gameId: "g-1",
          gameKey: "valorant",
          gameName: "VALORANT"
        })
      ]
    };

    const { chromeMock, sendMessage } = createPolishChromeMock({
      prefs: [
        {
          key: "valorant",
          displayName: "VALORANT",
          status: "followed",
          twitchGameId: "g-1",
          updatedAt: now
        },
        {
          key: "rust",
          displayName: "Rust",
          status: "followed",
          twitchGameId: "g-2",
          updatedAt: now
        }
      ],
      cache: null,
      sendMessageImpl: async () => ({
        ok: true,
        cache: refreshedCache
      })
    });
    vi.stubGlobal("chrome", chromeMock);

    await import("../src/options/options");
    await vi.advanceTimersByTimeAsync(0);

    const statusText = document.getElementById("cache-status-text")!;
    const refreshBtn = document.getElementById(
      "refresh-campaigns-btn"
    ) as HTMLButtonElement;

    expect(statusText.textContent).toContain("Not scanned yet");
    expect(document.querySelectorAll(".badge-active")).toHaveLength(0);

    refreshBtn.click();
    await vi.advanceTimersByTimeAsync(0);

    expect(sendMessage).toHaveBeenCalledWith({ type: "REFRESH_CAMPAIGNS" });
    expect(statusText.textContent).toBe("Twitch connected · Last scanned just now");
    expect(statusText.classList.contains("is-ok")).toBe(true);

    const valorantRow = document.querySelector<HTMLElement>(
      '.game-row[data-game-key="valorant"]'
    )!;
    const rustRow = document.querySelector<HTMLElement>(
      '.game-row[data-game-key="rust"]'
    )!;

    expect(valorantRow.querySelector(".badge-active")?.textContent).toBe(
      "Active drop"
    );
    expect(rustRow.querySelector(".badge-active")).toBeNull();
  });

  it("multi-step undoStack restores sequential removals and Clear All Games", async () => {
    const now = Date.now();
    const { chromeMock } = createPolishChromeMock({
      prefs: [
        {
          key: "valorant",
          displayName: "VALORANT",
          status: "followed",
          updatedAt: now
        },
        {
          key: "rust",
          displayName: "Rust",
          status: "followed",
          updatedAt: now
        },
        {
          key: "dota 2",
          displayName: "Dota 2",
          status: "ignored",
          updatedAt: now
        }
      ]
    });
    vi.stubGlobal("chrome", chromeMock);

    await import("../src/options/options");
    await vi.advanceTimersByTimeAsync(0);

    const undoBanner = document.getElementById("undo-banner")!;
    const undoText = document.getElementById("undo-text")!;
    const undoBtn = document.getElementById("undo-btn") as HTMLButtonElement;
    const clearGamesBtn = document.getElementById(
      "clear-games-btn"
    ) as HTMLButtonElement;
    const clearConfirmBtn = document.getElementById(
      "clear-confirm-btn"
    ) as HTMLButtonElement;

    expect(undoBanner.hidden).toBe(true);
    expect(document.getElementById("followed-count")?.textContent).toBe("2");
    expect(document.getElementById("ignored-count")?.textContent).toBe("1");

    // Step 1: Remove Rust
    document
      .querySelector<HTMLButtonElement>(
        '.game-row[data-game-key="rust"] .btn-primary'
      )!
      .click();
    await vi.advanceTimersByTimeAsync(0);

    expect(undoBanner.hidden).toBe(false);
    expect(undoText.textContent).toBe("Removed Rust.");
    expect(document.getElementById("followed-count")?.textContent).toBe("1");

    // Step 2: Remove VALORANT
    document
      .querySelector<HTMLButtonElement>(
        '.game-row[data-game-key="valorant"] .btn-primary'
      )!
      .click();
    await vi.advanceTimersByTimeAsync(0);

    expect(undoText.textContent).toBe("Removed VALORANT.");
    expect(document.getElementById("followed-count")?.textContent).toBe("0");

    // Undo step 2 -> restores VALORANT, keeps Rust on stack
    undoBtn.click();
    await vi.advanceTimersByTimeAsync(0);

    expect(document.getElementById("followed-count")?.textContent).toBe("1");
    expect(
      document.querySelector('.game-row[data-game-key="valorant"]')
    ).not.toBeNull();
    expect(undoBanner.hidden).toBe(false);
    expect(undoText.textContent).toBe("Removed Rust.");

    // Undo step 1 -> restores Rust, stack now empty
    undoBtn.click();
    await vi.advanceTimersByTimeAsync(0);

    expect(document.getElementById("followed-count")?.textContent).toBe("2");
    expect(
      document.querySelector('.game-row[data-game-key="rust"]')
    ).not.toBeNull();
    expect(undoBanner.hidden).toBe(true);

    // Clear All Games -> pushes bulk undo step and restores all 3 games
    clearGamesBtn.click();
    clearConfirmBtn.click();
    await vi.advanceTimersByTimeAsync(0);

    expect(document.getElementById("followed-count")?.textContent).toBe("0");
    expect(document.getElementById("ignored-count")?.textContent).toBe("0");
    expect(undoBanner.hidden).toBe(false);
    expect(undoText.textContent).toBe("Cleared 3 games.");

    undoBtn.click();
    await vi.advanceTimersByTimeAsync(0);

    expect(document.getElementById("followed-count")?.textContent).toBe("2");
    expect(document.getElementById("ignored-count")?.textContent).toBe("1");
    expect(undoBanner.hidden).toBe(true);
  });

  it("does not push an empty undo entry when Clear All Games is confirmed on an already-empty list", async () => {
    const { chromeMock } = createPolishChromeMock({ prefs: [] });
    vi.stubGlobal("chrome", chromeMock);

    await import("../src/options/options");
    await vi.advanceTimersByTimeAsync(0);

    const undoBanner = document.getElementById("undo-banner")!;
    const clearGamesBtn = document.getElementById(
      "clear-games-btn"
    ) as HTMLButtonElement;
    const clearConfirmBtn = document.getElementById(
      "clear-confirm-btn"
    ) as HTMLButtonElement;

    clearGamesBtn.click();
    clearConfirmBtn.click();
    await vi.advanceTimersByTimeAsync(0);

    expect(undoBanner.hidden).toBe(true);
    expect(document.getElementById("followed-count")?.textContent).toBe("0");
    expect(document.getElementById("ignored-count")?.textContent).toBe("0");
  });

  it("does not drop a stacked undo entry when Undo is double-clicked while async storage writes are in flight", async () => {
    const now = Date.now();
    const { chromeMock } = createPolishChromeMock({
      prefs: [
        {
          key: "valorant",
          displayName: "VALORANT",
          status: "followed",
          updatedAt: now
        },
        {
          key: "rust",
          displayName: "Rust",
          status: "followed",
          updatedAt: now
        }
      ]
    });

    // Simulate realistic async Chrome storage IPC delay on sync.set.
    const originalSet = chromeMock.storage.sync.set;
    chromeMock.storage.sync.set = vi.fn(
      async (items: Record<string, unknown>) => {
        await new Promise((resolve) => setTimeout(resolve, 10));
        return originalSet(items);
      }
    );
    vi.stubGlobal("chrome", chromeMock);

    await import("../src/options/options");
    await vi.advanceTimersByTimeAsync(50);

    // Step 1: Individual removal of Rust
    document
      .querySelector<HTMLButtonElement>(
        '.game-row[data-game-key="rust"] .btn-primary'
      )!
      .click();
    await vi.advanceTimersByTimeAsync(50);

    // Step 2: Clear All Games (remaining VALORANT)
    (document.getElementById("clear-games-btn") as HTMLButtonElement).click();
    (document.getElementById("clear-confirm-btn") as HTMLButtonElement).click();
    await vi.advanceTimersByTimeAsync(50);

    const undoBanner = document.getElementById("undo-banner")!;
    const undoBtn = document.getElementById("undo-btn") as HTMLButtonElement;

    // Rapid double-click on Undo before the first mergeGamePreferences resolves.
    undoBtn.click();
    undoBtn.click();
    await vi.advanceTimersByTimeAsync(100);

    // If only one undo executed, clicking Undo once more (while banner is still visible) must restore Rust.
    if (!undoBanner.hidden) {
      undoBtn.click();
      await vi.advanceTimersByTimeAsync(50);
    }

    expect(document.getElementById("followed-count")?.textContent).toBe("2");
    expect(
      document.querySelector('.game-row[data-game-key="valorant"]')
    ).not.toBeNull();
    expect(
      document.querySelector('.game-row[data-game-key="rust"]')
    ).not.toBeNull();
    expect(undoBanner.hidden).toBe(true);
  });

  it("does not show Active drop badge for expired cached campaigns with stale status ACTIVE", async () => {
    const now = Date.now();
    const { chromeMock } = createPolishChromeMock({
      prefs: [
        {
          key: "valorant",
          displayName: "VALORANT",
          status: "followed",
          twitchGameId: "g-val",
          updatedAt: now
        },
        {
          key: "rust",
          displayName: "Rust",
          status: "followed",
          twitchGameId: "g-rust",
          updatedAt: now
        }
      ],
      cache: {
        fetchedAt: now,
        source: "gql",
        authState: "authenticated",
        campaigns: [
          makePolishCampaign({
            id: "camp-expired",
            gameId: "g-val",
            gameKey: "valorant",
            gameName: "VALORANT",
            status: "ACTIVE",
            endAt: new Date(now - 60_000).toISOString()
          }),
          makePolishCampaign({
            id: "camp-live",
            gameId: "g-rust",
            gameKey: "rust",
            gameName: "Rust",
            status: "ACTIVE",
            endAt: new Date(now + 60_000).toISOString()
          })
        ]
      }
    });
    vi.stubGlobal("chrome", chromeMock);

    await import("../src/options/options");
    await vi.advanceTimersByTimeAsync(50);

    expect(
      document.querySelector('.game-row[data-game-key="valorant"] .badge-active')
    ).toBeNull();
    expect(
      document.querySelector('.game-row[data-game-key="rust"] .badge-active')
    ).not.toBeNull();
  });

  it("shows warning status with tooltip on partialFailure and routes General Settings errors to #settings-feedback", async () => {
    const now = Date.now();
    const { chromeMock } = createPolishChromeMock({
      cache: {
        fetchedAt: now - 5 * 60_000,
        lastAttemptedAt: now - 60_000,
        lastErrorAt: now - 60_000,
        source: "gql",
        authState: "authenticated",
        partialFailure: true,
        warningMessage: "Some details unavailable.",
        campaigns: []
      }
    });
    vi.stubGlobal("chrome", chromeMock);

    await import("../src/options/options");
    await vi.advanceTimersByTimeAsync(50);

    const statusEl = document.getElementById("cache-status-text")!;
    expect(statusEl.classList.contains("is-warning")).toBe(true);
    expect(statusEl.textContent).toContain("Some details unavailable.");
    expect(statusEl.title).toContain("Last attempt:");
    expect(statusEl.title).toContain("Last error:");

    const filteringCheckbox = document.getElementById(
      "enable-filtering"
    ) as HTMLInputElement;
    const settingsFeedback = document.getElementById(
      "settings-feedback"
    ) as HTMLParagraphElement;
    const backupFeedback = document.getElementById(
      "backup-feedback"
    ) as HTMLParagraphElement;

    chromeMock.storage.sync.set.mockRejectedValueOnce(
      new Error("MAX_WRITE_OPERATIONS_PER_MINUTE quota exceeded")
    );
    filteringCheckbox.checked = false;
    filteringCheckbox.dispatchEvent(new Event("change"));
    await vi.advanceTimersByTimeAsync(50);

    expect(settingsFeedback.hidden).toBe(false);
    expect(settingsFeedback.classList.contains("is-error")).toBe(true);
    expect(settingsFeedback.textContent).toContain("Failed to save settings:");
    expect(backupFeedback.hidden).toBe(true);
  });
});
