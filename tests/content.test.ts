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

function renderDropsPageDom(): void {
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

describe("content script storage rejection toast and reconciliation", () => {
  let listeners: Set<ChangeListener>;
  let syncArea: ReturnType<typeof createMockStorageArea>;
  let localArea: ReturnType<typeof createMockStorageArea>;

  beforeEach(() => {
    vi.resetModules();
    window.history.replaceState(null, "", "/drops/campaigns");
    renderDropsPageDom();

    listeners = new Set<ChangeListener>();
    syncArea = createMockStorageArea("sync", listeners);
    localArea = createMockStorageArea("local", listeners);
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
          addListener: vi.fn((cb: ChangeListener) => listeners.add(cb)),
          removeListener: vi.fn((cb: ChangeListener) => listeners.delete(cb))
        }
      },
      runtime: {
        onMessage: {
          addListener: vi.fn()
        },
        sendMessage: vi.fn(async () => ({ ok: true }))
      }
    });
  });

  afterEach(() => {
    document.querySelector(".tdt-toast")?.remove();
    vi.unstubAllGlobals();
  });

  it("displays .tdt-toast via textContent and reconciles back to neutral when Follow write fails", async () => {
    await import("../src/content/content");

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
    seedGamesInSync(syncArea, [
      {
        key: "valorant",
        displayName: "VALORANT",
        status: "followed",
        updatedAt: 100
      }
    ]);

    await import("../src/content/content");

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
