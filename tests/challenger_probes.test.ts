// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { evaluateAllCampaigns } from "../src/shared/campaignEvaluator";
import {
  buildPreferenceIndex,
  matchGamePreference,
  matchGamePreferenceFromIndex,
  normalizeGameKey
} from "../src/shared/normalize";
import {
  CAMPAIGN_CACHE_KEY,
  GAMES_META_KEY,
  GAMES_SHARD_PREFIX,
  MAX_SHARD_BYTES,
  MAX_SYNC_ITEM_BYTES,
  MAX_SYNC_TOTAL_BYTES,
  SETTINGS_KEY,
  SyncQuotaError,
  getCampaignCache,
  getGamePreferences,
  mergeGamePreferences,
  packShards,
  patchExistingGamePreferences,
  removeGamePreference,
  replaceAllGamePreferences,
  setGamePreference,
  unpackShards
} from "../src/shared/storage";
import type {
  CampaignCache,
  CampaignSnapshot,
  GamePreference
} from "../src/shared/types";
import {
  findCampaignRowElements,
  mountRowControls,
  parseFallbackEndDate
} from "../src/content/domParser";

type StorageChangeListener = (
  changes: Record<string, chrome.storage.StorageChange>,
  areaName: string
) => void;
type CookieChangeListener = (changeInfo: chrome.cookies.CookieChangeInfo) => void;
type RuntimeMessageListener = (
  message: unknown,
  sender: chrome.runtime.MessageSender,
  sendResponse: (response?: unknown) => void
) => boolean | void;

const encoder = new TextEncoder();

function utf8Bytes(str: string): number {
  return encoder.encode(str).byteLength;
}

