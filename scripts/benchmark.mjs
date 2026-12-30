import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import esbuild from "esbuild";
import { JSDOM } from "jsdom";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");
const require = createRequire(import.meta.url);

function parseArgs(argv) {
  let baselineRef = "44cc9ef";
  let currentOnly = false;
  let scale = 1;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--current-only") {
      currentOnly = true;
    } else if (arg === "--baseline-ref") {
      const next = argv[i + 1];
      if (!next) {
        throw new Error("--baseline-ref requires a git ref argument");
      }
      baselineRef = next;
      i += 1;
    } else if (arg.startsWith("--baseline-ref=")) {
      baselineRef = arg.slice("--baseline-ref=".length);
    } else if (arg === "--scale") {
      const next = Number(argv[i + 1]);
      if (!Number.isFinite(next) || next <= 0) {
        throw new Error("--scale requires a positive number");
      }
      scale = next;
      i += 1;
    }
  }

  return { baselineRef, currentOnly, scale };
}

function summarizeTimings(samples) {
  if (samples.length === 0) {
    return { mean: 0, median: 0, p95: 0, min: 0, max: 0 };
  }
  const sorted = samples.slice().sort((a, b) => a - b);
  const sum = sorted.reduce((acc, v) => acc + v, 0);
  const mean = sum / sorted.length;
  const mid = Math.floor(sorted.length / 2);
  const median =
    sorted.length % 2 === 0
      ? (sorted[mid - 1] + sorted[mid]) / 2
      : sorted[mid];
  const p95Index = Math.min(
    sorted.length - 1,
    Math.ceil(sorted.length * 0.95) - 1
  );
  return {
    mean,
    median,
    p95: sorted[p95Index],
    min: sorted[0],
    max: sorted[sorted.length - 1]
  };
}

function benchSync(fn, warmup, iterations) {
  for (let i = 0; i < warmup; i += 1) {
    fn(i);
  }
  const samples = [];
  for (let i = 0; i < iterations; i += 1) {
    const start = performance.now();
    fn(i);
    samples.push(performance.now() - start);
  }
  return summarizeTimings(samples);
}

async function benchAsync(fn, warmup, iterations, beforeEach) {
  for (let i = 0; i < warmup; i += 1) {
    if (beforeEach) {
      await beforeEach(i);
    }
    await fn(i);
  }
  const samples = [];
  for (let i = 0; i < iterations; i += 1) {
    if (beforeEach) {
      await beforeEach(i);
    }
    const start = performance.now();
    await fn(i);
    samples.push(performance.now() - start);
  }
  return summarizeTimings(samples);
}

