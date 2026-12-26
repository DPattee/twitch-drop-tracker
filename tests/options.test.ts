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
