// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  CAMPAIGN_CACHE_KEY,
  GAMES_META_KEY,
  GAMES_SHARD_PREFIX,
  SETTINGS_KEY,
  packShards
} from "../src/shared/storage";
import type { CampaignCache, GamePreference } from "../src/shared/types";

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
    vi.useRealTimers();
    vi.restoreAllMocks();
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
    const removeWindowListenerSpy = vi.spyOn(window, "removeEventListener");

    const { chromeMock, syncArea } = createMockChrome();
    vi.stubGlobal("chrome", chromeMock);

    const content = await import("../src/content/content");
    cleanupFns.push(content.cleanupContentScript);

    await flushMicrotasks();
    expect(chromeMock.runtime.onMessage.addListener).toHaveBeenCalledTimes(1);
    expect(chromeMock.storage.onChanged.addListener).toHaveBeenCalledTimes(1);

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
});