function cloneValue(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

function createChromeHarness() {
  const syncStore = new Map();
  const localStore = new Map();
  const storageListeners = new Set();

  const counts = {
    syncGet: 0,
    syncSet: 0,
    syncRemove: 0,
    localGet: 0,
    localSet: 0,
    localRemove: 0,
    badgeText: 0,
    badgeColor: 0,
    alarmsCreate: 0,
    alarmsClear: 0,
    notificationsCreate: 0,
    cookiesGet: 0,
    tabsQuery: 0
  };

  function resetCounts() {
    for (const key of Object.keys(counts)) {
      counts[key] = 0;
    }
  }

  function makeArea(store, areaName, prefix) {
    return {
      async get(keys) {
        counts[`${prefix}Get`] += 1;
        const result = {};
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
      },
      async set(items) {
        counts[`${prefix}Set`] += 1;
        const changes = {};
        for (const [k, v] of Object.entries(items)) {
          const oldValue = store.has(k) ? cloneValue(store.get(k)) : undefined;
          store.set(k, cloneValue(v));
          changes[k] = { oldValue, newValue: cloneValue(v) };
        }
        for (const listener of storageListeners) {
          listener(changes, areaName);
        }
      },
      async remove(keys) {
        counts[`${prefix}Remove`] += 1;
        const keyList = Array.isArray(keys) ? keys : [keys];
        const changes = {};
        for (const k of keyList) {
          if (store.has(k)) {
            const oldValue = cloneValue(store.get(k));
            store.delete(k);
            changes[k] = { oldValue };
          }
        }
        if (Object.keys(changes).length > 0) {
          for (const listener of storageListeners) {
            listener(changes, areaName);
          }
        }
      }
    };
  }

  function snapshotStores() {
    return {
      sync: Array.from(syncStore.entries()).map(([k, v]) => [k, cloneValue(v)]),
      local: Array.from(localStore.entries()).map(([k, v]) => [k, cloneValue(v)])
    };
  }

  function restoreStores(snapshot) {
    syncStore.clear();
    for (const [k, v] of snapshot.sync) {
      syncStore.set(k, cloneValue(v));
    }
    localStore.clear();
    for (const [k, v] of snapshot.local) {
      localStore.set(k, cloneValue(v));
    }
  }

  const noopEvent = () => ({
    addListener() {},
    removeListener() {}
  });

  const chrome = {
    extension: { inIncognitoContext: false },
    storage: {
      sync: makeArea(syncStore, "sync", "sync"),
      local: makeArea(localStore, "local", "local"),
      onChanged: {
        addListener(cb) {
          storageListeners.add(cb);
        },
        removeListener(cb) {
          storageListeners.delete(cb);
        }
      }
    },
    action: {
      async setBadgeText() {
        counts.badgeText += 1;
      },
      async setBadgeBackgroundColor() {
        counts.badgeColor += 1;
      }
    },
    alarms: {
      async create() {
        counts.alarmsCreate += 1;
      },
      async clear() {
        counts.alarmsClear += 1;
        return true;
      },
      onAlarm: noopEvent()
    },
    notifications: {
      async create() {
        counts.notificationsCreate += 1;
      },
      onClicked: noopEvent()
    },
    cookies: {
      async get() {
        counts.cookiesGet += 1;
        return { value: "mock-auth-token" };
      },
      onChanged: noopEvent()
    },
    tabs: {
      async query() {
        counts.tabsQuery += 1;
        return [];
      },
      async sendMessage() {
        return { ok: true };
      },
      async create() {
        return {};
      },
      async update() {
        return {};
      }
    },
    windows: {
      async update() {
        return {};
      }
    },
    runtime: {
      id: "bench-ext-id",
      lastError: null,
      onInstalled: noopEvent(),
      onStartup: noopEvent(),
      onMessage: noopEvent(),
      async sendMessage() {
        return { ok: true };
      },
      getURL(p) {
        return `chrome-extension://bench-ext-id/${p}`;
      }
    }
  };

  return {
    chrome,
    syncStore,
    localStore,
    counts,
    resetCounts,
    snapshotStores,
    restoreStores
  };
}

function makeSyntheticPreferences(count, offset = 0) {
  const entries = [];
  for (let i = 0; i < count; i += 1) {
    const idNum = offset + i;
    entries.push({
      key: `synthetic game ${String(idNum).padStart(4, "0")} e`,
      displayName: `Synthetic Game #${idNum} — Édition Spéciale`,
      status: idNum % 2 === 0 ? "followed" : "ignored",
      twitchGameId: String(100000 + idNum),
      slug: `synthetic-game-${idNum}`,
      updatedAt: 1_700_000_000_000 + idNum
    });
  }
  return entries;
}

function makeSyntheticCampaigns(count, prefsList, nowMs) {
  const campaigns = [];
  for (let i = 0; i < count; i += 1) {
    const pref = prefsList[i % prefsList.length];
    const hasMatch = i % 3 !== 2;
    const isByNameOnly = i % 4 === 1;
    const status = i % 10 === 9 ? "UPCOMING" : i % 15 === 14 ? "EXPIRED" : "ACTIVE";
    const endOffsetHours = (i % 72) - 4;
    const isClaimed = i % 5 === 0;
    campaigns.push({
      id: `camp-${i}`,
      name: `Season Drop #${i}`,
      status,
      gameId: hasMatch && !isByNameOnly ? pref.twitchGameId : `unmatched-${i}`,
      gameKey: hasMatch ? pref.key : `unmatched game ${i}`,
      gameName: hasMatch ? pref.displayName : `Unmatched Game ${i}™`,
      gameSlug: hasMatch ? pref.slug : `unmatched-game-${i}`,
      startAt: new Date(nowMs - 48 * 3600_000).toISOString(),
      endAt: new Date(nowMs + endOffsetHours * 3600_000).toISOString(),
      watchDrops: [
        {
          id: `drop-${i}-1`,
          name: "Reward 1",
          requiredMinutesWatched: 60,
          currentMinutesWatched: isClaimed ? 60 : 30,
          isClaimed,
          isCollected: isClaimed
        },
        {
          id: `drop-${i}-2`,
          name: "Reward 2",
          requiredMinutesWatched: 120,
          currentMinutesWatched: isClaimed ? 120 : 0,
          isClaimed,
          isCollected: isClaimed
        }
      ],
      ignoredSubDropCount: i % 4 === 0 ? 1 : 0
    });
  }
  return campaigns;
}

function buildCampaignDomDocument(cardCount) {
  const rows = [];
  for (let i = 0; i < cardCount; i += 1) {
    rows.push(`
      <div class="tw-accordion">
        <button type="button" aria-expanded="false">
          <div class="tw-card-header">
            <img alt="Synthetic Game ${i} box art" src="https://static-cdn.jtvnw.net/ttv-boxart/${i}.jpg" />
            <div class="tw-card-meta">
              <h3>Synthetic Game ${i}™ — Édition</h3>
              <p>Season Drop Event #${i}</p>
              <span>Mon, Dec 15 - Thu, Dec 25, 11:59 PM PST</span>
            </div>
          </div>
        </button>
        <div class="tw-accordion-body">
          <p>Watch for 2 hours to earn Drop #${i}</p>
        </div>
      </div>
    `);
  }
  const html = `<!doctype html><html><body><header><nav>Twitch Nav</nav></header><main>${rows.join("")}</main></body></html>`;
  return new JSDOM(html, { url: "https://www.twitch.tv/drops/campaigns" });
}

function makeFallbackDateInputs(count) {
  const templates = [
    "Mon, Dec 15 - Thu, Dec 25, 11:59 PM PST",
    "Dec 15, 2026, 9:00 AM UTC - Jan 5, 2027, 11:59 PM UTC",
    "Tue, Nov 3 - Wed, Nov 18, 6:00 PM EST",
    "12/15/2026 - 12/28/2026",
    "Ends Dec 31, 23:59 GMT",
    "15/01/2027 14:30 CET",
    "Watch stream from Oct 10 to Oct 20, 4:00 PM PDT to earn drops",
    "Active until Feb 14, 2027 at 10:00 AM PST",
    "Invalid date placeholder text",
    ""
  ];
  const inputs = new Array(count);
  for (let i = 0; i < count; i += 1) {
    inputs[i] = templates[i % templates.length];
  }
  return inputs;
}

function makeStage2GqlFetchMock(campaignCount, rttMs = 0) {
  const dashboardCampaigns = [];
  const detailById = new Map();
  for (let i = 0; i < campaignCount; i += 1) {
    const id = `gql-camp-${i}`;
    dashboardCampaigns.push({
      id,
      name: `Campaign ${i}`,
      status: "ACTIVE",
      startAt: "2026-12-01T00:00:00.000Z",
      endAt: "2026-12-30T23:59:00.000Z",
      game: {
        id: String(5000 + i),
        name: `Game ${i}`,
        slug: `game-${i}`
      }
    });
    detailById.set(id, {
      id,
      name: `Campaign ${i}`,
      status: "ACTIVE",
      startAt: "2026-12-01T00:00:00.000Z",
      endAt: "2026-12-30T23:59:00.000Z",
      game: {
        id: String(5000 + i),
        name: `Game ${i}`,
        slug: `game-${i}`
      },
      timeBasedDrops: [
        {
          id: `drop-${i}-a`,
          name: "Skin",
          requiredMinutesWatched: 60,
          benefitEdges: [{ benefit: { id: `ben-${i}`, name: "Skin" } }],
          self: { currentMinutesWatched: 15, isClaimed: false }
        }
      ],
      eventBasedDrops: []
    });
  }

  let fetchCalls = 0;
  const fetchImpl = async (_url, init) => {
    fetchCalls += 1;
    if (rttMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, rttMs));
    }
    const ops = JSON.parse(String(init?.body ?? "[]"));
    const payload = ops.map((op) => {
      if (op.operationName === "ViewerDropsDashboard") {
        return {
          data: {
            currentUser: {
              id: "user-1",
              login: "viewer",
              dropCampaigns: dashboardCampaigns
            }
          }
        };
      }
      if (op.operationName === "Inventory") {
        return {
          data: {
            currentUser: {
              id: "user-1",
              inventory: {
                dropCampaignsInProgress: [],
                gameEventDrops: []
              }
            }
          }
        };
      }
      if (op.operationName === "DropCampaignDetails") {
        const dropId = op.variables?.dropID;
        return {
          data: {
            user: {
              id: "user-1",
              dropCampaign: detailById.get(dropId) ?? null
            }
          }
        };
      }
      return { data: {} };
    });

    return {
      ok: true,
      status: 200,
      headers: { get: () => null },
      async json() {
        return payload;
      }
    };
  };

  return {
    fetchImpl,
    getFetchCalls: () => fetchCalls,
    resetFetchCalls: () => {
      fetchCalls = 0;
    }
  };
}

