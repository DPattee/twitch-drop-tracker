// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  CAMPAIGN_CACHE_KEY,
  GAMES_META_KEY,
  GAMES_SHARD_PREFIX,
  SETTINGS_KEY,
  packShards
} from "../src/shared/storage";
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

const nodeFs = (await import("node:fs" as string)) as {
  readFileSync(filePath: string, encoding: string): string;
};
const nodePath = (await import("node:path" as string)) as {
  resolve(...segments: string[]): string;
};
const cwd = (
  globalThis as unknown as { process: { cwd(): string } }
).process.cwd();

const POPUP_HTML = nodeFs.readFileSync(
  nodePath.resolve(cwd, "src/popup/popup.html"),
  "utf8"
);

function loadPopupBody(): void {
  const match = POPUP_HTML.match(/<body[^>]*>([\s\S]*?)<\/body>/i);
  const bodyHtml = (match ? match[1] : POPUP_HTML).replace(
    /<script\b[^>]*>[\s\S]*?<\/script>/gi,
    ""
  );
  document.body.innerHTML = bodyHtml;
}

function createMockStorageArea(initial: Record<string, unknown> = {}) {
  const store = new Map<string, unknown>(Object.entries(initial));
  return {
    get: vi.fn(
      async (
        keys?: string | string[] | Record<string, unknown> | null
      ): Promise<Record<string, unknown>> => {
        const result: Record<string, unknown> = {};
        if (keys === undefined || keys === null) {
          for (const [k, v] of store.entries()) {
            result[k] = v;
          }
          return result;
        }
        if (typeof keys === "string") {
          if (store.has(keys)) {
            result[keys] = store.get(keys);
          }
          return result;
        }
        if (Array.isArray(keys)) {
          for (const k of keys) {
            if (store.has(k)) {
              result[k] = store.get(k);
            }
          }
          return result;
        }
        for (const [k, fallback] of Object.entries(keys)) {
          result[k] = store.has(k) ? store.get(k) : fallback;
        }
        return result;
      }
    ),
    set: vi.fn(async (items: Record<string, unknown>): Promise<void> => {
      for (const [k, v] of Object.entries(items)) {
        store.set(k, v);
      }
    }),
    remove: vi.fn(async (keys: string | string[]): Promise<void> => {
      for (const k of Array.isArray(keys) ? keys : [keys]) {
        store.delete(k);
      }
    }),
    _raw: store
  };
}