function cloneJson<T>(val: T): T {
  return val === undefined ? val : (JSON.parse(JSON.stringify(val)) as T);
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
            result[k] = cloneJson(v);
          }
          return result;
        }
        if (typeof keys === "string") {
          if (store.has(keys)) {
            result[keys] = cloneJson(store.get(keys));
          }
          return result;
        }
        if (Array.isArray(keys)) {
          for (const k of keys) {
            if (store.has(k)) {
              result[k] = cloneJson(store.get(k));
            }
          }
          return result;
        }
        for (const [k, fallback] of Object.entries(keys)) {
          result[k] = store.has(k) ? cloneJson(store.get(k)) : fallback;
        }
        return result;
      }
    ),
    set: vi.fn(async (items: Record<string, unknown>): Promise<void> => {
      const changes: Record<string, chrome.storage.StorageChange> = {};
      for (const [k, v] of Object.entries(items)) {
        const oldValue = store.has(k) ? cloneJson(store.get(k)) : undefined;
        store.set(k, cloneJson(v));
        changes[k] = { oldValue, newValue: cloneJson(v) };
      }
      for (const listener of listeners) {
        listener(changes, areaName);
      }
    }),
    remove: vi.fn(async (keys: string | string[]): Promise<void> => {
      const arr = Array.isArray(keys) ? keys : [keys];
      const changes: Record<string, chrome.storage.StorageChange> = {};
      for (const k of arr) {
        if (store.has(k)) {
          const oldValue = cloneJson(store.get(k));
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

/** Deterministic PRNG (Mulberry32) for reproducible boundary probes. */
function makeRng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Reference linear-scan matcher matching twitchGameId first, then key/normalized displayName. */
function linearMatchGamePreference(
  game: { id?: string; name: string },
  prefs: Record<string, GamePreference>
): GamePreference | undefined {
  if (game.id) {
    for (const entry of Object.values(prefs)) {
      if (entry.twitchGameId && entry.twitchGameId === game.id) {
        return entry;
      }
    }
  }
  const key = normalizeGameKey(game.name);
  if (!key) {
    return undefined;
  }
  for (const [mapKey, entry] of Object.entries(prefs)) {
    if (mapKey === key || entry.key === key) {
      return entry;
    }
  }
  for (const entry of Object.values(prefs)) {
    if (normalizeGameKey(entry.displayName) === key) {
      return entry;
    }
  }
  return undefined;
}

describe("Gate 2 Challenger Empirical Probes", () => {
  let storageListeners: Set<StorageChangeListener>;
  let syncArea: ReturnType<typeof createMockStorageArea>;
  let localArea: ReturnType<typeof createMockStorageArea>;

  beforeEach(() => {
    storageListeners = new Set<StorageChangeListener>();
    syncArea = createMockStorageArea("sync", storageListeners);
    localArea = createMockStorageArea("local", storageListeners);

    vi.stubGlobal("chrome", {
      extension: { inIncognitoContext: false },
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
        onInstalled: { addListener: vi.fn() },
        onStartup: { addListener: vi.fn() },
        onMessage: { addListener: vi.fn(), removeListener: vi.fn() },
        sendMessage: vi.fn(async () => ({ ok: true })),
        openOptionsPage: vi.fn(async () => {})
      },
      alarms: {
        get: vi.fn(async () => undefined),
        create: vi.fn(async () => {}),
        clear: vi.fn(async () => true),
        onAlarm: { addListener: vi.fn() }
      },
      action: {
        setBadgeText: vi.fn(async () => {}),
        setBadgeBackgroundColor: vi.fn(async () => {})
      },
      notifications: {
        create: vi.fn(async () => "notif"),
        clear: vi.fn(async () => true),
        onClicked: { addListener: vi.fn() }
      },
      cookies: {
        get: vi.fn(async () => null),
        getAllCookieStores: vi.fn(async () => [{ id: "0", tabIds: [] }]),
        onChanged: { addListener: vi.fn() }
      },
      tabs: {
        query: vi.fn(async () => []),
        sendMessage: vi.fn(async () => undefined),
        create: vi.fn(async () => ({ id: 1 })),
        update: vi.fn(async () => ({}))
      },
      windows: {
        update: vi.fn(async () => ({}))
      }
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    document.body.innerHTML = "";
  });

  describe("1. Boundary & Algorithmic Equivalence Probes", () => {
    it("packShards matches exact utf8ByteLength(JSON.stringify(shard)) across randomized UTF-8, escapes, control chars, and shard-10 boundaries", () => {
      const rng = makeRng(0x5eed2026);
      const alphabet = [
        "a",
        "Z",
        "0",
        " ",
        '"',
        "\\",
        "\n",
        "\t",
        "\u0001",
        "\u007f",
        "é", // 2-byte UTF-8
        "™", // 3-byte UTF-8
        "中", // 3-byte UTF-8
        "🎮", // 4-byte UTF-8 (2 UTF-16 code units)
        "𠮷" // 4-byte UTF-8 surrogate pair
      ];

      const randomText = (minLen: number, maxLen: number): string => {
        const len = minLen + Math.floor(rng() * (maxLen - minLen + 1));
        let out = "";
        for (let i = 0; i < len; i += 1) {
          out += alphabet[Math.floor(rng() * alphabet.length)];
        }
        return out;
      };

      // Generate enough entries to cross 6500-byte shards AND reach shard index >= 10 (12-byte key)
      const entries: GamePreference[] = [];
      for (let i = 0; i < 320; i += 1) {
        const key = `g-${String(i).padStart(4, "0")}-${randomText(40, 90).trim() || "x"}`;
        entries.push({
          key,
          displayName: randomText(50, 120) || `Game ${i}`,
          status: rng() > 0.5 ? "followed" : "ignored",
          twitchGameId: String(100000 + i),
          slug: `slug-${i}-${randomText(10, 40)}`,
          updatedAt: 1_700_000_000_000 + i
        });
      }

      const shards = packShards(entries, MAX_SHARD_BYTES);
      expect(shards.length).toBeGreaterThanOrEqual(10);

      for (let i = 0; i < shards.length; i += 1) {
        const shard = shards[i];
        const serialized = JSON.stringify(shard);
        const valueBytes = utf8Bytes(serialized);
        const keyBytes = utf8Bytes(`${GAMES_SHARD_PREFIX}${i}`);
        expect(valueBytes).toBeLessThanOrEqual(MAX_SHARD_BYTES);
        expect(keyBytes + valueBytes).toBeLessThan(MAX_SYNC_ITEM_BYTES);
      }

      // Verify exact round-trip preservation
      const unpacked = unpackShards(shards);
      expect(Object.keys(unpacked).length).toBe(320);

      // Exact boundary split probe: 2 entries whose JSON sum + overhead hits exactly MAX_SHARD_BYTES vs MAX_SHARD_BYTES + 1
      const baseEntry: GamePreference = {
        key: "a",
        displayName: "A",
        status: "followed",
        updatedAt: 1000
      };
      const entryBytes = utf8Bytes(JSON.stringify(baseEntry));
      const exactBudget = 2 + entryBytes + 1 + entryBytes;
      const twoSameSize: GamePreference[] = [
        { ...baseEntry, key: "a" },
        { ...baseEntry, key: "b" }
      ];
      expect(packShards(twoSameSize, exactBudget)).toHaveLength(1);
      expect(packShards(twoSameSize, exactBudget - 1)).toHaveLength(2);
    });

    it("PreferenceIndex matches linear scan across clashing keys/displayNames and in-place mutations of non-frozen maps", () => {
      const prefs: Record<string, GamePreference> = {
        alpha: {
          key: "alpha",
          displayName: "Alpha Game",
          status: "followed",
          twitchGameId: "101",
          updatedAt: 1000
        },
        beta: {
          key: "beta",
          displayName: "Beta™ Game",
          status: "ignored",
          twitchGameId: "202",
          updatedAt: 2000
        }
      };

      const queries = [
        { id: "101", name: "Completely Different" },
        { id: "999", name: "Beta Game" },
        { name: "ALPHA GAME" },
        { name: "beta tm game" },
        { name: "Unknown" }
      ];

      for (const q of queries) {
        expect(matchGamePreference(q, prefs)).toEqual(
          linearMatchGamePreference(q, prefs)
        );
      }

      // In-place mutation of non-frozen map and entry fields
      prefs.alpha.twitchGameId = "303";
      prefs.beta.status = "followed";
      prefs.gamma = {
        key: "gamma",
        displayName: "Gamma: Reloaded",
        status: "followed",
        updatedAt: 3000
      };

      for (const q of [
        ...queries,
        { id: "303", name: "Any" },
        { name: "Gamma Reloaded" }
      ]) {
        expect(matchGamePreference(q, prefs)).toEqual(
          linearMatchGamePreference(q, prefs)
        );
      }
    });

    it("PROBE: shallow-frozen prefs map with mutated inner GamePreference object causes WeakMap cache to return stale twitchGameId match", () => {
      const entry: GamePreference = {
        key: "valorant",
        displayName: "VALORANT",
        status: "followed",
        twitchGameId: "111",
        updatedAt: 1000
      };
      const frozenOuter = Object.freeze({ valorant: entry });

      // Populate WeakMap cache
      expect(matchGamePreference({ id: "111", name: "Other" }, frozenOuter)).toBe(
        entry
      );

      // Mutate inner (non-frozen) entry
      entry.twitchGameId = "222";

      // Linear scan reflects the mutated twitchGameId; memoized WeakMap check bypasses validation when outer is frozen
      const linearResult = linearMatchGamePreference(
        { id: "222", name: "Other" },
        frozenOuter
      );
      const indexedResult = matchGamePreference(
        { id: "222", name: "Other" },
        frozenOuter
      );
      expect(indexedResult).toEqual(linearResult);
    });

    it("findCampaignRowElements handles empty DOM, chrome-only DOM, deeply nested wrappers, and overlapping nested triggers without duplicates", () => {
      // 1. Empty DOM
      document.body.innerHTML = "";
      expect(findCampaignRowElements(document)).toEqual([]);

      // 2. Chrome-only DOM (nav/aside/footer/top header ignored)
      document.body.innerHTML = `
        <header><button aria-expanded="false"><h3>Header Game</h3><img src="x.png" /></button></header>
        <nav><button aria-expanded="false"><h3>Nav Game</h3><img src="x.png" /></button></nav>
        <aside><article><h3>Aside Game</h3><img src="x.png" /></article></aside>
        <footer><article><h3>Footer Game</h3><img src="x.png" /></article></footer>
        <main>
          <section>
            <h2>Active Campaigns</h2>
            <div class="l1"><div class="l2"><div class="l3"><div class="l4">
              <div class="row-wrapper">
                <button aria-expanded="false">
                  <img src="box.png" />
                  <h3>Deep Game</h3>
                  <p>Season 1</p>
                  <span>Dec 20, 2026 - Jan 5, 2027 UTC</span>
                </button>
              </div>
            </div></div></div></div>
            <div class="nested-container">
              <div role="button" aria-expanded="true">
                <img src="outer.png" />
                <h3>Outer Game</h3>
                <button aria-expanded="false">
                  <img src="inner.png" />
                  <h4>Inner Sub-panel</h4>
                </button>
              </div>
            </div>
          </section>
        </main>
      `;

      const rows = findCampaignRowElements(document);
      expect(rows.map((r) => r.gameKey)).toEqual(["deep game", "outer game"]);
      expect(rows[0].fallbackEndAt).toBe("2027-01-05T23:59:59.000Z");
    });

    it("PROBE: mountRowControls on sibling <button> campaign rows for the same game sharing a mountEl", () => {
      document.body.innerHTML = `
        <main id="shared-parent">
          <button id="btn-1" aria-expanded="false">
            <img src="val.png" />
            <h3>VALORANT</h3>
            <p>Campaign Alpha</p>
          </button>
          <button id="btn-2" aria-expanded="false">
            <img src="val.png" />
            <h3>VALORANT</h3>
            <p>Campaign Beta</p>
          </button>
        </main>
      `;

      const rows = findCampaignRowElements(document);
      expect(rows).toHaveLength(2);
      expect(rows[0].mountEl).toBe(rows[1].mountEl);

      const ctrl1 = mountRowControls(
        rows[0],
        {
          preference: "followed",
          isTempRevealed: false,
          shouldDim: false,
          isEndingSoon: false,
          msRemaining: 100_000,
          totalWatchDrops: 2,
          collectedWatchDrops: 0,
          gameName: "VALORANT"
        },
        { onToggleFollow: () => {}, onToggleIgnore: () => {} }
      );

      const ctrl2 = mountRowControls(
        rows[1],
        {
          preference: "followed",
          isTempRevealed: false,
          shouldDim: false,
          isEndingSoon: false,
          msRemaining: 100_000,
          totalWatchDrops: 3,
          collectedWatchDrops: 1,
          gameName: "VALORANT"
        },
        { onToggleFollow: () => {}, onToggleIgnore: () => {} }
      );

      expect(ctrl1).not.toBe(ctrl2);
      expect(document.querySelectorAll(".tdt-row-controls")).toHaveLength(2);

      // Re-mount both rows with updated state/handlers and verify stable, non-colliding re-use
      const onFollow1 = vi.fn();
      const onFollow2 = vi.fn();
      const ctrl1Remount = mountRowControls(
        rows[0],
        {
          preference: "ignored",
          isTempRevealed: false,
          shouldDim: false,
          isEndingSoon: false,
          msRemaining: 50_000,
          totalWatchDrops: 2,
          collectedWatchDrops: 2,
          gameName: "VALORANT"
        },
        { onToggleFollow: onFollow1, onToggleIgnore: () => {} }
      );
      const ctrl2Remount = mountRowControls(
        rows[1],
        {
          preference: "followed",
          isTempRevealed: false,
          shouldDim: false,
          isEndingSoon: true,
          msRemaining: 10_000,
          totalWatchDrops: 3,
          collectedWatchDrops: 2,
          gameName: "VALORANT"
        },
        { onToggleFollow: onFollow2, onToggleIgnore: () => {} }
      );
      expect(ctrl1Remount).toBe(ctrl1);
      expect(ctrl2Remount).toBe(ctrl2);
      ctrl1Remount.querySelector<HTMLButtonElement>(".tdt-btn-follow")?.click();
      ctrl2Remount.querySelector<HTMLButtonElement>(".tdt-btn-follow")?.click();
      expect(onFollow1).toHaveBeenCalledTimes(1);
      expect(onFollow2).toHaveBeenCalledTimes(1);
    });

    it("parseFallbackEndDate handles Dec->Jan rollovers, leap years, timezones, ambiguous slash locales, and non-date ratios", () => {
      // Dec -> Jan year rollover (evaluated in Dec 2026)
      const decRef = Date.UTC(2026, 11, 29, 12, 0, 0);
      expect(parseFallbackEndDate("Dec 28 - Jan 5, 11:59 PM UTC", decRef)).toBe(
        "2027-01-05T23:59:00.000Z"
      );
      // Same range evaluated in Jan 2027
      const janRef = Date.UTC(2027, 0, 2, 12, 0, 0);
      expect(parseFallbackEndDate("Dec 28 - Jan 5, 11:59 PM UTC", janRef)).toBe(
        "2027-01-05T23:59:00.000Z"
      );

      // Leap year Feb 29
      expect(
        parseFallbackEndDate("Feb 28 - Feb 29, 2024 12:00 UTC", Date.UTC(2024, 1, 20))
      ).toBe("2024-02-29T12:00:00.000Z");
      // Invalid leap day in non-leap year 2025 -> null
      expect(parseFallbackEndDate("Feb 29, 2025 12:00 UTC")).toBeNull();
      // Yearless Feb 29 resolves to nearest valid leap year when within +/-1 yr
      expect(
        parseFallbackEndDate("Feb 29 12:00 UTC", Date.UTC(2025, 1, 1))
      ).toBe("2024-02-29T12:00:00.000Z");

      // Explicit positive/negative timezone offsets
      expect(parseFallbackEndDate("2026-12-28 23:00 UTC+02:00")).toBe(
        "2026-12-28T21:00:00.000Z"
      );
      expect(parseFallbackEndDate("Dec 28, 2026 8:00 AM PST")).toBe(
        "2026-12-28T16:00:00.000Z"
      );

      // Slash dates: unambiguous DMY vs MDY and locale disambiguation
      expect(
        parseFallbackEndDate("20/12 - 05/01 10:00 UTC", decRef, { locale: "en-US" })
      ).toBe("2027-01-05T10:00:00.000Z");
      expect(
        parseFallbackEndDate("01/05/2027 10:00 UTC", janRef, { locale: "en-GB" })
      ).toBe("2027-05-01T10:00:00.000Z");
      expect(
        parseFallbackEndDate("01/05/2027 10:00 UTC", janRef, { locale: "en-US" })
      ).toBe("2027-01-05T10:00:00.000Z");

      // Non-date drop progress ratios and non-English month text should not falsely parse
      expect(parseFallbackEndDate("1/3")).toBeNull();
      expect(parseFallbackEndDate("1/3 drops")).toBeNull();
      expect(parseFallbackEndDate("28 déc. 2026")).toBeNull();
    });
  });

  describe("2. Concurrency & Race Probes", () => {
    it("interleaves runCampaignScan + external onStorageChanged + cookies.onChanged account switch without stale data resurrection", async () => {
      vi.resetModules();

      let resolveStage1Fetch!: (res: Response) => void;
      const stage1Pending = new Promise<Response>((resolve) => {
        resolveStage1Fetch = resolve;
      });
      let fetchCount = 0;

      vi.stubGlobal(
        "fetch",
        vi.fn(async () => {
          fetchCount += 1;
          if (fetchCount === 1) {
            return stage1Pending;
          }
          return new Response(
            JSON.stringify([
              {
                data: {
                  currentUser: {
                    id: "u2",
                    login: "user_two",
                    dropCampaigns: [
                      {
                        id: "camp-new-acct",
                        name: "New Account Drops",
                        status: "ACTIVE",
                        startAt: "2026-12-20T00:00:00.000Z",
                        endAt: "2026-12-30T00:00:00.000Z",
                        game: { id: "g2", name: "Game Two", slug: "game-two" },
                        timeBasedDrops: [
                          {
                            id: "d2",
                            name: "Drop",
                            requiredMinutesWatched: 30,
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
                    id: "u2",
                    inventory: { dropCampaignsInProgress: [], gameEventDrops: [] }
                  }
                }
              }
            ]),
            { status: 200, headers: { "Content-Type": "application/json" } }
          );
        })
      );

      let cookieListener: CookieChangeListener | null = null;
      (chrome.cookies.get as ReturnType<typeof vi.fn>).mockResolvedValue({
        name: "auth-token",
        value: "tok-1",
        storeId: "0"
      });
      (chrome.cookies.onChanged.addListener as ReturnType<typeof vi.fn>).mockImplementation(
        (fn: CookieChangeListener) => {
          cookieListener = fn;
        }
      );

      const bg = await import("../src/background/background");

      // Start Scan #1 (blocks on fetch)
      const scanPromise = bg.runCampaignScan("manual");
      await Promise.resolve();
      await Promise.resolve();

      // External sync preference change arrives mid-scan
      await setGamePreference({
        key: "game two",
        displayName: "Game Two",
        status: "followed",
        updatedAt: Date.now()
      });

      // Cookie switches to account #2 while Scan #1 is still in flight
      (chrome.cookies.get as ReturnType<typeof vi.fn>).mockResolvedValue({
        name: "auth-token",
        value: "tok-2",
        storeId: "0"
      });
      const cookieChangePromise = bg.handleAuthCookieChanged({
        removed: false,
        cause: "explicit",
        cookie: {
          name: "auth-token",
          value: "tok-2",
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

      // Now resolve Scan #1 with OLD account's campaign
      resolveStage1Fetch(
        new Response(
          JSON.stringify([
            {
              data: {
                currentUser: {
                  id: "u1",
                  login: "user_one",
                  dropCampaigns: [
                    {
                      id: "camp-old-acct",
                      name: "Old Account Drops",
                      status: "ACTIVE",
                      startAt: "2026-12-20T00:00:00.000Z",
                      endAt: "2026-12-30T00:00:00.000Z",
                      game: { id: "g1", name: "Game One", slug: "game-one" },
                      timeBasedDrops: [
                        {
                          id: "d1",
                          name: "Drop",
                          requiredMinutesWatched: 30,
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
                  id: "u1",
                  inventory: { dropCampaignsInProgress: [], gameEventDrops: [] }
                }
              }
            }
          ]),
          { status: 200, headers: { "Content-Type": "application/json" } }
        )
      );

      await Promise.all([scanPromise, cookieChangePromise]);
      expect(cookieListener).not.toBeNull();

      const finalCache = await getCampaignCache();
      expect(finalCache?.campaigns.map((c) => c.id)).toEqual(["camp-new-acct"]);
    });

    it("serializes concurrent setGamePreference, removeGamePreference, and patchExistingGamePreferences bursts without lost updates", async () => {
      const ops: Promise<Record<string, GamePreference>>[] = [];
      for (let i = 0; i < 20; i += 1) {
        ops.push(
          setGamePreference({
            key: `game ${i}`,
            displayName: `Game ${i}`,
            status: "followed",
            updatedAt: 1000 + i
          })
        );
      }
      // Remove even indices 0, 2, 4, 6, 8
      for (let i = 0; i < 10; i += 2) {
        ops.push(removeGamePreference(`game ${i}`));
      }
      // Patch odd indices + one deleted index ("game 0", which must NOT resurrect)
      ops.push(
        patchExistingGamePreferences([
          { key: "game 0", twitchGameId: "dead-0", slug: "dead-0" },
          { key: "game 1", twitchGameId: "gid-1", slug: "game-1" },
          { key: "game 3", twitchGameId: "gid-3", slug: "game-3" }
        ])
      );

      await Promise.all(ops);
      const finalPrefs = await getGamePreferences();
      expect(Object.keys(finalPrefs)).toHaveLength(15);
      expect(finalPrefs["game 0"]).toBeUndefined();
      expect(finalPrefs["game 1"]?.twitchGameId).toBe("gid-1");
      expect(finalPrefs["game 3"]?.slug).toBe("game-3");
    });

    it("handles rapid MutationObserver + reconcilePage() + onStorageChanged interleavings cleanly", async () => {
      vi.resetModules();
      window.history.replaceState(null, "", "/drops/campaigns");
      document.body.innerHTML = `
        <main>
          <button aria-expanded="false">
            <img src="box.png" />
            <h3>VALORANT</h3>
          </button>
        </main>
      `;

      await setGamePreference({
        key: "valorant",
        displayName: "VALORANT",
        status: "followed",
        updatedAt: 1000
      });

      const content = await import("../src/content/content");
      await content.reconcilePage();

      // Interleave DOM mutations, storage change, and concurrent explicit reconcilePage() calls
      const main = document.querySelector("main")!;
      const extraBtn = document.createElement("button");
      extraBtn.setAttribute("aria-expanded", "false");
      extraBtn.innerHTML = `<img src="box2.png" /><h3>Rust</h3>`;
      main.appendChild(extraBtn);

      const p1 = content.reconcilePage();
      const storageUpdate = setGamePreference({
        key: "rust",
        displayName: "Rust",
        status: "ignored",
        updatedAt: 2000
      });
      const p2 = content.reconcilePage();

      await Promise.all([p1, storageUpdate, p2]);
      // Final reconcile reflects both rows accurately
      await content.reconcilePage();

      const rows = document.querySelectorAll("[data-tdt-game-key]");
      expect(rows).toHaveLength(2);
      const rustRow = document.querySelector('[data-tdt-game-key="rust"]');
      expect(rustRow?.classList.contains("tdt-hidden-row")).toBe(true);

      content.cleanupContentScript();
    });

    it("popup/options monotonic sequence guards drop out-of-order async storage reads", async () => {
      vi.resetModules();
      document.body.innerHTML = `
        <div id="status-dot"></div>
        <span id="status-text"></span>
        <span id="last-updated"></span>
        <div id="auth-banner"></div>
        <span id="active-count-badge"></span>
        <div id="campaigns-list"></div>
        <div id="campaigns-empty"></div>
        <span id="filtering-badge"></span>
        <span id="notifications-badge"></span>
        <button id="refresh-btn"><svg id="refresh-icon"></svg></button>
        <button id="settings-btn"></button>
        <button id="open-campaigns-btn"></button>
        <button id="toggle-hidden-btn"></button>
        <button id="toggle-followed-btn"></button>
        <p id="page-controls-hint"></p>
      `;

      let readNumber = 0;
      let resolveFirstRead!: (val: Record<string, unknown>) => void;
      const origSyncGet = syncArea.get;
      syncArea.get = vi.fn(async (keys) => {
        readNumber += 1;
        if (readNumber === 1) {
          return new Promise<Record<string, unknown>>((resolve) => {
            resolveFirstRead = resolve;
          });
        }
        return origSyncGet(keys);
      });

      // Seed latest settings in storage
      syncArea._raw.set(SETTINGS_KEY, {
        enableFiltering: false,
        enableNotifications: true,
        scanIntervalMinutes: 60
      });

      await import("../src/popup/popup");

      // Trigger a newer storage change reload while initial read #1 is still stalled
      for (const listener of storageListeners) {
        listener(
          {
            [SETTINGS_KEY]: {
              oldValue: undefined,
              newValue: {
                enableFiltering: false,
                enableNotifications: true,
                scanIntervalMinutes: 60
              }
            }
          },
          "sync"
        );
      }

      await new Promise((r) => setTimeout(r, 10));
      expect(document.getElementById("filtering-badge")?.textContent).toBe("Off");
      expect(document.getElementById("notifications-badge")?.textContent).toBe("On");

      // Now resolve stale initial read #1 with opposite values
      resolveFirstRead({
        [SETTINGS_KEY]: {
          enableFiltering: true,
          enableNotifications: false,
          scanIntervalMinutes: 30
        }
      });
      await new Promise((r) => setTimeout(r, 10));

      // Stale read MUST NOT overwrite newer rendered state
      expect(document.getElementById("filtering-badge")?.textContent).toBe("Off");
      expect(document.getElementById("notifications-badge")?.textContent).toBe("On");
    });

    it("options monotonic sequence guards drop out-of-order async storage reads", async () => {
      vi.resetModules();
      document.body.innerHTML = `
        <span id="save-indicator" hidden></span>
        <input id="enable-filtering" type="checkbox" />
        <input id="enable-notifications" type="checkbox" />
        <select id="scan-interval"><option value="0">0</option><option value="15">15</option><option value="30">30</option><option value="60">60</option></select>
        <p id="settings-feedback" hidden></p>
        <input id="game-search" />
        <form id="add-game-form"><input id="add-game-input" /></form>
        <button id="add-ignored-btn"></button>
        <p id="add-game-feedback" hidden></p>
        <div id="undo-banner" hidden><span id="undo-text"></span><button id="undo-btn"></button><button id="undo-dismiss-btn"></button></div>
        <span id="followed-count"></span>
        <span id="ignored-count"></span>
        <div id="followed-list"></div>
        <div id="ignored-list"></div>
        <span id="cache-status-text"></span>
        <button id="refresh-campaigns-btn"></button>
        <button id="export-btn"></button>
        <button id="import-btn"></button>
        <input id="import-input" type="file" />
        <button id="reset-settings-btn"></button>
        <button id="clear-games-btn"></button>
        <div id="clear-confirm-box" hidden><button id="clear-confirm-btn"></button><button id="clear-cancel-btn"></button></div>
        <p id="backup-feedback" hidden></p>
      `;

      let getAllCalls = 0;
      let resolveStalePrefs!: (val: Record<string, unknown>) => void;
      const origSyncGet = syncArea.get;
      syncArea.get = vi.fn(async (keys) => {
        if (keys === null) {
          getAllCalls += 1;
          if (getAllCalls === 1) {
            return new Promise<Record<string, unknown>>((resolve) => {
              resolveStalePrefs = resolve;
            });
          }
        }
        return origSyncGet(keys);
      });

      const freshShards = packShards([
        {
          key: "fresh game",
          displayName: "Fresh Game",
          status: "followed",
          updatedAt: 2000
        }
      ]);
      syncArea._raw.set(GAMES_META_KEY, {
        version: 2,
        shardCount: freshShards.length,
        updatedAt: 2000
      });
      syncArea._raw.set(`${GAMES_SHARD_PREFIX}0`, freshShards[0]);

      await import("../src/options/options");

      for (const listener of storageListeners) {
        listener(
          {
            [GAMES_META_KEY]: {
              oldValue: undefined,
              newValue: { version: 2, shardCount: 1, updatedAt: 2000 }
            }
          },
          "sync"
        );
      }

      await new Promise((r) => setTimeout(r, 10));
      expect(document.getElementById("followed-list")?.textContent).toContain(
        "Fresh Game"
      );

      // Now resolve stale initial getAll read with an old game
      const staleShards = packShards([
        {
          key: "stale game",
          displayName: "Stale Game",
          status: "followed",
          updatedAt: 1000
        }
      ]);
      resolveStalePrefs({
        [GAMES_META_KEY]: { version: 2, shardCount: 1, updatedAt: 1000 },
        [`${GAMES_SHARD_PREFIX}0`]: staleShards[0]
      });
      await new Promise((r) => setTimeout(r, 10));

      expect(document.getElementById("followed-list")?.textContent).toContain(
        "Fresh Game"
      );
      expect(document.getElementById("followed-list")?.textContent).not.toContain(
        "Stale Game"
      );
    });
  });

  describe("3. Corruption, Invalid Input & Security Probes", () => {
    it("parseAndValidateBackup rejects malformed BackupPayload variants", async () => {
      vi.resetModules();
      document.body.innerHTML = `<div id="followed-list"></div><div id="ignored-list"></div>`;
      const { parseAndValidateBackup } = await import("../src/options/options");

      const invalidPayloads = [
        "{not json",
        "[]",
        JSON.stringify({ version: 1, games: [] }),
        JSON.stringify({ version: 2, games: "not-array" }),
        JSON.stringify({ version: 2, games: [null] }),
        JSON.stringify({ version: 2, games: [{ displayName: "   ", status: "followed" }] }),
        JSON.stringify({ version: 2, games: [{ displayName: "Game", status: "unknown" }] }),
        JSON.stringify({ version: 2, games: [{ displayName: "!!!", status: "followed" }] }),
        JSON.stringify({ version: 2, games: [], settings: "bad" })
      ];

      for (const raw of invalidPayloads) {
        expect(() => parseAndValidateBackup(raw)).toThrow();
      }
    });

    it("PROBE: prototype-property collision for game named 'Constructor' (key='constructor') in mergeGamePreferences", async () => {
      // "Constructor" is a valid game name whose normalizeGameKey() === "constructor"
      expect(normalizeGameKey("Constructor")).toBe("constructor");

      // Importing / undoing "Constructor" via mergeGamePreferences when not yet in storage
      const merged = await mergeGamePreferences([
        {
          key: "constructor",
          displayName: "Constructor",
          status: "followed",
          updatedAt: 1000
        }
      ]);
      expect(Object.prototype.hasOwnProperty.call(merged, "constructor")).toBe(true);
      expect(merged["constructor" as keyof typeof merged]).toMatchObject({
        displayName: "Constructor"
      });
    });

    it("PROBE: prototype-property collision for key='constructor' in patchExistingGamePreferences writes empty-key entry", async () => {
      await replaceAllGamePreferences([]);
      await patchExistingGamePreferences([
        { key: "constructor", twitchGameId: "999", slug: "constructor" }
      ]);
      // patchExistingGamePreferences should be a no-op when "constructor" is not stored;
      // verify storage sync was not written with a corrupted "" entry or unnecessary meta update
      expect(syncArea.set).toHaveBeenCalledTimes(1); // only from replaceAllGamePreferences([])
    });

    it("handles Object.prototype method-name keys (toString, valueOf, hasOwnProperty) safely across set/merge/patch/remove", async () => {
      await replaceAllGamePreferences([]);
      const protoKeys = ["toString", "valueOf", "hasOwnProperty"];

      // Missing proto keys should not trigger false matches on patch or remove
      const patchedEmpty = await patchExistingGamePreferences(
        protoKeys.map((k) => ({ key: k, twitchGameId: `id-${k}`, slug: k }))
      );
      expect(Object.keys(patchedEmpty)).toHaveLength(0);
      for (const k of protoKeys) {
        const afterRemove = await removeGamePreference(k);
        expect(Object.keys(afterRemove)).toHaveLength(0);
      }

      // Merging and setting proto keys preserves all as own properties
      const merged = await mergeGamePreferences(
        protoKeys.map((k, idx) => ({
          key: k,
          displayName: k,
          status: "followed" as const,
          updatedAt: 1000 + idx
        }))
      );
      for (const k of protoKeys) {
        expect(Object.prototype.hasOwnProperty.call(merged, k)).toBe(true);
        expect(matchGamePreference({ name: k }, merged)?.key).toBe(k);
      }
    });

    it("PROBE: __proto__ key in unpackShards / setGamePreference pollutes Object prototype instead of storing own property safely", async () => {
      const unpacked = unpackShards([
        [
          {
            key: "__proto__",
            displayName: "Proto Game",
            status: "followed",
            updatedAt: 1000
          }
        ]
      ]);
      expect(Object.getPrototypeOf(unpacked)).toBe(Object.prototype);
    });

    it("handles extreme/corrupted GamesMeta (negative, huge shardCount, non-array shards) safely", async () => {
      // Negative shardCount
      syncArea._raw.set(GAMES_META_KEY, { version: 2, shardCount: -5, updatedAt: 1 });
      expect(await getGamePreferences()).toEqual({});

      // Extreme shardCount (1e9) with only 1 actual shard -> must not hang
      syncArea._raw.set(GAMES_META_KEY, {
        version: 2,
        shardCount: 1_000_000_000,
        updatedAt: 1
      });
      syncArea._raw.set(`${GAMES_SHARD_PREFIX}0`, [
        { key: "ok", displayName: "OK", status: "followed", updatedAt: 100 },
        null,
        { key: "", displayName: "Bad", status: "followed", updatedAt: 100 },
        { key: "bad-status", displayName: "Bad2", status: "other", updatedAt: 100 }
      ]);
      syncArea._raw.set(`${GAMES_SHARD_PREFIX}1`, "corrupted-non-array");

      const prefs = await getGamePreferences();
      expect(Object.keys(prefs)).toEqual(["ok"]);
    });

    it("PROBE: corrupted CampaignCache with non-string gameName or null watchDrops element should not crash evaluateAllCampaigns", async () => {
      localArea._raw.set(CAMPAIGN_CACHE_KEY, {
        fetchedAt: 1_700_000_000_000,
        source: "gql",
        authState: "authenticated",
        campaigns: [
          {
            id: "corrupt-1",
            name: null,
            status: "ACTIVE",
            gameId: "1",
            gameKey: "x",
            gameName: 12345,
            startAt: "",
            endAt: "",
            watchDrops: [null],
            ignoredSubDropCount: 0
          }
        ]
      });

      const cache = await getCampaignCache();
      const prefs: Record<string, GamePreference> = {};
      expect(() =>
        evaluateAllCampaigns(cache?.campaigns ?? [], prefs)
      ).not.toThrow();
    });

    it("normalizes partial/mixed watchDrops and bad ignoredSubDropCount in getCampaignCache edge shapes", async () => {
      localArea._raw.set(CAMPAIGN_CACHE_KEY, {
        fetchedAt: 1_700_000_000_000,
        source: "gql",
        authState: "authenticated",
        campaigns: [
          {
            id: "partial-valid",
            name: "Mixed Drops",
            status: "ACTIVE",
            gameId: "g-1",
            gameKey: "valorant",
            gameName: "VALORANT",
            startAt: "2026-12-20T00:00:00.000Z",
            endAt: "2026-12-30T00:00:00.000Z",
            watchDrops: [
              null,
              { id: "bad", name: "Missing fields" },
              {
                id: "good-drop",
                name: "Good Drop",
                requiredMinutesWatched: 60,
                currentMinutesWatched: 15,
                isClaimed: false,
                isCollected: false
              }
            ],
            ignoredSubDropCount: Number.NaN
          },
          {
            id: "bad-status",
            name: "Bad Status",
            status: "UNKNOWN",
            gameId: "g-2",
            gameKey: "other",
            gameName: "Other",
            startAt: "",
            endAt: "",
            watchDrops: [],
            ignoredSubDropCount: 0
          }
        ]
      });

      const cache = await getCampaignCache();
      expect(cache?.campaigns).toHaveLength(1);
      expect(cache?.campaigns[0].id).toBe("partial-valid");
      expect(cache?.campaigns[0].watchDrops).toHaveLength(1);
      expect(cache?.campaigns[0].watchDrops[0].id).toBe("good-drop");
      expect(cache?.campaigns[0].ignoredSubDropCount).toBe(0);
    });

    it("prevents XSS payloads in gameName, campaignName, slug, and errorMessage across domParser and popup", async () => {
      const xss = `<img src=x onerror="window.__xss=1"><script>window.__xss=2</script>`;
      document.body.innerHTML = `
        <main>
          <button aria-expanded="false">
            <img src="box.png" />
            <h3></h3>
            <p></p>
          </button>
        </main>
        <div id="auth-banner"></div>
        <div id="campaigns-list"></div>
      `;
      document.querySelector("h3")!.textContent = xss;
      document.querySelector("p")!.textContent = `Campaign ${xss}`;

      const rows = findCampaignRowElements(document);
      expect(rows).toHaveLength(1);

      const controls = mountRowControls(
        rows[0],
        {
          preference: "followed",
          isTempRevealed: false,
          shouldDim: false,
          isEndingSoon: false,
          msRemaining: 100_000,
          totalWatchDrops: 1,
          collectedWatchDrops: 0,
          gameName: rows[0].gameName
        },
        { onToggleFollow: () => {}, onToggleIgnore: () => {} }
      );

      expect(controls.querySelector("img")).toBeNull();
      expect(controls.querySelector("script")).toBeNull();
      expect(controls.querySelector(".tdt-row-game-name")?.textContent).toBe(xss);

      vi.resetModules();
      const { createCampaignCard } = await import("../src/popup/popup");
      const snapshot: CampaignSnapshot = {
        id: "xss-camp",
        name: xss,
        status: "ACTIVE",
        gameId: "g-xss",
        gameKey: normalizeGameKey(xss),
        gameName: xss,
        gameSlug: `javascript:alert(1)//${xss}`,
        startAt: new Date(Date.now() - 1000).toISOString(),
        endAt: new Date(Date.now() + 3600_000).toISOString(),
        watchDrops: [
          {
            id: "d1",
            name: xss,
            requiredMinutesWatched: 60,
            currentMinutesWatched: 0,
            isClaimed: false,
            isCollected: false
          }
        ],
        ignoredSubDropCount: 0
      };
      const [evaluated] = evaluateAllCampaigns([snapshot], {
        [snapshot.gameKey]: {
          key: snapshot.gameKey,
          displayName: xss,
          status: "followed",
          updatedAt: 1000
        }
      });
      const card = createCampaignCard(evaluated, {});
      expect(card.querySelector("img")).toBeNull();
      expect(card.querySelector("script")).toBeNull();
      expect((window as unknown as { __xss?: unknown }).__xss).toBeUndefined();

      // Clicking Watch encodes javascript: slug inside https://www.twitch.tv/directory/category/...
      card.querySelector<HTMLButtonElement>(".watch-btn")?.click();
      await Promise.resolve();
      expect(chrome.tabs.create).toHaveBeenCalledWith({
        url: expect.stringMatching(/^https:\/\/www\.twitch\.tv\/directory\/category\//)
      });
    });

    it("throws SyncQuotaError without corrupting existing storage when oversized sync entries exceed total quota", async () => {
      await setGamePreference({
        key: "existing",
        displayName: "Existing Game",
        status: "followed",
        updatedAt: 1000
      });

      const oversizedEntries: GamePreference[] = [];
      for (let i = 0; i < 200; i += 1) {
        oversizedEntries.push({
          key: `oversized-${i}-${"k".repeat(180)}`,
          displayName: `Oversized ${i} ${"d".repeat(180)}`,
          status: "followed",
          twitchGameId: String(i),
          slug: `s-${"z".repeat(190)}`,
          updatedAt: 2000 + i
        });
      }

      // Sanity check that total exceeds MAX_SYNC_TOTAL_BYTES
      const packed = packShards(oversizedEntries, MAX_SHARD_BYTES);
      const totalPackedBytes = packed.reduce(
        (acc, s, idx) => acc + utf8Bytes(`${GAMES_SHARD_PREFIX}${idx}${JSON.stringify(s)}`),
        0
      );
      expect(totalPackedBytes).toBeGreaterThan(MAX_SYNC_TOTAL_BYTES);

      await expect(replaceAllGamePreferences(oversizedEntries)).rejects.toThrow(
        SyncQuotaError
      );

      // Existing stored entry must remain intact
      const after = await getGamePreferences();
      expect(Object.keys(after)).toEqual(["existing"]);
    });
  });
});