function installDomGlobals(win) {
  const keys = [
    "window",
    "document",
    "Node",
    "Element",
    "HTMLElement",
    "HTMLButtonElement",
    "HTMLInputElement",
    "HTMLSelectElement",
    "HTMLSpanElement",
    "HTMLParagraphElement",
    "HTMLDivElement",
    "HTMLFormElement",
    "Event",
    "KeyboardEvent"
  ];
  const prev = new Map();
  for (const key of keys) {
    prev.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    if (key in win) {
      Object.defineProperty(globalThis, key, {
        configurable: true,
        writable: true,
        value: win[key]
      });
    }
  }
  return () => {
    for (const [key, desc] of prev.entries()) {
      if (desc) {
        Object.defineProperty(globalThis, key, desc);
      } else {
        delete globalThis[key];
      }
    }
  };
}

async function bundleSourceTree(sourceDir, outDir) {
  fs.mkdirSync(outDir, { recursive: true });
  const targets = [
    { key: "storage", rel: "src/shared/storage.ts" },
    { key: "normalize", rel: "src/shared/normalize.ts" },
    { key: "campaignEvaluator", rel: "src/shared/campaignEvaluator.ts" },
    { key: "domParser", rel: "src/content/domParser.ts" },
    { key: "twitchGql", rel: "src/shared/twitchGql.ts" },
    { key: "background", rel: "src/background/background.ts" },
    { key: "options", rel: "src/options/options.ts" }
  ];

  const bundles = {};
  for (const target of targets) {
    const absEntry = path.join(sourceDir, target.rel);
    if (!fs.existsSync(absEntry)) {
      bundles[target.key] = null;
      continue;
    }
    const outfile = path.join(outDir, `${target.key}.cjs`);
    await esbuild.build({
      entryPoints: [absEntry],
      outfile,
      bundle: true,
      platform: "node",
      target: "node20",
      format: "cjs",
      external: ["jsdom"],
      logLevel: "silent"
    });
    bundles[target.key] = outfile;
  }
  return bundles;
}