describe("popup UI", () => {
  let syncArea: ReturnType<typeof createMockStorageArea>;
  let localArea: ReturnType<typeof createMockStorageArea>;
  let listeners: Set<StorageChangeListener>;

  beforeEach(() => {
    vi.resetModules();
    loadPopupBody();
    listeners = new Set<StorageChangeListener>();
    syncArea = createMockStorageArea();
    localArea = createMockStorageArea();

    vi.stubGlobal("chrome", {
      runtime: {
        sendMessage: vi.fn(async () => ({ ok: true })),
        openOptionsPage: vi.fn()
      },
      tabs: {
        query: vi.fn(async () => []),
        sendMessage: vi.fn(async () => undefined),
        create: vi.fn(async () => ({ id: 1 }))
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
    document.body.innerHTML = "";
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("renders .banner.warning safely via textContent when cache.partialFailure is true", async () => {
    const xssPayload = '<img src=x onerror="alert(1)"> Partial load';
    const cache: CampaignCache = {
      fetchedAt: Date.now() - 5 * 60 * 1000,
      source: "gql",
      authState: "authenticated",
      partialFailure: true,
      warningMessage: xssPayload,
      campaigns: []
    };
    localArea._raw.set(CAMPAIGN_CACHE_KEY, cache);

    await import("../src/popup/popup");

    const banner = document.getElementById("auth-banner") as HTMLDivElement;
    await vi.waitFor(() => {
      expect(banner.hidden).toBe(false);
    });

    expect(banner.classList.contains("banner")).toBe(true);
    expect(banner.classList.contains("warning")).toBe(true);
    expect(banner.classList.contains("error")).toBe(false);
    expect(banner.textContent).toBe(xssPayload);
    expect(banner.querySelector("img")).toBeNull();
  });

  it("renders default warning message on partialFailure when warningMessage is omitted", async () => {
    const cache: CampaignCache = {
      fetchedAt: Date.now() - 5 * 60 * 1000,
      source: "gql",
      authState: "authenticated",
      partialFailure: true,
      campaigns: []
    };
    localArea._raw.set(CAMPAIGN_CACHE_KEY, cache);

    await import("../src/popup/popup");

    const banner = document.getElementById("auth-banner") as HTMLDivElement;
    await vi.waitFor(() => {
      expect(banner.hidden).toBe(false);
    });

    expect(banner.classList.contains("warning")).toBe(true);
    expect(banner.textContent).toBe(
      "Some campaign drop details could not be loaded."
    );
  });

  it("preserves #last-updated from cache.fetchedAt when authState is error (never shows 'just now' for failed scan)", async () => {
    const twoHoursAgo = Date.now() - 2 * 60 * 60 * 1000;
    const cache: CampaignCache = {
      fetchedAt: twoHoursAgo,
      lastAttemptedAt: Date.now(),
      lastErrorAt: Date.now(),
      source: "gql",
      authState: "error",
      errorMessage: "Twitch GQL request failed with HTTP 503.",
      campaigns: []
    };
    localArea._raw.set(CAMPAIGN_CACHE_KEY, cache);

    await import("../src/popup/popup");

    const banner = document.getElementById("auth-banner") as HTMLDivElement;
    const lastUpdated = document.getElementById(
      "last-updated"
    ) as HTMLSpanElement;

    await vi.waitFor(() => {
      expect(banner.hidden).toBe(false);
    });

    expect(banner.classList.contains("error")).toBe(true);
    expect(banner.textContent).toBe("Twitch GQL request failed with HTTP 503.");
    expect(lastUpdated.textContent).toBe("Last updated 2h ago");
    expect(lastUpdated.textContent).not.toContain("just now");
  });

  it("displays 'Never scanned' in #last-updated when authState is error with fetchedAt === 0", async () => {
    const cache: CampaignCache = {
      fetchedAt: 0,
      lastAttemptedAt: Date.now(),
      lastErrorAt: Date.now(),
      source: "gql",
      authState: "error",
      errorMessage: "Network error contacting Twitch GQL",
      campaigns: []
    };
    localArea._raw.set(CAMPAIGN_CACHE_KEY, cache);

    await import("../src/popup/popup");

    const banner = document.getElementById("auth-banner") as HTMLDivElement;
    const lastUpdated = document.getElementById(
      "last-updated"
    ) as HTMLSpanElement;

    await vi.waitFor(() => {
      expect(banner.hidden).toBe(false);
    });

    expect(banner.classList.contains("error")).toBe(true);
    expect(lastUpdated.textContent).toBe("Never scanned");
  });
});

function cloneA11yValue<T>(value: T): T {
  return value === undefined ? value : (JSON.parse(JSON.stringify(value)) as T);
}

function createA11yChromeMock(options?: {
  settings?: ExtensionSettings;
  prefs?: GamePreference[];
  cache?: CampaignCache | null;
}) {
  const listeners = new Set<StorageChangeListener>();
  const syncStore = new Map<string, unknown>();
  const localStore = new Map<string, unknown>();

  if (options?.settings) {
    syncStore.set(SETTINGS_KEY, cloneA11yValue(options.settings));
  }
  if (options?.prefs && options.prefs.length > 0) {
    const shards = packShards(options.prefs);
    syncStore.set(GAMES_META_KEY, {
      version: 2,
      shardCount: shards.length,
      updatedAt: Date.now()
    });
    shards.forEach((shard, idx) => {
      syncStore.set(`${GAMES_SHARD_PREFIX}${idx}`, cloneA11yValue(shard));
    });
  }
  if (options?.cache) {
    localStore.set(CAMPAIGN_CACHE_KEY, cloneA11yValue(options.cache));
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
              result[k] = cloneA11yValue(v);
            }
            return result;
          }
          if (typeof keys === "string") {
            if (store.has(keys)) {
              result[keys] = cloneA11yValue(store.get(keys));
            }
            return result;
          }
          if (Array.isArray(keys)) {
            for (const k of keys) {
              if (store.has(k)) {
                result[k] = cloneA11yValue(store.get(k));
              }
            }
            return result;
          }
          for (const [k, fallback] of Object.entries(keys)) {
            result[k] = store.has(k) ? cloneA11yValue(store.get(k)) : fallback;
          }
          return result;
        }
      ),
      set: vi.fn(async (items: Record<string, unknown>): Promise<void> => {
        const changes: Record<string, chrome.storage.StorageChange> = {};
        for (const [k, v] of Object.entries(items)) {
          const oldValue = store.has(k) ? cloneA11yValue(store.get(k)) : undefined;
          store.set(k, cloneA11yValue(v));
          changes[k] = { oldValue, newValue: cloneA11yValue(v) };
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
            const oldValue = cloneA11yValue(store.get(k));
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

  const sendMessage = vi.fn(async () => ({ ok: true }));
  const tabsCreate = vi.fn(async () => ({}));
  const tabsQuery = vi.fn(async () => [{ id: 1, url: "https://example.com/" }]);
  const tabsSendMessage = vi.fn(async () => ({ ok: false }));
  const openOptionsPage = vi.fn();

  const chromeMock = {
    storage: {
      sync: makeArea(syncStore, "sync"),
      local: makeArea(localStore, "local"),
      onChanged: {
        addListener: vi.fn((fn: StorageChangeListener) => {
          listeners.add(fn);
        }),
        removeListener: vi.fn((fn: StorageChangeListener) => {
          listeners.delete(fn);
        })
      }
    },
    runtime: {
      sendMessage,
      openOptionsPage
    },
    tabs: {
      query: tabsQuery,
      sendMessage: tabsSendMessage,
      create: tabsCreate
    }
  };

  return {
    chromeMock,
    sendMessage,
    tabsCreate,
    tabsQuery,
    tabsSendMessage,
    openOptionsPage
  };
}

function makeDrop(overrides: Partial<WatchDropStatus> = {}): WatchDropStatus {
  return {
    id: overrides.id ?? "drop-1",
    name: overrides.name ?? "Skin",
    requiredMinutesWatched: overrides.requiredMinutesWatched ?? 60,
    currentMinutesWatched: overrides.currentMinutesWatched ?? 0,
    isClaimed: overrides.isClaimed ?? false,
    isCollected: overrides.isCollected ?? false
  };
}

function makeCampaign(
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
    gameSlug: overrides.gameSlug ?? "valorant",
    startAt: overrides.startAt ?? new Date(now - 3600_000).toISOString(),
    endAt: overrides.endAt ?? new Date(now + 10 * 3600_000).toISOString(),
    watchDrops: overrides.watchDrops ?? [makeDrop()],
    ignoredSubDropCount: overrides.ignoredSubDropCount ?? 0
  };
}

describe("popup UI & accessibility", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-25T12:00:00.000Z"));
    document.body.innerHTML = "";
    loadPopupBody();
  });

  afterEach(() => {
    window.dispatchEvent(new Event("pagehide"));
    vi.useRealTimers();
    vi.unstubAllGlobals();
    document.body.innerHTML = "";
  });

  it("renders valid non-nested ARIA sibling buttons in campaign cards and wires trigger/watch actions", async () => {
    const now = Date.now();
    const { chromeMock, sendMessage, tabsCreate } = createA11yChromeMock({
      prefs: [
        {
          key: "valorant",
          displayName: "VALORANT",
          status: "followed",
          twitchGameId: "g-1",
          slug: "valorant",
          updatedAt: now
        }
      ],
      cache: {
        fetchedAt: now - 2 * 60_000,
        source: "gql",
        authState: "authenticated",
        campaigns: [makeCampaign()]
      }
    });
    vi.stubGlobal("chrome", chromeMock);

    await import("../src/popup/popup");
    await vi.advanceTimersByTimeAsync(0);

    const cards = document.querySelectorAll<HTMLElement>(".campaign-card");
    expect(cards).toHaveLength(1);

    const card = cards[0];
    expect(card.getAttribute("role")).toBeNull();
    expect(card.hasAttribute("tabindex")).toBe(false);

    const trigger = card.querySelector<HTMLButtonElement>(".campaign-card-trigger");
    const watchBtn = card.querySelector<HTMLButtonElement>(".watch-btn");
    expect(trigger).not.toBeNull();
    expect(watchBtn).not.toBeNull();
    expect(trigger?.contains(watchBtn!)).toBe(false);

    // Verify no interactive controls are nested inside any button or [role="button"]
    const interactiveContainers = document.querySelectorAll(
      'button, [role="button"], a[href]'
    );
    for (const container of interactiveContainers) {
      const nestedInteractive = container.querySelector(
        'button, [role="button"], a[href], input, select, textarea'
      );
      expect(nestedInteractive).toBeNull();
    }

    trigger!.click();
    expect(sendMessage).toHaveBeenCalledWith({
      type: "FOCUS_OR_OPEN_CAMPAIGNS",
      gameKey: "valorant",
      campaignId: "camp-1"
    });

    watchBtn!.click();
    expect(tabsCreate).toHaveBeenCalledWith({
      url: "https://www.twitch.tv/directory/category/valorant?filter=drops"
    });
  });

  it("distinguishes Ready to claim / N ready to claim from Collected pills and exposes Inventory quick link", async () => {
    const now = Date.now();
    const { chromeMock } = createA11yChromeMock({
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
        },
        {
          key: "apex legends",
          displayName: "Apex Legends",
          status: "followed",
          twitchGameId: "g-3",
          updatedAt: now
        }
      ],
      cache: {
        fetchedAt: now - 60_000,
        source: "gql",
        authState: "authenticated",
        campaigns: [
          makeCampaign({
            id: "partial-ready",
            gameId: "g-1",
            gameKey: "valorant",
            gameName: "VALORANT",
            endAt: new Date(now + 12 * 3600_000).toISOString(),
            watchDrops: [
              makeDrop({ id: "d1", isCollected: true, isClaimed: false }),
              makeDrop({ id: "d2", isCollected: true, isClaimed: false }),
              makeDrop({ id: "d3", isCollected: false, isClaimed: false })
            ]
          }),
          makeCampaign({
            id: "all-earned-unclaimed",
            gameId: "g-2",
            gameKey: "rust",
            gameName: "Rust",
            endAt: new Date(now + 8 * 3600_000).toISOString(),
            watchDrops: [
              makeDrop({ id: "r1", isCollected: true, isClaimed: false })
            ]
          }),
          makeCampaign({
            id: "all-claimed",
            gameId: "g-3",
            gameKey: "apex legends",
            gameName: "Apex Legends",
            endAt: new Date(now + 6 * 3600_000).toISOString(),
            watchDrops: [
              makeDrop({ id: "a1", isCollected: true, isClaimed: true })
            ]
          })
        ]
      }
    });
    vi.stubGlobal("chrome", chromeMock);

    await import("../src/popup/popup");
    await vi.advanceTimersByTimeAsync(0);

    const inventoryLink = document.getElementById(
      "inventory-link"
    ) as HTMLAnchorElement | null;
    expect(inventoryLink).not.toBeNull();
    expect(inventoryLink?.href).toBe("https://www.twitch.tv/drops/inventory");

    const cards = Array.from(
      document.querySelectorAll<HTMLElement>(".campaign-card")
    );
    expect(cards).toHaveLength(3);

    const byGame = new Map<string, string[]>();
    for (const card of cards) {
      const game = card.querySelector(".campaign-game")?.textContent ?? "";
      const pills = Array.from(card.querySelectorAll(".tdt-pill")).map(
        (p) => p.textContent ?? ""
      );
      byGame.set(game, pills);
    }

    expect(byGame.get("VALORANT")).toContain("2 ready to claim");
    expect(byGame.get("VALORANT")).toContain("2/3 drops");
    expect(byGame.get("Rust")).toEqual(["Ready to claim"]);
    expect(byGame.get("Apex Legends")).toEqual(["Collected"]);

    const cardByGame = new Map<string, HTMLElement>();
    for (const card of cards) {
      cardByGame.set(card.querySelector(".campaign-game")?.textContent ?? "", card);
    }
    expect(cardByGame.get("Rust")?.classList.contains("tdt-dimmed")).toBe(false);
    expect(cardByGame.get("Apex Legends")?.classList.contains("tdt-dimmed")).toBe(true);
  });

  it("renders non-urgent degraded-mode fallback pills in popup when campaign detailsUnavailable is true", async () => {
    const now = Date.now();
    const { chromeMock } = createA11yChromeMock({
      prefs: [
        {
          key: "valorant",
          displayName: "VALORANT",
          status: "followed",
          twitchGameId: "g-1",
          updatedAt: now
        }
      ],
      cache: {
        fetchedAt: now,
        source: "gql",
        authState: "authenticated",
        partialFailure: true,
        warningMessage: "Some campaign drop details could not be loaded.",
        campaigns: [
          {
            ...makeCampaign({
              id: "unknown-1",
              endAt: new Date(now + 6 * 3600_000).toISOString(),
              watchDrops: []
            }),
            detailsUnavailable: true
          }
        ]
      }
    });
    vi.stubGlobal("chrome", chromeMock);

    await import("../src/popup/popup");
    await vi.advanceTimersByTimeAsync(0);

    const card = document.querySelector<HTMLElement>(".campaign-card")!;
    expect(card.classList.contains("tdt-glow-expiring")).toBe(false);
    expect(card.classList.contains("tdt-dimmed")).toBe(false);
    expect(card.querySelector(".tdt-glow-followed")).toBeNull();
    expect(card.querySelector(".tdt-pill-urgent")).toBeNull();
    expect(card.querySelector(".campaign-end-date")?.classList.contains("is-urgent")).toBe(false);

    const pills = Array.from(card.querySelectorAll(".tdt-pill")).map((p) => p.textContent);
    expect(pills).toEqual(["Ends in 6h", "Drop status unknown"]);
  });

  it("refreshes #last-updated and card Ends in pill in place every 30s without destroying focused elements, and clears on pagehide", async () => {
    const startNow = Date.now();
    const fetchedAt = startNow - 60_000; // 1m ago
    const endAt = new Date(startNow + 60 * 60_000 + 30_000).toISOString(); // 1h 0m 30s left

    const { chromeMock } = createA11yChromeMock({
      prefs: [
        {
          key: "valorant",
          displayName: "VALORANT",
          status: "followed",
          twitchGameId: "g-1",
          updatedAt: startNow
        }
      ],
      cache: {
        fetchedAt,
        source: "gql",
        authState: "authenticated",
        campaigns: [
          makeCampaign({
            id: "expiring-1",
            endAt,
            watchDrops: [makeDrop({ isCollected: false })]
          })
        ]
      }
    });
    vi.stubGlobal("chrome", chromeMock);

    const addWindowListenerSpy = vi.spyOn(window, "addEventListener");
    const { TIMESTAMP_REFRESH_INTERVAL_MS } = await import("../src/popup/popup");
    await vi.advanceTimersByTimeAsync(0);
    expect(addWindowListenerSpy).not.toHaveBeenCalledWith(
      "unload",
      expect.anything()
    );

    const lastUpdatedEl = document.getElementById("last-updated")!;
    const triggerEl = document.querySelector<HTMLButtonElement>(
      ".campaign-card-trigger"
    )!;
    const urgentPill = document.querySelector<HTMLElement>(
      ".tdt-pill-urgent[data-tdt-end-at]"
    )!;

    expect(lastUpdatedEl.textContent).toBe("Last updated 1m ago");
    expect(urgentPill.textContent).toBe("Ends in 1h");

    triggerEl.focus();
    expect(document.activeElement).toBe(triggerEl);

    // Advance 60s (2 intervals of 30s) so both relative strings tick over.
    await vi.advanceTimersByTimeAsync(TIMESTAMP_REFRESH_INTERVAL_MS * 2);

    // Element identity and keyboard focus inside #campaigns-list are preserved!
    expect(document.activeElement).toBe(triggerEl);
    expect(
      document.querySelector(".campaign-card-trigger")
    ).toBe(triggerEl);
    expect(
      document.querySelector(".tdt-pill-urgent[data-tdt-end-at]")
    ).toBe(urgentPill);

    expect(lastUpdatedEl.textContent).toBe("Last updated 2m ago");
    expect(urgentPill.textContent).toBe("Ends in 59m");

    // Dispatching pagehide clears the periodic timer.
    window.dispatchEvent(new Event("pagehide"));
    await vi.advanceTimersByTimeAsync(TIMESTAMP_REFRESH_INTERVAL_MS * 4);
    expect(lastUpdatedEl.textContent).toBe("Last updated 2m ago");
  });

  it("preserves .watch-btn focus on 30s tick and escapes untrusted XSS strings via textContent", async () => {
    const startNow = Date.now();
    const xssPayload = `<img src=x onerror="window.__xss=1">`;

    const { chromeMock } = createA11yChromeMock({
      prefs: [
        {
          key: "xssgame",
          displayName: xssPayload,
          status: "followed",
          twitchGameId: "g-1",
          updatedAt: startNow
        }
      ],
      cache: {
        fetchedAt: startNow - 60_000,
        source: "gql",
        authState: "error",
        errorMessage: xssPayload,
        campaigns: [
          makeCampaign({
            id: "xss-camp",
            name: `<script>window.__xss=2</script>`,
            gameId: "g-1",
            gameKey: "xssgame",
            gameName: xssPayload,
            endAt: new Date(startNow + 2 * 3600_000).toISOString(),
            watchDrops: [makeDrop({ isCollected: false })]
          })
        ]
      }
    });
    vi.stubGlobal("chrome", chromeMock);

    const { TIMESTAMP_REFRESH_INTERVAL_MS } = await import("../src/popup/popup");
    await vi.advanceTimersByTimeAsync(0);

    expect(
      document.getElementById("auth-banner")?.querySelector("img, script")
    ).toBeNull();
    expect(
      document.getElementById("campaigns-list")?.querySelector("img, script")
    ).toBeNull();
    expect(document.querySelector(".campaign-game")?.textContent).toBe(
      xssPayload
    );

    const watchBtn = document.querySelector<HTMLButtonElement>(".watch-btn")!;
    watchBtn.focus();
    expect(document.activeElement).toBe(watchBtn);

    await vi.advanceTimersByTimeAsync(TIMESTAMP_REFRESH_INTERVAL_MS * 2);
    expect(document.activeElement).toBe(watchBtn);
    expect(document.getElementById("last-updated")?.textContent).toBe(
      "Last updated 2m ago"
    );
  });

  it("does not display malformed 'Ends in Ended' text when an expiring campaign crosses endAt while popup stays open", async () => {
    const startNow = Date.now();
    const { chromeMock } = createA11yChromeMock({
      prefs: [
        {
          key: "valorant",
          displayName: "VALORANT",
          status: "followed",
          twitchGameId: "g-1",
          updatedAt: startNow
        }
      ],
      cache: {
        fetchedAt: startNow,
        source: "gql",
        authState: "authenticated",
        campaigns: [
          makeCampaign({
            id: "ending-now",
            endAt: new Date(startNow + 20_000).toISOString(),
            watchDrops: [makeDrop({ isCollected: false })]
          })
        ]
      }
    });
    vi.stubGlobal("chrome", chromeMock);

    const { TIMESTAMP_REFRESH_INTERVAL_MS } = await import("../src/popup/popup");
    await vi.advanceTimersByTimeAsync(0);

    const urgentPill = document.querySelector<HTMLElement>(
      ".tdt-pill-urgent[data-tdt-end-at]"
    )!;
    expect(urgentPill.textContent).toBe("Ends in < 1m");

    await vi.advanceTimersByTimeAsync(TIMESTAMP_REFRESH_INTERVAL_MS);
    expect(urgentPill.textContent).toBe("Ended");
    const card = document.querySelector<HTMLElement>(".campaign-card")!;
    expect(card.classList.contains("tdt-glow-expiring")).toBe(false);
    expect(card.querySelector(".tdt-glow-followed")).toBeNull();
    expect(
      card.querySelector(".campaign-end-date")?.classList.contains("is-urgent")
    ).toBe(false);
  });

  it("promotes uncollected card to .tdt-glow-expiring in place when crossing the 48h boundary and sets #last-updated tooltip", async () => {
    const startNow = Date.now();
    const { chromeMock } = createA11yChromeMock({
      prefs: [
        {
          key: "valorant",
          displayName: "VALORANT",
          status: "followed",
          twitchGameId: "g-1",
          updatedAt: startNow
        }
      ],
      cache: {
        fetchedAt: startNow - 120_000,
        lastAttemptedAt: startNow - 30_000,
        lastErrorAt: startNow - 30_000,
        source: "gql",
        authState: "error",
        errorMessage: "Temporary timeout",
        campaigns: [
          makeCampaign({
            id: "crossing-48h",
            endAt: new Date(startNow + 48 * 3600_000 + 20_000).toISOString(),
            watchDrops: [makeDrop({ isCollected: false })]
          })
        ]
      }
    });
    vi.stubGlobal("chrome", chromeMock);

    const { TIMESTAMP_REFRESH_INTERVAL_MS } = await import("../src/popup/popup");
    await vi.advanceTimersByTimeAsync(0);

    const lastUpdated = document.getElementById("last-updated")!;
    expect(lastUpdated.title).toContain("Last attempt:");
    expect(lastUpdated.title).toContain("Last error:");

    const card = document.querySelector<HTMLElement>(".campaign-card")!;
    const trigger = card.querySelector<HTMLButtonElement>(".campaign-card-trigger")!;
    trigger.focus();

    expect(card.classList.contains("tdt-glow-expiring")).toBe(false);
    expect(card.querySelector(".tdt-pill-urgent")).toBeNull();

    // Advance 30s -> now <= 48h remaining
    await vi.advanceTimersByTimeAsync(TIMESTAMP_REFRESH_INTERVAL_MS);

    expect(document.activeElement).toBe(trigger);
    expect(card.classList.contains("tdt-glow-expiring")).toBe(true);
    expect(
      card.querySelector(".campaign-end-date")?.classList.contains("is-urgent")
    ).toBe(true);
    expect(card.querySelector(".tdt-pill-urgent")?.textContent).toMatch(
      /^Ends in /
    );
  });
});
