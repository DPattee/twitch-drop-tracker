// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RuntimeRequest } from "../src/shared/messages";
import {
  CAMPAIGN_CACHE_KEY,
  GAMES_META_KEY,
  GAMES_SHARD_PREFIX,
  SETTINGS_KEY,
  packShards
} from "../src/shared/storage";
import type {
  CampaignCache,
  ExtensionSettings,
  CampaignSnapshot,
  GamePreference
} from "../src/shared/types";

type StorageChangeListener = (
  changes: Record<string, chrome.storage.StorageChange>,
  areaName: string
) => void;

type RuntimeMessageListener = (
  message: unknown,
  sender: chrome.runtime.MessageSender,
  sendResponse: (response?: unknown) => void
) => boolean | void;

function createCampaignDom(games: Array<{ gameName: string; campaignName: string; dateText: string }>): string {
  const rowsHtml = games
    .map(
      (game, idx) => `
      <div class="accordion-item" data-testid="row-${idx}">
        <button aria-expanded="false">
          <img src="box-${idx}.jpg" alt="${game.gameName}" />
          <div>
            <h3>${game.gameName}</h3>
            <p>${game.campaignName}</p>
            <span>${game.dateText}</span>
          </div>
        </button>
      </div>
    `
    )
    .join("\n");

  return `
    <main>
      <h1>Drops &amp; Rewards</h1>
      <section>
        <h2>All Campaigns</h2>
        ${rowsHtml}
      </section>
    </main>
  `;
}

function createMockChrome(options?: {
  preferences?: GamePreference[];
  cache?: CampaignCache | null;
}) {
  const syncStore = new Map<string, unknown>();
  const localStore = new Map<string, unknown>();
  const storageListeners = new Set<StorageChangeListener>();
  const runtimeMessageListeners = new Set<RuntimeMessageListener>();

  syncStore.set(SETTINGS_KEY, {
    enableFiltering: true,
    enableNotifications: false,
    scanIntervalMinutes: 30
  });

  if (options?.preferences && options.preferences.length > 0) {
    const shards = packShards(options.preferences);
    syncStore.set(GAMES_META_KEY, {
      version: 2,
      shardCount: shards.length,
      updatedAt: Date.now()
    });
    shards.forEach((shard, index) => {
      syncStore.set(`${GAMES_SHARD_PREFIX}${index}`, shard);
    });
  }

  if (options?.cache) {
    localStore.set(CAMPAIGN_CACHE_KEY, options.cache);
  }

  function makeStorageArea(store: Map<string, unknown>) {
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
        for (const [k, v] of Object.entries(items)) {
          store.set(k, structuredClone(v));
        }
      }),
      remove: vi.fn(async (keys: string | string[]): Promise<void> => {
        for (const k of Array.isArray(keys) ? keys : [keys]) {
          store.delete(k);
        }
      })
    };
  }

  const syncArea = makeStorageArea(syncStore);
  const localArea = makeStorageArea(localStore);

  const chromeMock = {
    storage: {
      sync: syncArea,
      local: localArea,
      onChanged: {
        addListener: vi.fn((cb: StorageChangeListener) => {
          storageListeners.add(cb);
        }),
        removeListener: vi.fn((cb: StorageChangeListener) => {
          storageListeners.delete(cb);
        })
      }
    },
    runtime: {
      sendMessage: vi.fn(async () => ({ ok: true })),
      onMessage: {
        addListener: vi.fn((cb: RuntimeMessageListener) => {
          runtimeMessageListeners.add(cb);
        }),
        removeListener: vi.fn((cb: RuntimeMessageListener) => {
          runtimeMessageListeners.delete(cb);
        })
      }
    }
  };

  return {
    chromeMock,
    syncArea,
    localArea,
    storageListeners,
    runtimeMessageListeners,
    sendRuntimeMessage: async (message: unknown): Promise<unknown> => {
      let resolved: unknown;
      for (const listener of runtimeMessageListeners) {
        await new Promise<void>((done) => {
          const isAsync = listener(
            message,
            {} as chrome.runtime.MessageSender,
            (resp) => {
              resolved = resp;
              done();
            }
          );
          if (!isAsync) {
            done();
          }
        });
      }
      return resolved;
    }
  };
}

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 12; i += 1) {
    await Promise.resolve();
  }
}