function loadModuleFresh(bundlePath) {
  if (!bundlePath) {
    return null;
  }
  const resolved = require.resolve(bundlePath);
  delete require.cache[resolved];
  return require(resolved);
}

async function runSuite(label, sourceDir, outDir, scale) {
  const bundles = await bundleSourceTree(sourceDir, outDir);
  const results = {};

  const harness = createChromeHarness();
  globalThis.chrome = harness.chrome;

  try {
    // W1a: packShards (500 preferences)
    const storageMod = loadModuleFresh(bundles.storage);
    if (storageMod?.packShards) {
      const prefs500 = makeSyntheticPreferences(Math.max(50, Math.round(500 * scale)));
      results["W1a packShards (500 prefs)"] = {
        ...benchSync(
          () => {
            storageMod.packShards(prefs500);
          },
          3,
          25
        )
      };
    }

    // W1b: mergeGamePreferences + patchExistingGamePreferences (450 existing + 200 incoming)
    if (
      storageMod?.replaceAllGamePreferences &&
      storageMod?.mergeGamePreferences &&
      storageMod?.patchExistingGamePreferences
    ) {
      const existing450 = makeSyntheticPreferences(Math.max(50, Math.round(450 * scale)));
      const incoming200 = makeSyntheticPreferences(
        Math.max(20, Math.round(200 * scale)),
        150
      ).map((entry, idx) => ({
        ...entry,
        status: idx % 2 === 0 ? "ignored" : "followed",
        updatedAt: entry.updatedAt + 10_000
      }));
      const patches200 = existing450
        .slice(0, Math.max(20, Math.round(200 * scale)))
        .map((entry, idx) => ({
          key: entry.key,
          twitchGameId: entry.twitchGameId,
          slug: `${entry.slug}-v2`,
          updatedAt: entry.updatedAt + 20_000 + idx
        }));

      harness.syncStore.clear();
      harness.localStore.clear();
      await storageMod.replaceAllGamePreferences(existing450);
      const baseSnap = harness.snapshotStores();

      const stats = await benchAsync(
        async () => {
          await storageMod.mergeGamePreferences(incoming200);
          await storageMod.patchExistingGamePreferences(patches200);
        },
        2,
        10,
        async () => {
          harness.restoreStores(baseSnap);
        }
      );
      results["W1b merge+patch (450x200)"] = stats;
    }

    // W2: evaluateAllCampaigns (400 prefs x 300 campaigns)
    const evalMod = loadModuleFresh(bundles.campaignEvaluator);
    if (evalMod?.evaluateAllCampaigns) {
      const prefsList = makeSyntheticPreferences(Math.max(40, Math.round(400 * scale)));
      const prefsMap = Object.fromEntries(prefsList.map((p) => [p.key, p]));
      const nowMs = Date.UTC(2026, 11, 25, 12, 0, 0);
      const campaigns = makeSyntheticCampaigns(
        Math.max(30, Math.round(300 * scale)),
        prefsList,
        nowMs
      );
      results["W2 evaluateAllCampaigns (400x300)"] = benchSync(
        () => {
          evalMod.evaluateAllCampaigns(campaigns, prefsMap, nowMs);
        },
        5,
        35
      );
    }

    // W3a: findCampaignRowElements (240 cards clean & mounted + cloneNode count)
    const domParserMod = loadModuleFresh(bundles.domParser);
    if (domParserMod?.findCampaignRowElements) {
      const cardCount = Math.max(24, Math.round(240 * scale));
      const dom = buildCampaignDomDocument(cardCount);
      const restoreGlobals = installDomGlobals(dom.window);
      try {
        let cloneCount = 0;
        const origCloneNode = dom.window.Node.prototype.cloneNode;
        dom.window.Node.prototype.cloneNode = function patchedCloneNode(...args) {
          cloneCount += 1;
          return origCloneNode.apply(this, args);
        };

        let cleanRows = [];
        const cleanStats = benchSync(
          (iter) => {
            if (iter === 0) {
              cloneCount = 0;
            }
            cleanRows = domParserMod.findCampaignRowElements(dom.window.document);
          },
          2,
          10
        );
        const cleanClonesPerPass = Math.round(cloneCount / 10);

        if (domParserMod.mountRowControls) {
          for (const row of cleanRows) {
            domParserMod.mountRowControls(
              row,
              {
                preference: "followed",
                isTempRevealed: false,
                shouldDim: false,
                isEndingSoon: false,
                msRemaining: 72 * 3600_000,
                totalWatchDrops: 2,
                collectedWatchDrops: 0,
                gameName: row.gameName
              },
              {
                onToggleFollow() {},
                onToggleIgnore() {}
              }
            );
          }
        }

        cloneCount = 0;
        const mountedStats = benchSync(
          (iter) => {
            if (iter === 0) {
              cloneCount = 0;
            }
            domParserMod.findCampaignRowElements(dom.window.document);
          },
          2,
          10
        );
        const mountedClonesPerPass = Math.round(cloneCount / 10);
        dom.window.Node.prototype.cloneNode = origCloneNode;

        results["W3a findRows clean (240)"] = {
          ...cleanStats,
          note: `clones=${cleanClonesPerPass}`
        };
        results["W3a findRows mounted (240)"] = {
          ...mountedStats,
          note: `clones=${mountedClonesPerPass}`
        };
      } finally {
        restoreGlobals();
        dom.window.close();
      }
    }

    // W3b: parseFallbackEndDate (1,000 strings)
    if (domParserMod?.parseFallbackEndDate) {
      const dateInputs = makeFallbackDateInputs(Math.max(100, Math.round(1000 * scale)));
      const refNow = Date.UTC(2026, 11, 20, 12, 0, 0);
      results["W3b parseFallbackEndDate (1000)"] = benchSync(
        () => {
          for (let i = 0; i < dateInputs.length; i += 1) {
            domParserMod.parseFallbackEndDate(dateInputs[i], refNow, {
              locale: "en-US"
            });
          }
        },
        3,
        15
      );
    }

    // W4: Storage & Badge IPC counts
    {
      harness.syncStore.clear();
      harness.localStore.clear();
      const seed300 = makeSyntheticPreferences(Math.max(30, Math.round(300 * scale)));
      await storageMod.replaceAllGamePreferences(seed300);

      const nowMs = Date.UTC(2026, 11, 25, 12, 0, 0);
      const campaigns = makeSyntheticCampaigns(120, seed300, nowMs);
      await storageMod.saveCampaignCache({
        fetchedAt: nowMs,
        source: "gql",
        authState: "authenticated",
        campaigns
      });

      const snap = harness.snapshotStores();
      const bgMod = loadModuleFresh(bundles.background);
      const gqlMock = makeStage2GqlFetchMock(40);
      globalThis.fetch = gqlMock.fetchImpl;

      let ipcSummary = "";
      const stats = await benchAsync(
        async (iter) => {
          harness.resetCounts();
          await storageMod.setGamePreference({
            ...seed300[seed300.length - 1],
            status: "ignored",
            updatedAt: nowMs + iter + 1
          });
          await storageMod.mergeGamePreferences(
            seed300.slice(0, 20).map((g, idx) => ({
              ...g,
              slug: `${g.slug}-m`,
              updatedAt: nowMs + iter + 100 + idx
            }))
          );
          if (bgMod?.runCampaignScan) {
            await bgMod.runCampaignScan();
          }
          if (iter === 0) {
            const totalSyncIpc =
              harness.counts.syncGet +
              harness.counts.syncSet +
              harness.counts.syncRemove;
            const totalIpc =
              totalSyncIpc +
              harness.counts.localGet +
              harness.counts.localSet +
              harness.counts.badgeText +
              harness.counts.badgeColor;
            ipcSummary = `sync=${harness.counts.syncGet}g/${harness.counts.syncSet}s/${harness.counts.syncRemove}r total=${totalIpc}`;
          }
        },
        1,
        5,
        async () => {
          harness.restoreStores(snap);
        }
      );

      results["W4 Storage+Badge IPC"] = {
        ...stats,
        note: ipcSummary
      };
    }

    // W5: twitchGql Stage-2 multi-batch (120 unexpanded active campaigns, 10ms simulated RTT)
    const gqlMod = loadModuleFresh(bundles.twitchGql);
    if (gqlMod?.fetchCampaignsWithDiagnostics) {
      const mock = makeStage2GqlFetchMock(Math.max(25, Math.round(120 * scale)), 10);
      let callsPerRun = 0;
      const stats = await benchAsync(
        async (iter) => {
          mock.resetFetchCalls();
          await gqlMod.fetchCampaignsWithDiagnostics("bench-token", mock.fetchImpl, {
            maxRetries: 0
          });
          if (iter === 0) {
            callsPerRun = mock.getFetchCalls();
          }
        },
        2,
        10
      );
      results["W5 twitchGql Stage-2 (120)"] = {
        ...stats,
        note: `fetches=${callsPerRun} rtt=10ms`
      };
    }

    // W6: Options search DOM filtering (450 games)
    {
      const optionsHtmlPath = path.join(sourceDir, "src/options/options.html");
      if (bundles.options && fs.existsSync(optionsHtmlPath)) {
        const html = fs.readFileSync(optionsHtmlPath, "utf8");
        const dom = new JSDOM(html, { url: "chrome-extension://bench/options.html" });
        const restoreGlobals = installDomGlobals(dom.window);
        const origSetInterval = dom.window.setInterval;
        const activeTimers = [];
        dom.window.setInterval = (...args) => {
          const id = origSetInterval(...args);
          activeTimers.push(id);
          return id;
        };

        try {
          harness.syncStore.clear();
          harness.localStore.clear();
          const prefs450 = makeSyntheticPreferences(Math.max(50, Math.round(450 * scale)));
          await storageMod.replaceAllGamePreferences(prefs450);

          loadModuleFresh(bundles.options);
          // Flush loadInitialState() promises
          await new Promise((resolve) => setTimeout(resolve, 20));

          const searchInput = dom.window.document.getElementById("game-search");
          const queries = ["synthetic game 01", "édition", "game 4", "zzznomatch", ""];

          if (searchInput) {
            results["W6 Options search DOM (450)"] = benchSync(
              (iter) => {
                searchInput.value = queries[iter % queries.length];
                searchInput.dispatchEvent(
                  new dom.window.Event("input", { bubbles: true })
                );
              },
              2,
              15
            );
          } else {
            results["W6 Options search DOM (450)"] = { skipped: "search input missing" };
          }
        } finally {
          for (const id of activeTimers) {
            dom.window.clearInterval(id);
          }
          dom.window.dispatchEvent(new dom.window.Event("pagehide"));
          restoreGlobals();
          dom.window.close();
        }
      } else {
        results["W6 Options search DOM (450)"] = { skipped: "options bundle unavailable" };
      }
    }
  } finally {
    delete globalThis.chrome;
    delete globalThis.fetch;
  }

  return { label, results };
}

