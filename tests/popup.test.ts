// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CAMPAIGN_CACHE_KEY } from "../src/shared/storage";
import type { CampaignCache } from "../src/shared/types";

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