function createToastTestStorageArea(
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
      const keyList = Array.isArray(keys) ? keys : [keys];
      const changes: Record<string, chrome.storage.StorageChange> = {};
      for (const k of keyList) {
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

function renderToastTestDropsDom(): void {
  document.body.innerHTML = `
    <main>
      <h1>Drops &amp; Rewards</h1>
      <section>
        <div class="accordion-item" data-testid="valorant-row">
          <button aria-expanded="false">
            <img src="box.jpg" alt="VALORANT" />
            <div>
              <h3>VALORANT</h3>
              <p>VCT Masters Drops</p>
              <span>Dec 21, 2026 - Dec 28, 2026</span>
            </div>
          </button>
        </div>
      </section>
    </main>
  `;
}

function seedGamesInToastSync(
  syncArea: ReturnType<typeof createToastTestStorageArea>,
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

describe("content script storage rejection toast and reconciliation", () => {
  let listeners: Set<StorageChangeListener>;
  let syncArea: ReturnType<typeof createToastTestStorageArea>;
  let localArea: ReturnType<typeof createToastTestStorageArea>;
  let loadedContent: typeof import("../src/content/content") | null = null;

  beforeEach(() => {
    vi.resetModules();
    window.history.replaceState(null, "", "/drops/campaigns");
    renderToastTestDropsDom();

    listeners = new Set<StorageChangeListener>();
    syncArea = createToastTestStorageArea("sync", listeners);
    localArea = createToastTestStorageArea("local", listeners);
    syncArea._raw.set(SETTINGS_KEY, {
      enableFiltering: true,
      enableNotifications: false,
      scanIntervalMinutes: 30
    });

    const freshCache: CampaignCache = {
      fetchedAt: Date.now(),
      source: "gql",
      authState: "authenticated",
      campaigns: []
    };
    localArea._raw.set(CAMPAIGN_CACHE_KEY, freshCache);

    vi.stubGlobal("chrome", {
      storage: {
        sync: syncArea,
        local: localArea,
        onChanged: {
          addListener: vi.fn((cb: StorageChangeListener) => listeners.add(cb)),
          removeListener: vi.fn((cb: StorageChangeListener) => listeners.delete(cb))
        }
      },
      runtime: {
        onMessage: {
          addListener: vi.fn(),
          removeListener: vi.fn()
        },
        sendMessage: vi.fn(async () => ({ ok: true }))
      }
    });
  });

  afterEach(() => {
    loadedContent?.cleanupContentScript();
    loadedContent = null;
    document.querySelector(".tdt-toast")?.remove();
    vi.unstubAllGlobals();
  });

  it("displays .tdt-toast via textContent and reconciles back to neutral when Follow write fails", async () => {
    loadedContent = await import("../src/content/content");

    await vi.waitFor(() => {
      expect(document.querySelector(".tdt-row-controls")).not.toBeNull();
    });

    const followBtn = document.querySelector<HTMLButtonElement>(".tdt-btn-follow")!;
    expect(followBtn.getAttribute("aria-pressed")).toBe("false");

    syncArea.set.mockRejectedValueOnce(
      new Error("MAX_WRITE_OPERATIONS_PER_MINUTE quota exceeded")
    );
    followBtn.click();

    await vi.waitFor(() => {
      expect(document.querySelector(".tdt-toast")).not.toBeNull();
    });

    const toast = document.querySelector<HTMLElement>(".tdt-toast")!;
    const msgEl = toast.querySelector<HTMLElement>(".tdt-toast-message")!;
    expect(toast.getAttribute("role")).toBe("alert");
    expect(msgEl.textContent).toContain("rate limit");

    // Reconciled back to persisted neutral state
    expect(followBtn.textContent).toBe("Follow");
    expect(followBtn.getAttribute("aria-pressed")).toBe("false");
    expect(followBtn.classList.contains("tdt-btn-active")).toBe(false);

    // Dismiss button removes the toast
    const dismissBtn = toast.querySelector<HTMLButtonElement>(".tdt-toast-dismiss")!;
    dismissBtn.click();
    expect(document.querySelector(".tdt-toast")).toBeNull();
  });

  it("renders raw error text safely via textContent without HTML injection and preserves persisted followed state on Ignore failure", async () => {
    seedGamesInToastSync(syncArea, [
      {
        key: "valorant",
        displayName: "VALORANT",
        status: "followed",
        updatedAt: 100
      }
    ]);

    loadedContent = await import("../src/content/content");

    await vi.waitFor(() => {
      const followBtn = document.querySelector<HTMLButtonElement>(".tdt-btn-follow");
      expect(followBtn?.getAttribute("aria-pressed")).toBe("true");
    });

    const row = document.querySelector<HTMLElement>("[data-testid='valorant-row']")!;
    const followBtn = document.querySelector<HTMLButtonElement>(".tdt-btn-follow")!;
    const ignoreBtn = document.querySelector<HTMLButtonElement>(".tdt-btn-ignore")!;

    syncArea.set.mockRejectedValueOnce(
      new Error('<img src=x onerror="window.__xss=1">')
    );
    ignoreBtn.click();

    await vi.waitFor(() => {
      expect(document.querySelector(".tdt-toast")).not.toBeNull();
    });

    const msgEl = document.querySelector<HTMLElement>(".tdt-toast-message")!;
    expect(msgEl.children).toHaveLength(0);
    expect(msgEl.querySelector("img")).toBeNull();
    expect(msgEl.textContent).toBe('<img src=x onerror="window.__xss=1">');

    // UI reconciles back to persisted "followed" state (not hidden/ignored)
    expect(followBtn.getAttribute("aria-pressed")).toBe("true");
    expect(ignoreBtn.getAttribute("aria-pressed")).toBe("false");
    expect(row.classList.contains("tdt-hidden-row")).toBe(false);
  });
});

describe("content script SPA route detection & MutationObserver lifecycle", () => {
  let cleanupFns: Array<() => void> = [];

  beforeEach(() => {
    vi.resetModules();
    vi.useFakeTimers();
    document.body.innerHTML = "";
    delete (window as { navigation?: unknown }).navigation;
    window.history.replaceState(null, "", "/");

    if (!HTMLElement.prototype.scrollIntoView) {
      HTMLElement.prototype.scrollIntoView = vi.fn();
    } else {
      vi.spyOn(HTMLElement.prototype, "scrollIntoView").mockImplementation(
        () => {}
      );
    }

    if (typeof globalThis.CSS === "undefined") {
      vi.stubGlobal("CSS", {
        escape: (value: string) => value.replace(/["\\]/g, "\\$&")
      });
    } else if (typeof globalThis.CSS.escape !== "function") {
      globalThis.CSS.escape = (value: string) => value.replace(/["\\]/g, "\\$&");
    }
  });

  afterEach(() => {
    for (const cleanup of cleanupFns) {
      cleanup();
    }
    cleanupFns = [];
    delete (window as { navigation?: unknown }).navigation;
    vi.restoreAllMocks();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("does not attach MutationObserver or reconcile on non-Drops pages like /directory or /somechannel", async () => {
    const observeSpy = vi.spyOn(MutationObserver.prototype, "observe");

    for (const path of ["/directory", "/somechannel"]) {
      vi.resetModules();
      window.history.replaceState(null, "", path);
      document.body.innerHTML = `<main><div id="chat">Chat message</div></main>`;

      const { chromeMock, syncArea, localArea } = createMockChrome();
      vi.stubGlobal("chrome", chromeMock);

      const content = await import("../src/content/content");
      cleanupFns.push(content.cleanupContentScript);

      await flushMicrotasks();

      expect(content.isDropsCampaignsPage()).toBe(false);
      expect(content.isObserverAttached()).toBe(false);
      expect(observeSpy).not.toHaveBeenCalled();
      expect(syncArea.get).not.toHaveBeenCalled();
      expect(localArea.get).not.toHaveBeenCalled();

      // Simulate high-volume DOM mutations (e.g. Twitch chat messages).
      const chat = document.getElementById("chat")!;
      for (let i = 0; i < 10; i += 1) {
        const msg = document.createElement("div");
        msg.textContent = `Message ${i}`;
        chat.appendChild(msg);
      }
      await vi.advanceTimersByTimeAsync(250);
      await flushMicrotasks();

      expect(content.isObserverAttached()).toBe(false);
      expect(observeSpy).not.toHaveBeenCalled();
      expect(syncArea.get).not.toHaveBeenCalled();
      expect(localArea.get).not.toHaveBeenCalled();

      content.cleanupContentScript();
    }
  });

  it("attaches observer on document.body and reconciles rows when navigating to /drops/campaigns via window.navigation navigatesuccess", async () => {
    const nav = new EventTarget();
    Object.defineProperty(window, "navigation", {
      value: nav,
      configurable: true,
      writable: true
    });
    window.history.replaceState(null, "", "/directory");
    document.body.innerHTML = `<main><div>Directory</div></main>`;

    const observeSpy = vi.spyOn(MutationObserver.prototype, "observe");
    const { chromeMock, syncArea } = createMockChrome({
      preferences: [
        {
          key: "rust",
          displayName: "Rust",
          status: "ignored",
          updatedAt: 1000
        }
      ]
    });
    vi.stubGlobal("chrome", chromeMock);

    const content = await import("../src/content/content");
    cleanupFns.push(content.cleanupContentScript);

    await flushMicrotasks();
    expect(content.isObserverAttached()).toBe(false);
    expect(observeSpy).not.toHaveBeenCalled();

    // Navigate via SPA to /drops/campaigns and fire navigatesuccess.
    window.history.pushState(null, "", "/drops/campaigns");
    document.body.innerHTML = createCampaignDom([
      {
        gameName: "Rust",
        campaignName: "Rust Event",
        dateText: "Dec 21 - Dec 28, 2026"
      },
      {
        gameName: "VALORANT",
        campaignName: "VCT Drops",
        dateText: "Dec 21 - Dec 28, 2026"
      }
    ]);
    nav.dispatchEvent(new Event("navigatesuccess"));
    await flushMicrotasks();

    expect(content.isDropsCampaignsPage()).toBe(true);
    expect(content.isObserverAttached()).toBe(true);
    expect(observeSpy).toHaveBeenCalledTimes(1);
    expect(observeSpy).toHaveBeenCalledWith(document.body, {
      childList: true,
      subtree: true
    });
    expect(syncArea.get).toHaveBeenCalled();

    const rows = document.querySelectorAll("[data-testid]");
    expect(rows[0].classList.contains("tdt-hidden-row")).toBe(true);
    expect(rows[1].querySelector(".tdt-row-controls")).not.toBeNull();
  });

  it("attaches observer and reconciles rows when navigating to /drops/campaigns via popstate", async () => {
    const nav = new EventTarget();
    Object.defineProperty(window, "navigation", {
      value: nav,
      configurable: true,
      writable: true
    });
    window.history.replaceState(null, "", "/somechannel");

    const observeSpy = vi.spyOn(MutationObserver.prototype, "observe");
    const { chromeMock } = createMockChrome();
    vi.stubGlobal("chrome", chromeMock);

    const content = await import("../src/content/content");
    cleanupFns.push(content.cleanupContentScript);

    await flushMicrotasks();
    expect(content.isObserverAttached()).toBe(false);

    window.history.pushState(null, "", "/drops/campaigns");
    document.body.innerHTML = createCampaignDom([
      {
        gameName: "VALORANT",
        campaignName: "VCT Drops",
        dateText: "Dec 21 - Dec 28, 2026"
      }
    ]);
    window.dispatchEvent(new PopStateEvent("popstate"));
    await flushMicrotasks();

    expect(content.isObserverAttached()).toBe(true);
    expect(observeSpy).toHaveBeenCalledWith(document.body, {
      childList: true,
      subtree: true
    });
    expect(document.querySelector(".tdt-row-controls")).not.toBeNull();
  });

  it("attaches observer and reconciles rows via fallback URL-check interval when window.navigation is absent", async () => {
    window.history.replaceState(null, "", "/directory");
    const observeSpy = vi.spyOn(MutationObserver.prototype, "observe");
    const { chromeMock, syncArea } = createMockChrome();
    vi.stubGlobal("chrome", chromeMock);

    const content = await import("../src/content/content");
    cleanupFns.push(content.cleanupContentScript);

    await flushMicrotasks();
    expect(content.isObserverAttached()).toBe(false);
    expect(observeSpy).not.toHaveBeenCalled();

    // Advance several fallback polling intervals while still off-route: no storage/observer work.
    await vi.advanceTimersByTimeAsync(3000);
    expect(content.isObserverAttached()).toBe(false);
    expect(syncArea.get).not.toHaveBeenCalled();

    // Simulate pushState without popstate/navigation event (Twitch SPA link click).
    window.history.pushState(null, "", "/drops/campaigns");
    document.body.innerHTML = createCampaignDom([
      {
        gameName: "Apex Legends",
        campaignName: "ALGS Drops",
        dateText: "Dec 21 - Dec 28, 2026"
      }
    ]);

    await vi.advanceTimersByTimeAsync(1000);
    await flushMicrotasks();

    expect(content.isObserverAttached()).toBe(true);
    expect(observeSpy).toHaveBeenCalledWith(document.body, {
      childList: true,
      subtree: true
    });
    expect(document.querySelector(".tdt-row-controls")).not.toBeNull();
  });

  it("disconnects observer, clears pending reconcile/pulse timers, and resets temp flags when navigating away", async () => {
    const nav = new EventTarget();
    Object.defineProperty(window, "navigation", {
      value: nav,
      configurable: true,
      writable: true
    });
    window.history.replaceState(null, "", "/drops/campaigns");
    document.body.innerHTML = createCampaignDom([
      {
        gameName: "Rust",
        campaignName: "Rust Event",
        dateText: "Dec 21 - Dec 28, 2026"
      },
      {
        gameName: "VALORANT",
        campaignName: "VCT Drops",
        dateText: "Dec 21 - Dec 28, 2026"
      }
    ]);

    const disconnectSpy = vi.spyOn(MutationObserver.prototype, "disconnect");
    const clearTimeoutSpy = vi.spyOn(window, "clearTimeout");
    const { chromeMock, syncArea, sendRuntimeMessage } = createMockChrome({
      preferences: [
        {
          key: "rust",
          displayName: "Rust",
          status: "ignored",
          updatedAt: 1000
        },
        {
          key: "valorant",
          displayName: "VALORANT",
          status: "followed",
          updatedAt: 1000
        }
      ]
    });
    vi.stubGlobal("chrome", chromeMock);

    const content = await import("../src/content/content");
    cleanupFns.push(content.cleanupContentScript);

    await flushMicrotasks();
    expect(content.isObserverAttached()).toBe(true);

    // Phase 1: enable tempShowHidden + trigger scroll focus pulse + pending reconcileTimer, then leave.
    await sendRuntimeMessage({ type: "SET_TEMP_SHOW_HIDDEN", enabled: true });
    await content.scrollToGame("rust");

    const rustRowEl = document.querySelector<HTMLElement>("[data-testid='row-0']")!;
    expect(rustRowEl.classList.contains("tdt-focus-pulse")).toBe(true);

    const statusWithShowHidden = (await sendRuntimeMessage({
      type: "GET_PAGE_STATUS"
    })) as { tempShowHidden: boolean; tempOnlyFollowed: boolean };
    expect(statusWithShowHidden.tempShowHidden).toBe(true);

    // Trigger a DOM mutation on /drops/campaigns so reconcileTimer is pending.
    const extraNode = document.createElement("div");
    extraNode.textContent = "Loading...";
    document.body.appendChild(extraNode);
    await flushMicrotasks();

    syncArea.get.mockClear();

    // Navigate away to /directory.
    window.history.pushState(null, "", "/directory");
    nav.dispatchEvent(new Event("navigatesuccess"));
    await flushMicrotasks();

    expect(content.isObserverAttached()).toBe(false);
    expect(disconnectSpy).toHaveBeenCalledTimes(1);
    expect(clearTimeoutSpy).toHaveBeenCalled();
    expect(rustRowEl.classList.contains("tdt-focus-pulse")).toBe(false);

    const afterFirstLeave = (await sendRuntimeMessage({
      type: "GET_PAGE_STATUS"
    })) as {
      isDropsCampaignsPage: boolean;
      tempShowHidden: boolean;
      tempOnlyFollowed: boolean;
    };
    expect(afterFirstLeave.isDropsCampaignsPage).toBe(false);
    expect(afterFirstLeave.tempShowHidden).toBe(false);
    expect(afterFirstLeave.tempOnlyFollowed).toBe(false);

    // Pending reconcileTimer must have been cancelled and never fire reconcilePage.
    await vi.advanceTimersByTimeAsync(500);
    await flushMicrotasks();
    expect(syncArea.get).not.toHaveBeenCalled();

    // Phase 2: return to /drops/campaigns, enable tempOnlyFollowed + activePulseTimer, then leave again.
    window.history.pushState(null, "", "/drops/campaigns");
    nav.dispatchEvent(new Event("navigatesuccess"));
    await flushMicrotasks();
    expect(content.isObserverAttached()).toBe(true);

    await sendRuntimeMessage({ type: "SET_TEMP_ONLY_FOLLOWED", enabled: true });
    await content.scrollToGame("valorant");

    const valorantRowEl = document.querySelector<HTMLElement>("[data-testid='row-1']")!;
    expect(valorantRowEl.classList.contains("tdt-focus-pulse")).toBe(true);

    const statusWithOnlyFollowed = (await sendRuntimeMessage({
      type: "GET_PAGE_STATUS"
    })) as { tempShowHidden: boolean; tempOnlyFollowed: boolean };
    expect(statusWithOnlyFollowed.tempOnlyFollowed).toBe(true);

    window.history.pushState(null, "", "/somechannel");
    nav.dispatchEvent(new Event("navigatesuccess"));
    await flushMicrotasks();

    expect(content.isObserverAttached()).toBe(false);
    expect(disconnectSpy).toHaveBeenCalledTimes(2);
    expect(valorantRowEl.classList.contains("tdt-focus-pulse")).toBe(false);

    const afterSecondLeave = (await sendRuntimeMessage({
      type: "GET_PAGE_STATUS"
    })) as {
      isDropsCampaignsPage: boolean;
      tempShowHidden: boolean;
      tempOnlyFollowed: boolean;
    };
    expect(afterSecondLeave.isDropsCampaignsPage).toBe(false);
    expect(afterSecondLeave.tempShowHidden).toBe(false);
    expect(afterSecondLeave.tempOnlyFollowed).toBe(false);
  });

  it("cleanupContentScript() and pagehide remove listeners and clear fallback interval", async () => {
    window.history.replaceState(null, "", "/directory");
    const clearIntervalSpy = vi.spyOn(window, "clearInterval");
    const addWindowListenerSpy = vi.spyOn(window, "addEventListener");
    const removeWindowListenerSpy = vi.spyOn(window, "removeEventListener");

    const { chromeMock, syncArea } = createMockChrome();
    vi.stubGlobal("chrome", chromeMock);

    const content = await import("../src/content/content");
    cleanupFns.push(content.cleanupContentScript);

    await flushMicrotasks();
    expect(chromeMock.runtime.onMessage.addListener).toHaveBeenCalledTimes(1);
    expect(chromeMock.storage.onChanged.addListener).toHaveBeenCalledTimes(1);
    expect(addWindowListenerSpy).not.toHaveBeenCalledWith(
      "unload",
      expect.anything()
    );

    // Fire pagehide, which invokes cleanupContentScript().
    window.dispatchEvent(new Event("pagehide"));

    expect(clearIntervalSpy).toHaveBeenCalledTimes(1);
    expect(chromeMock.runtime.onMessage.removeListener).toHaveBeenCalledTimes(1);
    expect(chromeMock.storage.onChanged.removeListener).toHaveBeenCalledTimes(1);
    expect(removeWindowListenerSpy).toHaveBeenCalledWith(
      "popstate",
      content.handleRouteChange
    );
    expect(removeWindowListenerSpy).toHaveBeenCalledWith(
      "pagehide",
      content.cleanupContentScript
    );
    expect(removeWindowListenerSpy).not.toHaveBeenCalledWith(
      "unload",
      expect.anything()
    );

    // Changing URL after cleanup must NOT attach observer or reconcile.
    window.history.pushState(null, "", "/drops/campaigns");
    document.body.innerHTML = createCampaignDom([
      {
        gameName: "Rust",
        campaignName: "Rust Event",
        dateText: "Dec 21 - Dec 28, 2026"
      }
    ]);
    window.dispatchEvent(new PopStateEvent("popstate"));
    await vi.advanceTimersByTimeAsync(2000);
    await flushMicrotasks();

    expect(content.isObserverAttached()).toBe(false);
    expect(syncArea.get).not.toHaveBeenCalled();

    // Calling cleanupContentScript() again is idempotent.
    content.cleanupContentScript();
    expect(clearIntervalSpy).toHaveBeenCalledTimes(1);
  });

  it("does not apply focus pulse or schedule pulse timer if navigating off /drops/campaigns mid-await during scrollToGame()", async () => {
    const nav = new EventTarget();
    Object.defineProperty(window, "navigation", {
      value: nav,
      configurable: true,
      writable: true
    });
    window.history.replaceState(null, "", "/drops/campaigns");
    document.body.innerHTML = createCampaignDom([
      {
        gameName: "Rust",
        campaignName: "Rust Event",
        dateText: "Dec 21 - Dec 28, 2026"
      }
    ]);

    const { chromeMock, syncArea } = createMockChrome({
      preferences: [
        {
          key: "rust",
          displayName: "Rust",
          status: "ignored",
          updatedAt: 1000
        }
      ]
    });
    vi.stubGlobal("chrome", chromeMock);

    const content = await import("../src/content/content");
    cleanupFns.push(content.cleanupContentScript);

    await flushMicrotasks();

    const row = document.querySelector<HTMLElement>("[data-testid='row-0']")!;
    expect(row.classList.contains("tdt-hidden-row")).toBe(true);

    // Pause reconcilePage() mid-await while scrollToGame() reveals a hidden row.
    let resolveGate!: () => void;
    const gatePromise = new Promise<void>((resolve) => {
      resolveGate = resolve;
    });
    const originalGet = syncArea.get.getMockImplementation()!;
    let gated = true;
    syncArea.get.mockImplementation(async (...args) => {
      if (gated) {
        await gatePromise;
      }
      return originalGet(...args);
    });

    const setTimeoutSpy = vi.spyOn(window, "setTimeout");
    const scrollPromise = content.scrollToGame("rust");
    await flushMicrotasks();

    // Navigate off /drops/campaigns before reconcilePage() inside scrollToGame() resolves.
    window.history.pushState(null, "", "/directory");
    nav.dispatchEvent(new Event("navigatesuccess"));
    setTimeoutSpy.mockClear();

    gated = false;
    resolveGate();
    const found = await scrollPromise;

    expect(found).toBe(false);
    expect(row.classList.contains("tdt-focus-pulse")).toBe(false);
    expect(setTimeoutSpy).not.toHaveBeenCalled();
  });
});

describe("content script visual rules & degraded-mode fallback (REQ-07/08/09)", () => {
  let cleanupFns: Array<() => void> = [];
  const fixedNowMs = Date.UTC(2026, 11, 26, 12, 0, 0); // Dec 26, 2026 12:00:00 UTC

  beforeEach(() => {
    vi.resetModules();
    vi.useFakeTimers();
    vi.setSystemTime(fixedNowMs);
    document.body.innerHTML = "";
    delete (window as { navigation?: unknown }).navigation;
    window.history.replaceState(null, "", "/drops/campaigns");

    if (!HTMLElement.prototype.scrollIntoView) {
      HTMLElement.prototype.scrollIntoView = vi.fn();
    } else {
      vi.spyOn(HTMLElement.prototype, "scrollIntoView").mockImplementation(
        () => {}
      );
    }

    if (typeof globalThis.CSS === "undefined") {
      vi.stubGlobal("CSS", {
        escape: (value: string) => value.replace(/["\\]/g, "\\$&")
      });
    } else if (typeof globalThis.CSS.escape !== "function") {
      globalThis.CSS.escape = (value: string) => value.replace(/["\\]/g, "\\$&");
    }
  });

  afterEach(() => {
    for (const cleanup of cleanupFns) {
      cleanup();
    }
    cleanupFns = [];
    delete (window as { navigation?: unknown }).navigation;
    vi.restoreAllMocks();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  function makeCampaign(
    overrides: Partial<CampaignSnapshot> & { detailsUnavailable?: boolean }
  ): CampaignSnapshot {
    return {
      id: "camp-1",
      name: "Campaign 1",
      status: "ACTIVE",
      gameId: "game-1",
      gameKey: "valorant",
      gameName: "VALORANT",
      startAt: "2026-12-20T00:00:00.000Z",
      endAt: "2026-12-30T12:00:00.000Z",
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

  it("applies REQ-07 followed glow, REQ-08 collected dim, REQ-09 expiring glow, and stacked REQ-07+REQ-09 with authenticated GQL cache", async () => {
    const preferences: GamePreference[] = [
      {
        key: "valorant",
        displayName: "VALORANT",
        status: "followed",
        twitchGameId: "g-val",
        updatedAt: 1000
      },
      {
        key: "overwatch 2",
        displayName: "Overwatch 2",
        status: "followed",
        twitchGameId: "g-ow2",
        updatedAt: 1000
      },
      {
        key: "apex legends",
        displayName: "Apex Legends",
        status: "followed",
        twitchGameId: "g-apex",
        updatedAt: 1000
      }
    ];

    const cache: CampaignCache = {
      fetchedAt: fixedNowMs,
      source: "gql",
      authState: "authenticated",
      campaigns: [
        // REQ-07 only: followed + uncollected + >48h remaining
        makeCampaign({
          id: "c-val",
          name: "VCT Drops",
          gameId: "g-val",
          gameKey: "valorant",
          gameName: "VALORANT",
          endAt: new Date(fixedNowMs + 72 * 60 * 60 * 1000).toISOString()
        }),
        // REQ-08: followed + expiring + all collected -> dim suppresses both glows
        makeCampaign({
          id: "c-ow2",
          name: "OWCS Drops",
          gameId: "g-ow2",
          gameKey: "overwatch 2",
          gameName: "Overwatch 2",
          endAt: new Date(fixedNowMs + 6 * 60 * 60 * 1000).toISOString(),
          watchDrops: [
            {
              id: "d-ow2",
              name: "Skin",
              requiredMinutesWatched: 60,
              currentMinutesWatched: 60,
              isClaimed: true,
              isCollected: true
            }
          ]
        }),
        // REQ-09 only: neutral + uncollected + <=48h remaining
        makeCampaign({
          id: "c-rust",
          name: "Rust Twitch Rivals",
          gameId: "g-rust",
          gameKey: "rust",
          gameName: "Rust",
          endAt: new Date(fixedNowMs + 10 * 60 * 60 * 1000).toISOString()
        }),
        // Stacked REQ-07 + REQ-09: followed + uncollected + <=48h remaining
        makeCampaign({
          id: "c-apex",
          name: "ALGS Drops",
          gameId: "g-apex",
          gameKey: "apex legends",
          gameName: "Apex Legends",
          endAt: new Date(fixedNowMs + 12 * 60 * 60 * 1000).toISOString()
        })
      ]
    };

    document.body.innerHTML = createCampaignDom([
      {
        gameName: "VALORANT",
        campaignName: "VCT Drops",
        dateText: "Dec 21 - Dec 29, 12:00 PM UTC"
      },
      {
        gameName: "Overwatch 2",
        campaignName: "OWCS Drops",
        dateText: "Dec 21 - Dec 26, 6:00 PM UTC"
      },
      {
        gameName: "Rust",
        campaignName: "Rust Twitch Rivals",
        dateText: "Dec 21 - Dec 26, 10:00 PM UTC"
      },
      {
        gameName: "Apex Legends",
        campaignName: "ALGS Drops",
        dateText: "Dec 21 - Dec 27, 12:00 AM UTC"
      }
    ]);

    const { chromeMock } = createMockChrome({ preferences, cache });
    vi.stubGlobal("chrome", chromeMock);

    const content = await import("../src/content/content");
    cleanupFns.push(content.cleanupContentScript);

    await flushMicrotasks();

    const rows = Array.from(document.querySelectorAll<HTMLElement>("[data-testid]"));
    const title0 = rows[0].querySelector<HTMLElement>("h3")!;
    const title1 = rows[1].querySelector<HTMLElement>("h3")!;
    const title2 = rows[2].querySelector<HTMLElement>("h3")!;
    const title3 = rows[3].querySelector<HTMLElement>("h3")!;

    // Row 0: REQ-07 only
    expect(title0.classList.contains("tdt-glow-followed")).toBe(true);
    expect(rows[0].classList.contains("tdt-glow-expiring")).toBe(false);
    expect(rows[0].classList.contains("tdt-dimmed")).toBe(false);

    // Row 1: REQ-08 collected dim suppresses glows
    expect(rows[1].classList.contains("tdt-dimmed")).toBe(true);
    expect(title1.classList.contains("tdt-glow-followed")).toBe(false);
    expect(rows[1].classList.contains("tdt-glow-expiring")).toBe(false);
    expect(rows[1].querySelector(".tdt-pill-collected")?.textContent).toBe(
      "Collected"
    );

    // Row 2: REQ-09 expiring glow + urgent pill
    expect(title2.classList.contains("tdt-glow-followed")).toBe(false);
    expect(rows[2].classList.contains("tdt-glow-expiring")).toBe(true);
    expect(rows[2].querySelector(".tdt-pill-urgent")?.textContent).toBe(
      "Ends in 10h"
    );

    // Row 3: Stacked REQ-07 + REQ-09
    expect(title3.classList.contains("tdt-glow-followed")).toBe(true);
    expect(rows[3].classList.contains("tdt-glow-expiring")).toBe(true);
    expect(rows[3].querySelector(".tdt-pill-urgent")?.textContent).toBe(
      "Ends in 12h"
    );
  });

  it("enforces degraded-mode rules for missing/logged-out cache and detailsUnavailable while preserving REQ-01/02/03", async () => {
    const preferences: GamePreference[] = [
      {
        key: "valorant",
        displayName: "VALORANT",
        status: "followed",
        updatedAt: 1000
      },
      {
        key: "rust",
        displayName: "Rust",
        status: "ignored",
        updatedAt: 1000
      }
    ];

    // Mix of:
    // - Row 0 (VALORANT): followed, no GQL match (e.g. logged out / missing), fallbackEndAt within 10h
    // - Row 1 (Apex Legends): neutral, matched snapshot with detailsUnavailable: true, endAt within 6h
    // - Row 2 (Rust): ignored, no GQL match, fallbackEndAt within 10h
    const cache: CampaignCache = {
      fetchedAt: fixedNowMs,
      source: "gql",
      authState: "authenticated",
      campaigns: [
        makeCampaign({
          id: "c-apex",
          name: "ALGS Drops",
          gameId: "g-apex",
          gameKey: "apex legends",
          gameName: "Apex Legends",
          endAt: new Date(fixedNowMs + 6 * 60 * 60 * 1000).toISOString(),
          watchDrops: [],
          detailsUnavailable: true
        })
      ]
    };

    document.body.innerHTML = createCampaignDom([
      {
        gameName: "VALORANT",
        campaignName: "VCT Drops",
        dateText: "Dec 21 - Dec 26, 10:00 PM UTC"
      },
      {
        gameName: "Apex Legends",
        campaignName: "ALGS Drops",
        dateText: "Dec 21 - Dec 26, 6:00 PM UTC"
      },
      {
        gameName: "Rust",
        campaignName: "Rust Event",
        dateText: "Dec 21 - Dec 26, 10:00 PM UTC"
      }
    ]);

    const { chromeMock, sendRuntimeMessage } = createMockChrome({
      preferences,
      cache
    });
    vi.stubGlobal("chrome", chromeMock);

    const content = await import("../src/content/content");
    cleanupFns.push(content.cleanupContentScript);

    await flushMicrotasks();

    const rows = Array.from(document.querySelectorAll<HTMLElement>("[data-testid]"));

    // Verify pure helper output in degraded mode (missing match & detailsUnavailable)
    const missingMatchState = content.evaluateRowDisplayState({
      row: {
        rowEl: rows[0],
        titleEl: rows[0].querySelector("h3")!,
        mountEl: rows[0],
        gameName: "VALORANT",
        gameKey: "valorant",
        fallbackEndAt: new Date(fixedNowMs + 10 * 60 * 60 * 1000).toISOString()
      },
      matched: undefined,
      pref: preferences[0],
      prefs: { valorant: preferences[0], rust: preferences[1] },
      nowMs: fixedNowMs
    });
    expect(missingMatchState).toMatchObject({
      preference: "followed",
      isDropStatusUnknown: true,
      shouldDim: false,
      isEndingSoon: false,
      shouldGlowFollowed: false,
      shouldGlowExpiring: false
    });

    const unavailableDetailsState = content.evaluateRowDisplayState({
      row: {
        rowEl: rows[1],
        titleEl: rows[1].querySelector("h3")!,
        mountEl: rows[1],
        gameName: "Apex Legends",
        gameKey: "apex legends"
      },
      matched: cache.campaigns[0],
      pref: undefined,
      prefs: { valorant: preferences[0], rust: preferences[1] },
      nowMs: fixedNowMs
    });
    expect(unavailableDetailsState).toMatchObject({
      preference: "neutral",
      isDropStatusUnknown: true,
      shouldDim: false,
      isEndingSoon: false,
      shouldGlowFollowed: false,
      shouldGlowExpiring: false
    });

    // DOM checks for Row 0 (followed, missing GQL match)
    const title0 = rows[0].querySelector<HTMLElement>("h3")!;
    expect(title0.classList.contains("tdt-glow-followed")).toBe(false);
    expect(rows[0].classList.contains("tdt-glow-expiring")).toBe(false);
    expect(rows[0].classList.contains("tdt-dimmed")).toBe(false);
    expect(rows[0].querySelector(".tdt-pill-urgent")).toBeNull();
    expect(
      rows[0].querySelector(".tdt-row-controls")?.classList.contains(
        "tdt-controls-followed"
      )
    ).toBe(true);
    expect(rows[0].querySelector(".tdt-btn-follow")?.textContent).toBe(
      "Following"
    );
    expect(
      Array.from(rows[0].querySelectorAll(".tdt-pill")).map((el) => el.textContent)
    ).toEqual(["Ends in 10h", "Drop status unknown"]);

    // DOM checks for Row 1 (detailsUnavailable: true)
    const title1 = rows[1].querySelector<HTMLElement>("h3")!;
    expect(title1.classList.contains("tdt-glow-followed")).toBe(false);
    expect(rows[1].classList.contains("tdt-glow-expiring")).toBe(false);
    expect(rows[1].classList.contains("tdt-dimmed")).toBe(false);
    expect(rows[1].querySelector(".tdt-pill-urgent")).toBeNull();
    expect(
      Array.from(rows[1].querySelectorAll(".tdt-pill")).map((el) => el.textContent)
    ).toEqual(["Ends in 6h", "Drop status unknown"]);

    // DOM checks for Row 2 (ignored -> hidden via REQ-01)
    expect(rows[2].classList.contains("tdt-hidden-row")).toBe(true);

    // REQ-03 Temp Show Hidden still reveals Row 2 without false expiring/followed glow
    await sendRuntimeMessage({ type: "SET_TEMP_SHOW_HIDDEN", enabled: true });
    expect(rows[2].classList.contains("tdt-hidden-row")).toBe(false);
    expect(rows[2].classList.contains("tdt-temp-revealed")).toBe(true);
    expect(rows[2].classList.contains("tdt-glow-expiring")).toBe(false);
    expect(rows[2].querySelector(".tdt-pill-urgent")).toBeNull();
    expect(
      Array.from(rows[2].querySelectorAll(".tdt-pill")).map((el) => el.textContent)
    ).toEqual(["Hidden", "Ends in 10h", "Drop status unknown"]);
  });

  it("applies degraded-mode rules when campaign cache is null or logged_out", async () => {
    const preferences: GamePreference[] = [
      {
        key: "valorant",
        displayName: "VALORANT",
        status: "followed",
        updatedAt: 1000
      }
    ];

    for (const cache of [
      null,
      {
        fetchedAt: fixedNowMs,
        source: "gql",
        authState: "logged_out",
        campaigns: []
      } satisfies CampaignCache
    ]) {
      vi.resetModules();
      window.history.replaceState(null, "", "/drops/campaigns");
      document.body.innerHTML = createCampaignDom([
        {
          gameName: "VALORANT",
          campaignName: "VCT Drops",
          dateText: "Dec 21 - Dec 26, 10:00 PM UTC"
        }
      ]);

      const { chromeMock } = createMockChrome({ preferences, cache });
      vi.stubGlobal("chrome", chromeMock);

      const content = await import("../src/content/content");
      cleanupFns.push(content.cleanupContentScript);

      await flushMicrotasks();

      const row = document.querySelector<HTMLElement>("[data-testid='row-0']")!;
      const title = row.querySelector<HTMLElement>("h3")!;
      expect(row.classList.contains("tdt-glow-expiring")).toBe(false);
      expect(title.classList.contains("tdt-glow-followed")).toBe(false);
      expect(row.classList.contains("tdt-dimmed")).toBe(false);
      expect(row.querySelector(".tdt-pill-urgent")).toBeNull();
      expect(
        Array.from(row.querySelectorAll(".tdt-pill")).map((el) => el.textContent)
      ).toEqual(["Ends in 10h", "Drop status unknown"]);

      content.cleanupContentScript();
    }
  });
});

type DeepLinkMessageListener = (
  message: RuntimeRequest,
  sender: chrome.runtime.MessageSender,
  sendResponse: (response?: unknown) => void
) => boolean | void;

interface MockContentChrome {
  syncStore: Map<string, unknown>;
  localStore: Map<string, unknown>;
  invokeMessage: (message: RuntimeRequest) => Promise<unknown>;
}

const deepLinkActiveObservers: MutationObserver[] = [];
const DeepLinkOriginalMutationObserver = globalThis.MutationObserver;

function installDeepLinkMutationObserverTracker(): void {
  class TrackedMutationObserver extends DeepLinkOriginalMutationObserver {
    constructor(callback: MutationCallback) {
      super(callback);
      deepLinkActiveObservers.push(this);
    }
  }
  vi.stubGlobal("MutationObserver", TrackedMutationObserver);
}

function installDeepLinkChromeMock(seed?: {
  prefs?: GamePreference[];
  cache?: CampaignCache;
}): MockContentChrome {
  const syncStore = new Map<string, unknown>();
  const localStore = new Map<string, unknown>();
  const messageListeners: DeepLinkMessageListener[] = [];

  syncStore.set(SETTINGS_KEY, {
    enableFiltering: true,
    enableNotifications: false,
    scanIntervalMinutes: 30
  });

  if (seed?.prefs && seed.prefs.length > 0) {
    syncStore.set(GAMES_META_KEY, { shardCount: 1, version: 1 });
    syncStore.set(`${GAMES_SHARD_PREFIX}0`, seed.prefs);
  } else {
    syncStore.set(GAMES_META_KEY, { shardCount: 0, version: 1 });
  }

  if (seed?.cache) {
    localStore.set(CAMPAIGN_CACHE_KEY, seed.cache);
  }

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
      onMessage: {
        addListener: vi.fn((cb: DeepLinkMessageListener) => {
          messageListeners.push(cb);
        }),
        removeListener: vi.fn((cb: DeepLinkMessageListener) => {
          const idx = messageListeners.indexOf(cb);
          if (idx !== -1) messageListeners.splice(idx, 1);
        })
      },
      sendMessage: vi.fn(async () => ({ ok: true }))
    },
    storage: {
      sync: makeArea(syncStore),
      local: makeArea(localStore),
      onChanged: {
        addListener: vi.fn(),
        removeListener: vi.fn()
      }
    }
  });

  const invokeMessage = (message: RuntimeRequest): Promise<unknown> =>
    new Promise((resolve) => {
      const listener = messageListeners[messageListeners.length - 1];
      listener(message, {} as chrome.runtime.MessageSender, (response) => {
        resolve(response);
      });
    });

  return { syncStore, localStore, invokeMessage };
}

function renderDeepLinkCampaignRows(
  rows: Array<{
    testId: string;
    gameName: string;
    campaignName?: string;
    dateText: string;
  }>
): void {
  document.body.innerHTML = `
    <main>
      <section>
        <h2>All Campaigns</h2>
        ${rows
          .map(
            (row) => `
          <div class="accordion-item" data-testid="${row.testId}">
            <button aria-expanded="false">
              <img src="box.jpg" alt="${row.gameName}" />
              <div>
                <h3>${row.gameName}</h3>
                ${row.campaignName ? `<p>${row.campaignName}</p>` : ""}
                <span>${row.dateText}</span>
              </div>
            </button>
          </div>
        `
          )
          .join("")}
      </section>
    </main>
  `;
}

async function flushDeepLinkAsync(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
}

function makeDeepLinkSnapshot(
  overrides: Partial<CampaignSnapshot> & { id: string; gameName: string }
): CampaignSnapshot {
  const { id, gameName, ...rest } = overrides;
  return {
    id,
    name: "Drops Event",
    gameId: "game-1",
    gameName,
    gameKey: gameName.toLowerCase(),
    status: "ACTIVE",
    startAt: "2026-12-20T00:00:00.000Z",
    endAt: "2026-12-28T23:59:00.000Z",
    watchDrops: [],
    ignoredSubDropCount: 0,
    ...rest
  };
}

describe("content deep-link lifecycle and multi-campaign disambiguation", () => {
  let loadedDeepLinkModule: typeof import("../src/content/content") | null = null;

  beforeEach(() => {
    vi.resetModules();
    document.body.innerHTML = "";
    window.history.replaceState(null, "", "/drops/campaigns");
    installDeepLinkMutationObserverTracker();
  });

  afterEach(() => {
    loadedDeepLinkModule?.cleanupContentScript();
    loadedDeepLinkModule = null;
    for (const observer of deepLinkActiveObservers.splice(0, deepLinkActiveObservers.length)) {
      observer.disconnect();
    }
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("extractDeepLinkTarget parses tdt-game and optional tdt-campaign", async () => {
    installDeepLinkChromeMock();
    loadedDeepLinkModule = await import("../src/content/content");
    const { extractDeepLinkTarget } = loadedDeepLinkModule;

    expect(
      extractDeepLinkTarget("#tdt-game=valorant&tdt-campaign=camp-42")
    ).toEqual({
      gameKey: "valorant",
      campaignId: "camp-42"
    });

    expect(extractDeepLinkTarget("#tdt-game=League%20of%20Legends")).toEqual({
      gameKey: "league of legends"
    });

    expect(extractDeepLinkTarget("#tdt-campaign=camp-only")).toBeNull();
    expect(extractDeepLinkTarget("")).toBeNull();
  });

  it("clearDeepLinkHash removes #tdt- hash via history.replaceState after deep-link scroll", async () => {
    const cache: CampaignCache = {
      fetchedAt: Date.now(),
      source: "gql",
      authState: "authenticated",
      campaigns: [
        makeDeepLinkSnapshot({
          id: "camp-42",
          gameName: "VALORANT",
          gameKey: "valorant"
        })
      ]
    };
    installDeepLinkChromeMock({ cache });
    window.history.replaceState(
      null,
      "",
      "/drops/campaigns#tdt-game=valorant&tdt-campaign=camp-42"
    );
    renderDeepLinkCampaignRows([
      {
        testId: "row-val",
        gameName: "VALORANT",
        campaignName: "Drops Event",
        dateText: "Dec 21 - Dec 28, 2026"
      }
    ]);

    const rowEl = document.querySelector<HTMLElement>('[data-testid="row-val"]')!;
    const scrollIntoView = vi.fn();
    rowEl.scrollIntoView = scrollIntoView;

    const replaceStateSpy = vi.spyOn(window.history, "replaceState");
    loadedDeepLinkModule = await import("../src/content/content");
    const { reconcilePage, clearDeepLinkHash } = loadedDeepLinkModule;
    await flushDeepLinkAsync();
    await reconcilePage();

    expect(scrollIntoView).toHaveBeenCalledTimes(1);
    expect(rowEl.classList.contains("tdt-focus-pulse")).toBe(true);
    expect(replaceStateSpy).toHaveBeenCalledWith(null, "", "/drops/campaigns");
    expect(window.location.hash).toBe("");

    // Unrelated hashes must be preserved.
    window.history.replaceState(null, "", "/drops/campaigns#other-section");
    clearDeepLinkHash();
    expect(window.location.hash).toBe("#other-section");
  });

  it("queues SCROLL_TO_GAME into pendingDeepLink when rows are not rendered yet and scrolls after rows mount", async () => {
    const cache: CampaignCache = {
      fetchedAt: Date.now(),
      source: "gql",
      authState: "authenticated",
      campaigns: [
        makeDeepLinkSnapshot({
          id: "camp-99",
          gameName: "Rust",
          gameKey: "rust"
        })
      ]
    };
    const chromeMock = installDeepLinkChromeMock({ cache });
    loadedDeepLinkModule = await import("../src/content/content");
    const { reconcilePage } = loadedDeepLinkModule;
    await flushDeepLinkAsync();
    await reconcilePage();

    const response = await chromeMock.invokeMessage({
      type: "SCROLL_TO_GAME",
      gameKey: "rust",
      campaignId: "camp-99"
    });
    expect(response).toEqual({ ok: true, found: false, queued: true });

    // Now simulate Twitch rendering the campaign row asynchronously.
    renderDeepLinkCampaignRows([
      {
        testId: "row-rust",
        gameName: "Rust",
        campaignName: "Drops Event",
        dateText: "Dec 21 - Dec 28, 2026"
      }
    ]);
    const rowEl = document.querySelector<HTMLElement>('[data-testid="row-rust"]')!;
    const scrollIntoView = vi.fn();
    rowEl.scrollIntoView = scrollIntoView;

    await reconcilePage();

    expect(scrollIntoView).toHaveBeenCalledTimes(1);
    expect(rowEl.getAttribute("data-tdt-campaign-id")).toBe("camp-99");
    expect(rowEl.classList.contains("tdt-focus-pulse")).toBe(true);
  });

  it("matchSnapshotForRow disambiguates multiple active campaigns without campaignName using fallbackEndAt proximity", async () => {
    installDeepLinkChromeMock();
    loadedDeepLinkModule = await import("../src/content/content");
    const { matchSnapshotForRow } = loadedDeepLinkModule;

    const rowEl = document.createElement("div");
    const titleEl = document.createElement("h3");
    const earlierEnd = makeDeepLinkSnapshot({
      id: "camp-early",
      name: "Weekend Drops",
      gameName: "VALORANT",
      gameKey: "valorant",
      endAt: "2026-12-22T23:59:00.000Z"
    });
    const laterEnd = makeDeepLinkSnapshot({
      id: "camp-late",
      name: "Finals Drops",
      gameName: "VALORANT",
      gameKey: "valorant",
      endAt: "2026-12-28T23:59:00.000Z"
    });

    const usedIds = new Set<string>();
    const selectedLate = matchSnapshotForRow(
      {
        rowEl,
        titleEl,
        mountEl: rowEl,
        gameName: "VALORANT",
        gameKey: "valorant",
        fallbackEndAt: "2026-12-28T23:59:59.000Z"
      },
      undefined,
      [earlierEnd, laterEnd],
      usedIds
    );
    expect(selectedLate?.id).toBe("camp-late");
    expect(usedIds.has("camp-late")).toBe(true);

    const selectedEarly = matchSnapshotForRow(
      {
        rowEl,
        titleEl,
        mountEl: rowEl,
        gameName: "VALORANT",
        gameKey: "valorant",
        fallbackEndAt: "2026-12-22T23:59:59.000Z"
      },
      undefined,
      [earlierEnd, laterEnd],
      usedIds
    );
    expect(selectedEarly?.id).toBe("camp-early");
  });

  it("scrollToGame clears tempOnlyFollowed and reveals hidden ignored rows before scrolling", async () => {
    const ignoredPref: GamePreference = {
      key: "rust",
      displayName: "Rust",
      status: "ignored",
      updatedAt: 1000
    };
    const chromeMock = installDeepLinkChromeMock({ prefs: [ignoredPref] });

    renderDeepLinkCampaignRows([
      {
        testId: "row-rust",
        gameName: "Rust",
        campaignName: "Round 10",
        dateText: "Dec 21 - Dec 28, 2026"
      }
    ]);
    const rowEl = document.querySelector<HTMLElement>('[data-testid="row-rust"]')!;
    const scrollIntoView = vi.fn();
    rowEl.scrollIntoView = scrollIntoView;

    loadedDeepLinkModule = await import("../src/content/content");
    const { reconcilePage, scrollToGame } = loadedDeepLinkModule;
    await flushDeepLinkAsync();
    await reconcilePage();

    expect(rowEl.classList.contains("tdt-hidden-row")).toBe(true);

    // Enable tempOnlyFollowed too to verify scrollToGame clears it alongside tempShowHidden.
    await chromeMock.invokeMessage({
      type: "SET_TEMP_ONLY_FOLLOWED",
      enabled: true
    });

    const found = await scrollToGame("rust");
    expect(found).toBe(true);
    expect(rowEl.classList.contains("tdt-hidden-row")).toBe(false);
    expect(rowEl.classList.contains("tdt-temp-revealed")).toBe(true);
    expect(scrollIntoView).toHaveBeenCalledTimes(1);

    const status = (await chromeMock.invokeMessage({
      type: "GET_PAGE_STATUS"
    })) as { tempShowHidden: boolean; tempOnlyFollowed: boolean };
    expect(status.tempShowHidden).toBe(true);
    expect(status.tempOnlyFollowed).toBe(false);
  });

  it("SCROLL_TO_GAME awaits in-flight reconcilePage so a neutral row hidden by tempOnlyFollowed is unhidden before scrollIntoView without flipping tempShowHidden", async () => {
    const followedPref: GamePreference = {
      key: "rust",
      displayName: "Rust",
      status: "followed",
      updatedAt: 1000
    };
    const chromeMock = installDeepLinkChromeMock({ prefs: [followedPref] });

    renderDeepLinkCampaignRows([
      {
        testId: "row-rust",
        gameName: "Rust",
        campaignName: "Round 10",
        dateText: "Dec 21 - Dec 28, 2026"
      },
      {
        testId: "row-valorant",
        gameName: "VALORANT",
        campaignName: "Masters",
        dateText: "Dec 21 - Dec 28, 2026"
      }
    ]);

    const valRow = document.querySelector<HTMLElement>(
      '[data-testid="row-valorant"]'
    )!;
    let hiddenWhenScrolled: boolean | undefined;
    valRow.scrollIntoView = vi.fn(() => {
      hiddenWhenScrolled = valRow.classList.contains("tdt-hidden-row");
    });

    loadedDeepLinkModule = await import("../src/content/content");
    const { reconcilePage } = loadedDeepLinkModule;
    await flushDeepLinkAsync();
    await reconcilePage();

    await chromeMock.invokeMessage({
      type: "SET_TEMP_ONLY_FOLLOWED",
      enabled: true
    });
    expect(valRow.classList.contains("tdt-hidden-row")).toBe(true);

    // Simulate an async storage read delay during an in-flight reconcilePage()
    // (e.g., from CAMPAIGN_DATA_UPDATED or MutationObserver).
    let releaseStorage!: () => void;
    const syncGetMock = chrome.storage.sync.get as unknown as ReturnType<
      typeof vi.fn<(keys?: string | string[] | null) => Promise<Record<string, unknown>>>
    >;
    const origGet = syncGetMock.getMockImplementation()!;
    syncGetMock.mockImplementationOnce(
      async (keys?: string | string[] | null) => {
        await new Promise<void>((resolve) => {
          releaseStorage = resolve;
        });
        return origGet(keys);
      }
    );

    const inFlight = reconcilePage();
    const scrollPromise = chromeMock.invokeMessage({
      type: "SCROLL_TO_GAME",
      gameKey: "valorant"
    });
    releaseStorage();
    await inFlight;
    const response = await scrollPromise;

    expect(response).toEqual({ ok: true, found: true, queued: false });
    expect(hiddenWhenScrolled).toBe(false);
    expect(valRow.classList.contains("tdt-hidden-row")).toBe(false);

    const status = (await chromeMock.invokeMessage({
      type: "GET_PAGE_STATUS"
    })) as { tempShowHidden: boolean; tempOnlyFollowed: boolean };
    expect(status.tempOnlyFollowed).toBe(false);
    expect(status.tempShowHidden).toBe(false);
  });
});

type SiblingChangeListener = (
  changes: Record<string, chrome.storage.StorageChange>,
  areaName: string
) => void;

type SiblingRuntimeMessageListener = (
  message: unknown,
  sender: chrome.runtime.MessageSender,
  sendResponse: (response?: unknown) => void
) => boolean | void;

function cloneSiblingValue<T>(value: T): T {
  return value === undefined ? value : (JSON.parse(JSON.stringify(value)) as T);
}

function createSiblingChromeMock(options?: {
  settings?: ExtensionSettings;
  prefs?: GamePreference[];
  cache?: CampaignCache | null;
}) {
  const storageListeners = new Set<SiblingChangeListener>();
  const messageListeners = new Set<SiblingRuntimeMessageListener>();
  const syncStore = new Map<string, unknown>();
  const localStore = new Map<string, unknown>();

  if (options?.settings) {
    syncStore.set(SETTINGS_KEY, cloneSiblingValue(options.settings));
  }
  if (options?.prefs && options.prefs.length > 0) {
    const shards = packShards(options.prefs);
    syncStore.set(GAMES_META_KEY, {
      version: 2,
      shardCount: shards.length,
      updatedAt: Date.now()
    });
    shards.forEach((shard, idx) => {
      syncStore.set(`${GAMES_SHARD_PREFIX}${idx}`, cloneSiblingValue(shard));
    });
  }
  if (options?.cache) {
    localStore.set(CAMPAIGN_CACHE_KEY, cloneSiblingValue(options.cache));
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
              result[k] = cloneSiblingValue(v);
            }
            return result;
          }
          if (typeof keys === "string") {
            if (store.has(keys)) {
              result[keys] = cloneSiblingValue(store.get(keys));
            }
            return result;
          }
          if (Array.isArray(keys)) {
            for (const k of keys) {
              if (store.has(k)) {
                result[k] = cloneSiblingValue(store.get(k));
              }
            }
            return result;
          }
          for (const [k, fallback] of Object.entries(keys)) {
            result[k] = store.has(k) ? cloneSiblingValue(store.get(k)) : fallback;
          }
          return result;
        }
      ),
      set: vi.fn(async (items: Record<string, unknown>): Promise<void> => {
        const changes: Record<string, chrome.storage.StorageChange> = {};
        for (const [k, v] of Object.entries(items)) {
          const oldValue = store.has(k) ? cloneSiblingValue(store.get(k)) : undefined;
          store.set(k, cloneSiblingValue(v));
          changes[k] = { oldValue, newValue: cloneSiblingValue(v) };
        }
        for (const listener of storageListeners) {
          listener(changes, areaName);
        }
      }),
      remove: vi.fn(async (keys: string | string[]): Promise<void> => {
        const keyList = Array.isArray(keys) ? keys : [keys];
        const changes: Record<string, chrome.storage.StorageChange> = {};
        for (const k of keyList) {
          if (store.has(k)) {
            const oldValue = cloneSiblingValue(store.get(k));
            store.delete(k);
            changes[k] = { oldValue };
          }
        }
        if (Object.keys(changes).length > 0) {
          for (const listener of storageListeners) {
            listener(changes, areaName);
          }
        }
      })
    };
  }

  const chromeMock = {
    storage: {
      sync: makeArea(syncStore, "sync"),
      local: makeArea(localStore, "local"),
      onChanged: {
        addListener: vi.fn((fn: SiblingChangeListener) => {
          storageListeners.add(fn);
        }),
        removeListener: vi.fn((fn: SiblingChangeListener) => {
          storageListeners.delete(fn);
        })
      }
    },
    runtime: {
      sendMessage: vi.fn(async () => ({ ok: true })),
      onMessage: {
        addListener: vi.fn((fn: RuntimeMessageListener) => {
          messageListeners.add(fn);
        }),
        removeListener: vi.fn((fn: RuntimeMessageListener) => {
          messageListeners.delete(fn);
        })
      }
    }
  };

  async function dispatchRuntimeMessage(message: unknown): Promise<unknown> {
    return new Promise((resolve) => {
      for (const listener of messageListeners) {
        let responded = false;
        const sendResponse = (resp?: unknown) => {
          responded = true;
          resolve(resp);
        };
        const isAsync = listener(
          message,
          {} as chrome.runtime.MessageSender,
          sendResponse
        );
        if (!isAsync && !responded) {
          resolve(undefined);
        }
      }
    });
  }

  return { chromeMock, dispatchRuntimeMessage };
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
    startAt: overrides.startAt ?? new Date(now - 3600_000).toISOString(),
    endAt: overrides.endAt ?? new Date(now + 96 * 3600_000).toISOString(),
    watchDrops: overrides.watchDrops ?? [],
    ignoredSubDropCount: overrides.ignoredSubDropCount ?? 0
  };
}

describe("content script sibling controls & orphan pruning", () => {
  let loadedSiblingContent: typeof import("../src/content/content") | null = null;
  beforeEach(() => {
    vi.resetModules();
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-25T12:00:00.000Z"));
    window.history.replaceState(null, "", "/drops/campaigns");
    document.body.innerHTML = `
      <main>
        <div class="tw-list">
          <button aria-expanded="false" id="btn-rust">
            <img src="rust.jpg" alt="Rust" />
            <h3>Rust</h3>
            <span>Dec 21 - Dec 28, 2026</span>
          </button>
          <button aria-expanded="false" id="btn-valorant">
            <img src="val.jpg" alt="VALORANT" />
            <h3>VALORANT</h3>
            <span>Dec 21 - Dec 28, 2026</span>
          </button>
        </div>
      </main>
    `;
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    document.body.innerHTML = "";
    window.history.replaceState(null, "", "/");
  });

  it("mirrors .tdt-temp-revealed and .tdt-dimmed onto sibling .tdt-row-controls outside <button> rows", async () => {
    const now = Date.now();
    const { chromeMock, dispatchRuntimeMessage } = createSiblingChromeMock({
      settings: {
        enableFiltering: true,
        enableNotifications: false,
        scanIntervalMinutes: 30
      },
      prefs: [
        {
          key: "rust",
          displayName: "Rust",
          status: "ignored",
          twitchGameId: "g-rust",
          updatedAt: now
        },
        {
          key: "valorant",
          displayName: "VALORANT",
          status: "followed",
          twitchGameId: "g-val",
          updatedAt: now
        }
      ],
      cache: {
        fetchedAt: now,
        source: "gql",
        authState: "authenticated",
        campaigns: [
          makeCampaign({
            id: "camp-val",
            gameId: "g-val",
            gameKey: "valorant",
            gameName: "VALORANT",
            watchDrops: [
              {
                id: "drop-1",
                name: "Gun Buddy",
                requiredMinutesWatched: 60,
                currentMinutesWatched: 60,
                isClaimed: true,
                isCollected: true
              }
            ]
          })
        ]
      }
    });
    vi.stubGlobal("chrome", chromeMock);

    loadedSiblingContent = await import("../src/content/content");
    const { reconcilePage } = loadedSiblingContent;
    await reconcilePage();

    const btnRust = document.getElementById("btn-rust")!;
    const btnValorant = document.getElementById("btn-valorant")!;
    const rustControls = document.querySelector<HTMLElement>(
      '.tdt-row-controls[data-tdt-controls-for="rust"]'
    )!;
    const valControls = document.querySelector<HTMLElement>(
      '.tdt-row-controls[data-tdt-controls-for="valorant"]'
    )!;

    expect(rustControls).not.toBeNull();
    expect(valControls).not.toBeNull();
    expect(btnRust.contains(rustControls)).toBe(false);
    expect(btnValorant.contains(valControls)).toBe(false);

    // Ignored row & its sibling controls are hidden; collected row & its sibling controls are dimmed.
    expect(btnRust.classList.contains("tdt-hidden-row")).toBe(true);
    expect(rustControls.classList.contains("tdt-hidden-row")).toBe(true);
    expect(rustControls.classList.contains("tdt-temp-revealed")).toBe(false);

    expect(btnValorant.classList.contains("tdt-dimmed")).toBe(true);
    expect(valControls.classList.contains("tdt-dimmed")).toBe(true);

    // Toggle temporary show hidden -> sibling controls mirror .tdt-temp-revealed
    const responsePromise = dispatchRuntimeMessage({
      type: "SET_TEMP_SHOW_HIDDEN",
      enabled: true
    });
    await vi.advanceTimersByTimeAsync(0);
    await responsePromise;

    expect(btnRust.classList.contains("tdt-hidden-row")).toBe(false);
    expect(btnRust.classList.contains("tdt-temp-revealed")).toBe(true);
    expect(rustControls.classList.contains("tdt-hidden-row")).toBe(false);
    expect(rustControls.classList.contains("tdt-temp-revealed")).toBe(true);

    // Dimmed state remains mirrored on collected sibling controls
    expect(valControls.classList.contains("tdt-dimmed")).toBe(true);
  });

  it("prunes orphaned sibling .tdt-row-controls when Twitch unmounts rows on reconcile", async () => {
    const now = Date.now();
    const { chromeMock } = createSiblingChromeMock({
      settings: {
        enableFiltering: false,
        enableNotifications: false,
        scanIntervalMinutes: 30
      },
      prefs: [],
      cache: {
        fetchedAt: now,
        source: "gql",
        authState: "authenticated",
        campaigns: []
      }
    });
    vi.stubGlobal("chrome", chromeMock);

    loadedSiblingContent = await import("../src/content/content");
    const { reconcilePage } = loadedSiblingContent;
    await reconcilePage();

    expect(document.querySelectorAll(".tdt-row-controls")).toHaveLength(2);

    // Simulate Twitch unmounting the Rust <button> row while its sibling controls stay in .tw-list
    document.getElementById("btn-rust")!.remove();

    await reconcilePage();

    expect(document.querySelectorAll(".tdt-row-controls")).toHaveLength(1);
    expect(
      document.querySelector('.tdt-row-controls[data-tdt-controls-for="rust"]')
    ).toBeNull();
    expect(
      document.querySelector(
        '.tdt-row-controls[data-tdt-controls-for="valorant"]'
      )
    ).not.toBeNull();
  });

  it("prefers genuinely active campaign over expired stale-ACTIVE campaign in matchSnapshotForRow", async () => {
    const now = Date.now();
    const { chromeMock } = createSiblingChromeMock({
      settings: {
        enableFiltering: false,
        enableNotifications: false,
        scanIntervalMinutes: 30
      },
      prefs: [],
      cache: {
        fetchedAt: now,
        source: "gql",
        authState: "authenticated",
        campaigns: []
      }
    });
    vi.stubGlobal("chrome", chromeMock);

    loadedSiblingContent = await import("../src/content/content");
    const { matchSnapshotForRow } = loadedSiblingContent;

    const fakeRow = {
      rowEl: document.createElement("div"),
      titleEl: document.createElement("h3"),
      mountEl: document.createElement("div"),
      gameName: "VALORANT",
      gameKey: "valorant"
    };

    const expiredStaleActive: CampaignSnapshot = {
      id: "stale-expired",
      name: "Old Drops",
      status: "ACTIVE",
      gameId: "g-1",
      gameKey: "valorant",
      gameName: "VALORANT",
      startAt: new Date(now - 10 * 3600_000).toISOString(),
      endAt: new Date(now - 1000).toISOString(),
      watchDrops: [],
      ignoredSubDropCount: 0
    };
    const genuinelyActive: CampaignSnapshot = {
      id: "live-active",
      name: "Current Drops",
      status: "ACTIVE",
      gameId: "g-1",
      gameKey: "valorant",
      gameName: "VALORANT",
      startAt: new Date(now - 3600_000).toISOString(),
      endAt: new Date(now + 24 * 3600_000).toISOString(),
      watchDrops: [],
      ignoredSubDropCount: 0
    };

    const matched = matchSnapshotForRow(
      fakeRow,
      undefined,
      [expiredStaleActive, genuinelyActive],
      new Set(),
      now
    );
    expect(matched?.id).toBe("live-active");
  });

  it("renders Ready to claim without dimming on /drops/campaigns when all drops are earned but unclaimed", async () => {
    const now = Date.now();
    const { chromeMock } = createSiblingChromeMock({
      settings: {
        enableFiltering: false,
        enableNotifications: false,
        scanIntervalMinutes: 30
      },
      prefs: [
        {
          key: "valorant",
          displayName: "VALORANT",
          status: "followed",
          twitchGameId: "g-val",
          updatedAt: now
        }
      ],
      cache: {
        fetchedAt: now,
        source: "gql",
        authState: "authenticated",
        campaigns: [
          {
            id: "camp-ready",
            name: "Ready Campaign",
            status: "ACTIVE",
            gameId: "g-val",
            gameKey: "valorant",
            gameName: "VALORANT",
            startAt: new Date(now - 3600_000).toISOString(),
            endAt: new Date(now + 24 * 3600_000).toISOString(),
            watchDrops: [
              {
                id: "d1",
                name: "Reward",
                requiredMinutesWatched: 60,
                currentMinutesWatched: 60,
                isClaimed: false,
                isCollected: true
              }
            ],
            ignoredSubDropCount: 0
          }
        ]
      }
    });
    vi.stubGlobal("chrome", chromeMock);

    loadedSiblingContent = await import("../src/content/content");
    await loadedSiblingContent.reconcilePage();

    const btnVal = document.getElementById("btn-valorant")!;
    const valControls = document.querySelector<HTMLElement>(
      '.tdt-row-controls[data-tdt-controls-for="valorant"]'
    )!;
    expect(btnVal.classList.contains("tdt-dimmed")).toBe(false);
    expect(valControls.classList.contains("tdt-dimmed")).toBe(false);
    expect(valControls.querySelector(".tdt-pill-claim")?.textContent).toBe(
      "Ready to claim"
    );
  });
});