function fmtMs(val) {
  return `${val.toFixed(2)}ms`;
}

function printComparisonTable(currentRun, baselineRun) {
  const keys = Array.from(
    new Set([
      ...Object.keys(currentRun.results),
      ...(baselineRun ? Object.keys(baselineRun.results) : [])
    ])
  );

  console.log("");
  console.log("=== Twitch Drop Tracker Benchmark ===");
  if (baselineRun) {
    console.log(`Baseline: ${baselineRun.label} | Current: ${currentRun.label}`);
  } else {
    console.log(`Current: ${currentRun.label}`);
  }
  console.log("");

  const header = baselineRun
    ? [
        "Workload".padEnd(32),
        "Base mean".padStart(11),
        "Base med".padStart(10),
        "Base p95".padStart(10),
        "Curr mean".padStart(11),
        "Curr med".padStart(10),
        "Curr p95".padStart(10),
        "Speedup".padStart(9),
        "Notes"
      ].join(" | ")
    : [
        "Workload".padEnd(32),
        "Curr mean".padStart(11),
        "Curr med".padStart(10),
        "Curr p95".padStart(10),
        "Notes"
      ].join(" | ");

  console.log(header);
  console.log("-".repeat(header.length));

  for (const key of keys) {
    const curr = currentRun.results[key];
    const base = baselineRun?.results[key];

    if (baselineRun) {
      if (!curr || curr.skipped || !base || base.skipped) {
        const note = curr?.skipped || base?.skipped || "N/A";
        console.log(
          [
            key.padEnd(32),
            "N/A".padStart(11),
            "N/A".padStart(10),
            "N/A".padStart(10),
            "N/A".padStart(11),
            "N/A".padStart(10),
            "N/A".padStart(10),
            "N/A".padStart(9),
            note
          ].join(" | ")
        );
        continue;
      }

      const speedup =
        curr.mean > 0 ? `${(base.mean / curr.mean).toFixed(2)}x` : "inf";
      const notes = [base.note ? `base(${base.note})` : "", curr.note ? `curr(${curr.note})` : ""]
        .filter(Boolean)
        .join(" ");
      console.log(
        [
          key.padEnd(32),
          fmtMs(base.mean).padStart(11),
          fmtMs(base.median).padStart(10),
          fmtMs(base.p95).padStart(10),
          fmtMs(curr.mean).padStart(11),
          fmtMs(curr.median).padStart(10),
          fmtMs(curr.p95).padStart(10),
          speedup.padStart(9),
          notes
        ].join(" | ")
      );
    } else {
      if (!curr || curr.skipped) {
        console.log(
          [
            key.padEnd(32),
            "N/A".padStart(11),
            "N/A".padStart(10),
            "N/A".padStart(10),
            curr?.skipped || "N/A"
          ].join(" | ")
        );
        continue;
      }
      console.log(
        [
          key.padEnd(32),
          fmtMs(curr.mean).padStart(11),
          fmtMs(curr.median).padStart(10),
          fmtMs(curr.p95).padStart(10),
          curr.note || ""
        ].join(" | ")
      );
    }
  }
  console.log("");
}

function prepareBaselineCheckout(baselineRef, worktreeDir) {
  try {
    execFileSync(
      "git",
      ["worktree", "add", "--detach", worktreeDir, baselineRef],
      { cwd: rootDir, stdio: "pipe" }
    );
    return { usedWorktree: true };
  } catch {
    // Fallback when .git/worktrees cannot be written (e.g. sandboxed CI/environments)
    fs.mkdirSync(worktreeDir, { recursive: true });
    const tarBuffer = execFileSync("git", ["archive", "--format=tar", baselineRef], {
      cwd: rootDir,
      maxBuffer: 64 * 1024 * 1024
    });
    execFileSync("tar", ["-xf", "-", "-C", worktreeDir], {
      input: tarBuffer,
      stdio: ["pipe", "pipe", "pipe"]
    });
    return { usedWorktree: false };
  }
}

async function main() {
  const { baselineRef, currentOnly, scale } = parseArgs(process.argv.slice(2));
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "tdt-bench-"));
  const worktreeDir = path.join(tmpRoot, "baseline-wt");
  let worktreeCreated = false;

  try {
    const currentRun = await runSuite(
      "workspace",
      rootDir,
      path.join(tmpRoot, "current-bundles"),
      scale
    );

    let baselineRun = null;
    if (!currentOnly) {
      const checkout = prepareBaselineCheckout(baselineRef, worktreeDir);
      worktreeCreated = checkout.usedWorktree;

      baselineRun = await runSuite(
        baselineRef,
        worktreeDir,
        path.join(tmpRoot, "baseline-bundles"),
        scale
      );
    }

    printComparisonTable(currentRun, baselineRun);
  } finally {
    if (worktreeCreated) {
      try {
        execFileSync(
          "git",
          ["worktree", "remove", "--force", worktreeDir],
          { cwd: rootDir, stdio: "pipe" }
        );
      } catch {
        // Fallback cleanup below
      }
    }
    fs.rmSync(tmpRoot, { recursive: true, force: true });
    if (worktreeCreated) {
      try {
        execFileSync("git", ["worktree", "prune"], { cwd: rootDir, stdio: "pipe" });
      } catch {
        // Ignore prune failures
      }
    }
  }
}

main().catch((err) => {
  console.error("[benchmark] Failed:", err);
  process.exitCode = 1;
});
