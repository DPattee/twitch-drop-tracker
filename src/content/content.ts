import { evaluateCampaign, isCampaignActive } from "../shared/campaignEvaluator";
import type { PageStatusResponse, RuntimeRequest } from "../shared/messages";
import {
  buildPreferenceIndex,
  matchGamePreference,
  matchGamePreferenceFromIndex,
  normalizeGameKey,
  type PreferenceIndex
} from "../shared/normalize";
import {
  formatStorageErrorMessage,
  getCampaignCache,
  getGamePreferences,
  getSettings,
  onStorageChanged,
  removeGamePreference,
  setGamePreference
} from "../shared/storage";
import type {
  CampaignCache,
  CampaignSnapshot,
  ExtensionSettings,
  GamePreference,
  GamePreferenceStatus
} from "../shared/types";
import {
  findCampaignRowElements,
  mountRowControls,
  pruneOrphanedControls,
  type ParsedCampaignRow
} from "./domParser";
import {
  applyTempOnlyFollowed,
  applyTempShowHidden,
  computeRowVisibility
} from "./rowVisibility";

const RECONCILE_DEBOUNCE_MS = 100;
const INITIAL_REFRESH_STALE_MS = 5 * 60 * 1000;
const FOCUS_PULSE_MS = 1800;
const TOAST_AUTO_HIDE_MS = 6000;
const ROUTE_POLL_INTERVAL_MS = 1000;
const DEEP_LINK_TTL_MS = 15_000;
const END_AT_PROXIMITY_MAX_MS = 24 * 60 * 60 * 1000;

interface NavigationLike extends EventTarget {
  addEventListener(
    type: "navigate" | "navigatesuccess" | string,
    listener: EventListenerOrEventListenerObject | null,
    options?: boolean | AddEventListenerOptions
  ): void;
  removeEventListener(
    type: "navigate" | "navigatesuccess" | string,
    listener: EventListenerOrEventListenerObject | null,
    options?: boolean | AddEventListenerOptions
  ): void;
}

export interface DeepLinkTarget {
  gameKey: string;
  campaignId?: string;
  expiresAt: number;
}

export interface CampaignSnapshotIndex {
  byGameId: Map<string, CampaignSnapshot[]>;
  byGameKey: Map<string, CampaignSnapshot[]>;
}

interface HydratedStorageSnapshot {
  settings: ExtensionSettings;
  prefs: Record<string, GamePreference>;
  cache: CampaignCache | null;
}

let tempShowHidden = false;
let tempOnlyFollowed = false;
let hiddenCount = 0;
let visibleCount = 0;
let followedCount = 0;
let nonFollowedCount = 0;
let hasTriggeredInitialRefresh = false;
let lastUrl = window.location.href;
let wasOnDropsCampaignsPage = false;
let pendingDeepLink: DeepLinkTarget | null = null;
let reconcileTimer: number | null = null;
let inFlightReconcile: Promise<void> | null = null;
let rerunRequested = false;
let rerunNeedsFreshStorage = false;
let hydratedSnapshot: HydratedStorageSnapshot | null = null;
let storageGeneration = 0;
let activePulseTimer: number | null = null;
let activePulseEl: HTMLElement | null = null;
let toastTimer: number | null = null;
let observerAttached = false;
let urlPollTimer: number | null = null;
let activeNavigation: NavigationLike | null = null;
let unsubscribeStorageChanged: (() => void) | null = null;
let isCleanedUp = false;

function invalidateHydratedSnapshot(): void {
  hydratedSnapshot = null;
  storageGeneration += 1;
}

export function isDropsCampaignsPage(): boolean {
  return window.location.pathname.startsWith("/drops/campaigns");
}

export function isObserverAttached(): boolean {
  return observerAttached;
}

function buildPageStatus(): PageStatusResponse {
  return {
    ok: true,
    url: window.location.href,
    pathname: window.location.pathname,
    isDropsCampaignsPage: isDropsCampaignsPage(),
    hiddenCount,
    visibleCount,
    followedCount,
    nonFollowedCount,
    tempShowHidden,
    tempOnlyFollowed
  };
}

export function extractDeepLinkTarget(
  hash: string
): { gameKey: string; campaignId?: string } | null {
  if (!hash) {
    return null;
  }
  const gameMatch = hash.match(/(?:^#|&)tdt-game=([^&]+)/);
  if (!gameMatch) {
    return null;
  }
  try {
    const decodedGame = decodeURIComponent(gameMatch[1]);
    const gameKey = normalizeGameKey(decodedGame);
    if (!gameKey) {
      return null;
    }

    let campaignId: string | undefined;
    const campaignMatch = hash.match(/(?:^#|&)tdt-campaign=([^&]+)/);
    if (campaignMatch) {
      try {
        const decodedCampaign = decodeURIComponent(campaignMatch[1]).trim();
        if (decodedCampaign) {
          campaignId = decodedCampaign;
        }
      } catch {
        // Ignore malformed campaignId param while preserving valid gameKey.
      }
    }

    return {
      gameKey,
      ...(campaignId ? { campaignId } : {})
    };
  } catch {
    return null;
  }
}

function dismissErrorToast(): void {
  if (toastTimer !== null) {
    window.clearTimeout(toastTimer);
    toastTimer = null;
  }
  document.querySelector(".tdt-toast")?.remove();
}

function showStorageErrorToast(message: string): void {
  dismissErrorToast();

  const container = document.body ?? document.documentElement;
  if (!container) {
    return;
  }

  const toast = document.createElement("div");
  toast.className = "tdt-root tdt-toast";
  toast.setAttribute("role", "alert");
  toast.setAttribute("aria-live", "assertive");

  const textEl = document.createElement("span");
  textEl.className = "tdt-toast-message";
  textEl.textContent = message;

  const closeBtn = document.createElement("button");
  closeBtn.type = "button";
  closeBtn.className = "tdt-toast-dismiss";
  closeBtn.setAttribute("aria-label", "Dismiss error");
  closeBtn.textContent = "×";
  closeBtn.addEventListener("click", () => {
    dismissErrorToast();
  });

  toast.appendChild(textEl);
  toast.appendChild(closeBtn);
  container.appendChild(toast);

  toastTimer = window.setTimeout(() => {
    dismissErrorToast();
  }, TOAST_AUTO_HIDE_MS);
}

export function clearDeepLinkHash(): void {
  const hash = window.location.hash;
  if (!hash || (!hash.includes("tdt-game=") && !hash.includes("tdt-campaign="))) {
    return;
  }
  try {
    window.history.replaceState(
      null,
      "",
      window.location.pathname + window.location.search
    );
    lastUrl = window.location.href;
  } catch {
    // Ignore history API restrictions if any.
  }
}

function queuePendingDeepLink(target: {
  gameKey: string;
  campaignId?: string;
}): void {
  pendingDeepLink = {
    gameKey: target.gameKey,
    ...(target.campaignId ? { campaignId: target.campaignId } : {}),
    expiresAt: Date.now() + DEEP_LINK_TTL_MS
  };
}

function resetPageState(): void {
  tempShowHidden = false;
  tempOnlyFollowed = false;
  hiddenCount = 0;
  visibleCount = 0;
  followedCount = 0;
  nonFollowedCount = 0;
  hasTriggeredInitialRefresh = false;
  pendingDeepLink = null;
  invalidateHydratedSnapshot();
  dismissErrorToast();
}

export function buildCampaignSnapshotIndex(
  campaigns: CampaignSnapshot[]
): CampaignSnapshotIndex {
  const byGameId = new Map<string, CampaignSnapshot[]>();
  const byGameKey = new Map<string, CampaignSnapshot[]>();

  for (let i = 0; i < campaigns.length; i += 1) {
    const campaign = campaigns[i];
    if (campaign.gameId) {
      let byIdList = byGameId.get(campaign.gameId);
      if (!byIdList) {
        byIdList = [];
        byGameId.set(campaign.gameId, byIdList);
      }
      byIdList.push(campaign);
    }

    const snapshotKey = campaign.gameKey || normalizeGameKey(campaign.gameName);
    if (snapshotKey) {
      let byKeyList = byGameKey.get(snapshotKey);
      if (!byKeyList) {
        byKeyList = [];
        byGameKey.set(snapshotKey, byKeyList);
      }
      byKeyList.push(campaign);
    }
  }

  return { byGameId, byGameKey };
}

export function matchSnapshotForRow(
  row: ParsedCampaignRow,
  pref: GamePreference | undefined,
  campaigns: CampaignSnapshot[],
  usedIds: Set<string>,
  nowMs: number = Date.now(),
  campaignIndex?: CampaignSnapshotIndex
): CampaignSnapshot | undefined {
  let candidates: CampaignSnapshot[];

  if (campaignIndex) {
    const idList = pref?.twitchGameId
      ? campaignIndex.byGameId.get(pref.twitchGameId)
      : undefined;
    const keyList = campaignIndex.byGameKey.get(row.gameKey);
    if (!idList && !keyList) {
      return undefined;
    }

    candidates = [];
    if (idList && keyList && idList !== keyList) {
      const seen = new Set<string>();
      for (let i = 0; i < idList.length; i += 1) {
        const c = idList[i];
        if (!usedIds.has(c.id)) {
          seen.add(c.id);
          candidates.push(c);
        }
      }
      for (let i = 0; i < keyList.length; i += 1) {
        const c = keyList[i];
        if (!usedIds.has(c.id) && !seen.has(c.id)) {
          candidates.push(c);
        }
      }
    } else {
      const list = idList ?? keyList!;
      for (let i = 0; i < list.length; i += 1) {
        const c = list[i];
        if (!usedIds.has(c.id)) {
          candidates.push(c);
        }
      }
    }
  } else {
    candidates = campaigns.filter((campaign) => {
      if (usedIds.has(campaign.id)) {
        return false;
      }
      if (pref?.twitchGameId && campaign.gameId === pref.twitchGameId) {
        return true;
      }
      const snapshotKey = campaign.gameKey || normalizeGameKey(campaign.gameName);
      return snapshotKey === row.gameKey;
    });
  }

  if (candidates.length === 0) {
    return undefined;
  }

  let selected: CampaignSnapshot | undefined;
  if (candidates.length > 1 && row.campaignName) {
    const targetCampaignKey = normalizeGameKey(row.campaignName);
    selected = candidates.find(
      (c) => normalizeGameKey(c.name) === targetCampaignKey
    );
    if (!selected) {
      selected = candidates.find((c) => {
        const key = normalizeGameKey(c.name);
        return (
          key.includes(targetCampaignKey) || targetCampaignKey.includes(key)
        );
      });
    }
  }

  if (!selected && candidates.length > 1 && row.fallbackEndAt) {
    const rowEndMs = Date.parse(row.fallbackEndAt);
    if (Number.isFinite(rowEndMs)) {
      let bestCandidate: CampaignSnapshot | undefined;
      let bestDelta = Number.POSITIVE_INFINITY;

      for (const candidate of candidates) {
        const candidateEndMs = Date.parse(candidate.endAt);
        if (!Number.isFinite(candidateEndMs)) {
          continue;
        }
        const delta = Math.abs(candidateEndMs - rowEndMs);
        if (delta > END_AT_PROXIMITY_MAX_MS) {
          continue;
        }
        if (
          delta < bestDelta ||
          (delta === bestDelta &&
            isCampaignActive(candidate, nowMs) &&
            (!bestCandidate || !isCampaignActive(bestCandidate, nowMs)))
        ) {
          bestDelta = delta;
          bestCandidate = candidate;
        }
      }

      selected = bestCandidate;
    }
  }

  if (!selected) {
    selected =
      candidates.find((c) => isCampaignActive(c, nowMs)) ?? candidates[0];
  }

  if (selected) {
    usedIds.add(selected.id);
  }
  return selected;
}

async function togglePreference(
  row: ParsedCampaignRow,
  targetStatus: GamePreferenceStatus,
  matched?: CampaignSnapshot
): Promise<void> {
  try {
    const prefs = await getGamePreferences();
    const existing = matchGamePreference(
      { id: matched?.gameId, name: row.gameName },
      prefs
    );

    let nextPrefs: Record<string, GamePreference>;
    if (existing?.status === targetStatus) {
      nextPrefs = await removeGamePreference(existing.key);
    } else {
      const key = existing?.key ?? row.gameKey;
      const entry: GamePreference = {
        key,
        displayName: row.gameName,
        status: targetStatus,
        twitchGameId: matched?.gameId ?? existing?.twitchGameId,
        slug: matched?.gameSlug ?? existing?.slug,
        updatedAt: Date.now()
      };
      nextPrefs = await setGamePreference(entry);
    }

    if (hydratedSnapshot) {
      hydratedSnapshot = { ...hydratedSnapshot, prefs: nextPrefs };
    }
  } catch (err) {
    invalidateHydratedSnapshot();
    showStorageErrorToast(formatStorageErrorMessage(err));
  } finally {
    await reconcilePage();
  }
}

function triggerPulse(rowEl: HTMLElement): void {
  if (!isDropsCampaignsPage() || isCleanedUp) {
    return;
  }
  if (activePulseTimer !== null) {
    window.clearTimeout(activePulseTimer);
    activePulseTimer = null;
  }
  if (activePulseEl && activePulseEl !== rowEl) {
    activePulseEl.classList.remove("tdt-focus-pulse");
  }

  rowEl.classList.remove("tdt-focus-pulse");
  // Force reflow so repeating the pulse restarts the keyframe animation.
  void rowEl.offsetWidth;
  rowEl.classList.add("tdt-focus-pulse");
  activePulseEl = rowEl;

  activePulseTimer = window.setTimeout(() => {
    rowEl.classList.remove("tdt-focus-pulse");
    if (activePulseEl === rowEl) {
      activePulseEl = null;
    }
    activePulseTimer = null;
  }, FOCUS_PULSE_MS);
}

function escapeCssAttrValue(value: string): string {
  if (typeof CSS !== "undefined" && typeof CSS.escape === "function") {
    return CSS.escape(value);
  }
  return value.replace(/["\\]/g, "\\$&");
}

function findRowElementForScroll(
  gameKey: string,
  campaignId?: string
): HTMLElement | null {
  if (campaignId) {
    const byId = document.querySelector<HTMLElement>(
      `[data-tdt-campaign-id="${escapeCssAttrValue(campaignId)}"]`
    );
    if (byId) {
      return byId;
    }
  }

  const normalized = normalizeGameKey(gameKey);
  if (!normalized) {
    return null;
  }

  const byKey = document.querySelector<HTMLElement>(
    `[data-tdt-game-key="${escapeCssAttrValue(normalized)}"]`
  );
  if (byKey) {
    return byKey;
  }

  const rows = findCampaignRowElements(document);
  return rows.find((row) => row.gameKey === normalized)?.rowEl ?? null;
}

export async function scrollToGame(
  gameKey: string,
  campaignId?: string
): Promise<boolean> {
  if (!isDropsCampaignsPage() || isCleanedUp) {
    return false;
  }

  let rowEl = findRowElementForScroll(gameKey, campaignId);
  if (!rowEl) {
    await reconcilePage();
    if (!isDropsCampaignsPage() || isCleanedUp) {
      return false;
    }
    rowEl = findRowElementForScroll(gameKey, campaignId);
  }
  if (!rowEl) {
    return false;
  }

  if (rowEl.classList.contains("tdt-hidden-row")) {
    if (tempOnlyFollowed) {
      tempOnlyFollowed = false;
      await reconcilePage();
      if (!isDropsCampaignsPage() || isCleanedUp) {
        return false;
      }
      rowEl = findRowElementForScroll(gameKey, campaignId);
      if (!rowEl) {
        return false;
      }
    }
    if (rowEl.classList.contains("tdt-hidden-row")) {
      tempShowHidden = true;
      await reconcilePage();
      if (!isDropsCampaignsPage() || isCleanedUp) {
        return false;
      }
      rowEl = findRowElementForScroll(gameKey, campaignId);
      if (!rowEl) {
        return false;
      }
    }
  }

  if (!isDropsCampaignsPage() || isCleanedUp) {
    return false;
  }

  rowEl.scrollIntoView?.({ behavior: "smooth", block: "center" });
  triggerPulse(rowEl);
  clearDeepLinkHash();
  return true;
}

export interface RowDisplayStateInput {
  row: ParsedCampaignRow;
  matched?: CampaignSnapshot;
  pref?: GamePreference;
  prefs: Record<string, GamePreference>;
  nowMs: number;
  prefIndex?: PreferenceIndex;
}

export interface RowDisplayState {
  preference: GamePreferenceStatus | "neutral";
  totalWatchDrops: number;
  collectedWatchDrops: number;
  unclaimedEarnedWatchDrops: number;
  ignoredSubDropCount: number;
  allCollected: boolean;
  shouldDim: boolean;
  isEndingSoon: boolean;
  isDropStatusUnknown: boolean;
  msRemaining: number;
  shouldGlowFollowed: boolean;
  shouldGlowExpiring: boolean;
}

function parseEndAtMs(endAt: string | undefined, nowMs: number): number | null {
  if (!endAt) {
    return null;
  }
  const parsedEnd = Date.parse(endAt);
  return Number.isFinite(parsedEnd) ? parsedEnd - nowMs : null;
}

export function evaluateRowDisplayState(
  input: RowDisplayStateInput
): RowDisplayState {
  const { row, matched, pref, prefs, nowMs, prefIndex } = input;
  const detailsUnavailable = Boolean(
    matched && (matched as { detailsUnavailable?: boolean }).detailsUnavailable
  );

  if (matched && !detailsUnavailable) {
    const evaluated = evaluateCampaign(matched, prefs, nowMs, prefIndex);
    return {
      preference: evaluated.preference,
      totalWatchDrops: evaluated.totalWatchDrops,
      collectedWatchDrops: evaluated.collectedWatchDrops,
      unclaimedEarnedWatchDrops: evaluated.unclaimedEarnedWatchDrops,
      ignoredSubDropCount: matched.ignoredSubDropCount,
      allCollected: evaluated.allCollected,
      shouldDim: evaluated.shouldDim,
      isEndingSoon: evaluated.isEndingSoon,
      isDropStatusUnknown: false,
      msRemaining: evaluated.msRemaining,
      shouldGlowFollowed: evaluated.shouldGlowFollowed,
      shouldGlowExpiring: evaluated.shouldGlowExpiring
    };
  }

  const resolvedPref =
    pref ??
    (prefIndex
      ? matchGamePreferenceFromIndex(
          { id: matched?.gameId, name: row.gameName },
          prefIndex
        )
      : matchGamePreference({ id: matched?.gameId, name: row.gameName }, prefs));
  const preference = resolvedPref?.status ?? "neutral";
  const msRemaining =
    parseEndAtMs(matched?.endAt, nowMs) ??
    parseEndAtMs(row.fallbackEndAt, nowMs) ??
    0;

  return {
    preference,
    totalWatchDrops: 0,
    collectedWatchDrops: 0,
    unclaimedEarnedWatchDrops: 0,
    ignoredSubDropCount: 0,
    allCollected: false,
    shouldDim: false,
    isEndingSoon: false,
    isDropStatusUnknown: true,
    msRemaining,
    shouldGlowFollowed: false,
    shouldGlowExpiring: false
  };
}

async function runReconcileLoop(
  initialUseHydratedSnapshot: boolean
): Promise<DeepLinkTarget | null> {
  let deepLinkToScroll: DeepLinkTarget | null = null;
  let allowHydratedSnapshot = initialUseHydratedSnapshot;
  do {
    rerunRequested = false;
    const forceFresh = rerunNeedsFreshStorage;
    rerunNeedsFreshStorage = false;
    const canReuseHydrated =
      allowHydratedSnapshot && !forceFresh && hydratedSnapshot !== null;
    allowHydratedSnapshot = true;

    if (!isDropsCampaignsPage() || isCleanedUp) {
      detachObserver();
      resetPageState();
      wasOnDropsCampaignsPage = false;
      continue;
    }

    if (!wasOnDropsCampaignsPage) {
      wasOnDropsCampaignsPage = true;
      const target = extractDeepLinkTarget(window.location.hash);
      if (target) {
        queuePendingDeepLink(target);
      }
    }

    let settings: ExtensionSettings;
    let prefs: Record<string, GamePreference>;
    let cache: CampaignCache | null;

    if (canReuseHydrated && hydratedSnapshot) {
      ({ settings, prefs, cache } = hydratedSnapshot);
    } else {
      const readGen = storageGeneration;
      [settings, prefs, cache] = await Promise.all([
        getSettings(),
        getGamePreferences(),
        getCampaignCache()
      ]);

      if (!isDropsCampaignsPage() || isCleanedUp) {
        detachObserver();
        resetPageState();
        wasOnDropsCampaignsPage = false;
        continue;
      }

      if (storageGeneration === readGen) {
        hydratedSnapshot = { settings, prefs, cache };
      }
    }

    // Non-blocking refresh if cache is absent or older than 5 minutes.
    if (!hasTriggeredInitialRefresh) {
      hasTriggeredInitialRefresh = true;
      const isStale =
        !cache || Date.now() - cache.fetchedAt > INITIAL_REFRESH_STALE_MS;
      if (isStale) {
        void chrome.runtime
          .sendMessage({ type: "REFRESH_CAMPAIGNS" } satisfies RuntimeRequest)
          .catch(() => {
            // Ignore if service worker isn't ready yet.
          });
      }
    }

    const rows = findCampaignRowElements(document);
    const campaigns = cache?.campaigns ?? [];
    const prefIndex = buildPreferenceIndex(prefs);
    const campaignIndex = buildCampaignSnapshotIndex(campaigns);
    const usedSnapshotIds = new Set<string>();
    const activeControls = new Set<HTMLElement>();
    const nowMs = Date.now();

    let nextHiddenCount = 0;
    let nextVisibleCount = 0;
    let nextFollowedCount = 0;
    let nextNonFollowedCount = 0;

    for (const row of rows) {
      const pref = matchGamePreferenceFromIndex(
        { name: row.gameName },
        prefIndex
      );
      const matched = matchSnapshotForRow(
        row,
        pref,
        campaigns,
        usedSnapshotIds,
        nowMs,
        campaignIndex
      );

      row.rowEl.setAttribute("data-tdt-game-key", row.gameKey);
      if (matched) {
        row.rowEl.setAttribute("data-tdt-campaign-id", matched.id);
      } else {
        row.rowEl.removeAttribute("data-tdt-campaign-id");
      }

      const {
        preference,
        totalWatchDrops,
        collectedWatchDrops,
        unclaimedEarnedWatchDrops,
        ignoredSubDropCount,
        allCollected,
        shouldDim,
        isEndingSoon,
        isDropStatusUnknown,
        msRemaining,
        shouldGlowFollowed,
        shouldGlowExpiring
      } = evaluateRowDisplayState({
        row,
        matched,
        pref,
        prefs,
        nowMs,
        prefIndex
      });

      const visibility = computeRowVisibility({
        preference,
        enableFiltering: settings.enableFiltering,
        tempShowHidden,
        tempOnlyFollowed
      });

      if (visibility.isIgnoredHidden) {
        nextHiddenCount += 1;
      }
      if (preference === "followed") {
        nextFollowedCount += 1;
      } else {
        nextNonFollowedCount += 1;
      }
      if (!visibility.isHidden) {
        nextVisibleCount += 1;
      }

      if (visibility.isHidden) {
        row.rowEl.classList.add("tdt-hidden-row");
        row.rowEl.classList.remove(
          "tdt-temp-revealed",
          "tdt-dimmed",
          "tdt-glow-expiring"
        );
        row.titleEl.classList.remove("tdt-glow-followed");
      } else if (visibility.isTempRevealed) {
        row.rowEl.classList.add("tdt-temp-revealed");
        row.rowEl.classList.remove(
          "tdt-hidden-row",
          "tdt-dimmed",
          "tdt-glow-expiring"
        );
        row.titleEl.classList.remove("tdt-glow-followed");
      } else {
        row.rowEl.classList.remove("tdt-hidden-row", "tdt-temp-revealed");

        if (shouldDim) {
          row.rowEl.classList.add("tdt-dimmed");
          row.rowEl.classList.remove("tdt-glow-expiring");
          row.titleEl.classList.remove("tdt-glow-followed");
        } else {
          row.rowEl.classList.remove("tdt-dimmed");
          row.titleEl.classList.toggle("tdt-glow-followed", shouldGlowFollowed);
          row.rowEl.classList.toggle("tdt-glow-expiring", shouldGlowExpiring);
        }
      }

      const controlsEl = mountRowControls(
        row,
        {
          preference,
          isTempRevealed: visibility.isTempRevealed,
          shouldDim,
          allCollected,
          unclaimedEarnedWatchDrops,
          ignoredSubDropCount,
          isEndingSoon,
          isDropStatusUnknown,
          msRemaining,
          totalWatchDrops,
          collectedWatchDrops,
          gameName: row.gameName
        },
        {
          onToggleFollow: () => {
            void togglePreference(row, "followed", matched);
          },
          onToggleIgnore: () => {
            void togglePreference(row, "ignored", matched);
          }
        }
      );
      activeControls.add(controlsEl);
      if (!row.rowEl.contains(controlsEl)) {
        controlsEl.classList.toggle("tdt-hidden-row", visibility.isHidden);
        controlsEl.classList.toggle(
          "tdt-temp-revealed",
          visibility.isTempRevealed
        );
        controlsEl.classList.toggle(
          "tdt-dimmed",
          !visibility.isHidden && !visibility.isTempRevealed && shouldDim
        );
      } else {
        controlsEl.classList.remove(
          "tdt-hidden-row",
          "tdt-temp-revealed",
          "tdt-dimmed"
        );
      }
    }

    pruneOrphanedControls(activeControls, document);

    hiddenCount = nextHiddenCount;
    visibleCount = nextVisibleCount;
    followedCount = nextFollowedCount;
    nonFollowedCount = nextNonFollowedCount;

    if (pendingDeepLink) {
      if (Date.now() > pendingDeepLink.expiresAt) {
        pendingDeepLink = null;
      } else if (rows.length > 0) {
        const found = findRowElementForScroll(
          pendingDeepLink.gameKey,
          pendingDeepLink.campaignId
        );
        if (found) {
          deepLinkToScroll = pendingDeepLink;
          pendingDeepLink = null;
        }
      }
    }
  } while (rerunRequested);

  return deepLinkToScroll;
}

async function executeReconcile(useHydratedSnapshot: boolean): Promise<void> {
  if (isCleanedUp) {
    return;
  }
  if (inFlightReconcile) {
    rerunRequested = true;
    if (!useHydratedSnapshot) {
      rerunNeedsFreshStorage = true;
      invalidateHydratedSnapshot();
    }
    return inFlightReconcile;
  }

  const result: { target: DeepLinkTarget | null } = { target: null };
  const runPromise = (async () => {
    result.target = await runReconcileLoop(useHydratedSnapshot);
  })();
  inFlightReconcile = runPromise;
  try {
    await runPromise;
  } finally {
    if (inFlightReconcile === runPromise) {
      inFlightReconcile = null;
    }
  }

  if (result.target && !isCleanedUp && isDropsCampaignsPage()) {
    await scrollToGame(result.target.gameKey, result.target.campaignId);
  }
}

export async function reconcilePage(): Promise<void> {
  return executeReconcile(false);
}

function scheduleReconcile(): void {
  if (isCleanedUp || !isDropsCampaignsPage()) {
    return;
  }
  if (reconcileTimer !== null) {
    window.clearTimeout(reconcileTimer);
  }
  reconcileTimer = window.setTimeout(() => {
    reconcileTimer = null;
    void executeReconcile(true);
  }, RECONCILE_DEBOUNCE_MS);
}

function getWindowNavigation(): NavigationLike | null {
  if (typeof window === "undefined" || !("navigation" in window)) {
    return null;
  }
  const nav = (window as Window & { navigation?: unknown }).navigation;
  if (
    nav &&
    typeof nav === "object" &&
    typeof (nav as Partial<NavigationLike>).addEventListener === "function" &&
    typeof (nav as Partial<NavigationLike>).removeEventListener === "function"
  ) {
    return nav as NavigationLike;
  }
  return null;
}

export function attachObserver(): boolean {
  if (isCleanedUp || !isDropsCampaignsPage()) {
    return false;
  }
  if (observerAttached) {
    return true;
  }
  const target = document.body ?? document.documentElement;
  if (!target) {
    return false;
  }
  observer.observe(target, {
    childList: true,
    subtree: true
  });
  observerAttached = true;
  return true;
}

export function detachObserver(): void {
  if (observerAttached) {
    observer.disconnect();
    observerAttached = false;
  }
  if (reconcileTimer !== null) {
    window.clearTimeout(reconcileTimer);
    reconcileTimer = null;
  }
  if (activePulseTimer !== null) {
    window.clearTimeout(activePulseTimer);
    activePulseTimer = null;
  }
  if (activePulseEl) {
    activePulseEl.classList.remove("tdt-focus-pulse");
    activePulseEl = null;
  }
  rerunRequested = false;
  rerunNeedsFreshStorage = false;
}

function isNodeInsideExtensionUi(node: Node): boolean {
  const el = node instanceof Element ? node : node.parentElement;
  if (!el) {
    return false;
  }
  return Boolean(el.closest(".tdt-root, .tdt-row-controls"));
}

function isExtensionOnlyMutation(mutations: MutationRecord[]): boolean {
  for (const mutation of mutations) {
    if (isNodeInsideExtensionUi(mutation.target)) {
      continue;
    }

    const addedCount = mutation.addedNodes.length;
    const removedCount = mutation.removedNodes.length;
    if (addedCount === 0 && removedCount === 0) {
      return false;
    }

    for (let i = 0; i < addedCount; i += 1) {
      if (!isNodeInsideExtensionUi(mutation.addedNodes[i])) {
        return false;
      }
    }
    for (let i = 0; i < removedCount; i += 1) {
      if (!isNodeInsideExtensionUi(mutation.removedNodes[i])) {
        return false;
      }
    }
  }
  return true;
}

export function handleRouteChange(): void {
  if (isCleanedUp) {
    return;
  }
  const currentUrl = window.location.href;
  if (currentUrl === lastUrl) {
    return;
  }
  lastUrl = currentUrl;

  if (!isDropsCampaignsPage()) {
    detachObserver();
    resetPageState();
    wasOnDropsCampaignsPage = false;
    return;
  }

  const target = extractDeepLinkTarget(window.location.hash);
  if (target) {
    queuePendingDeepLink(target);
  }
  attachObserver();
  void reconcilePage();
}

function handleHashChange(): void {
  if (isCleanedUp) {
    return;
  }
  const prevUrl = lastUrl;
  handleRouteChange();
  if (prevUrl === window.location.href && isDropsCampaignsPage()) {
    const target = extractDeepLinkTarget(window.location.hash);
    if (target) {
      queuePendingDeepLink(target);
      scheduleReconcile();
    }
  }
}

function handleRuntimeMessage(
  message: RuntimeRequest,
  _sender: chrome.runtime.MessageSender,
  sendResponse: (response?: unknown) => void
): boolean {
  if (!message || typeof message !== "object") {
    return false;
  }

  switch (message.type) {
    case "GET_PAGE_STATUS": {
      sendResponse(buildPageStatus());
      return false;
    }
    case "SET_TEMP_SHOW_HIDDEN": {
      const next = applyTempShowHidden(
        { tempShowHidden, tempOnlyFollowed },
        Boolean(message.enabled)
      );
      tempShowHidden = next.tempShowHidden;
      tempOnlyFollowed = next.tempOnlyFollowed;
      void reconcilePage().then(() => {
        sendResponse(buildPageStatus());
      });
      return true;
    }
    case "SET_TEMP_ONLY_FOLLOWED": {
      const next = applyTempOnlyFollowed(
        { tempShowHidden, tempOnlyFollowed },
        Boolean(message.enabled)
      );
      tempShowHidden = next.tempShowHidden;
      tempOnlyFollowed = next.tempOnlyFollowed;
      void reconcilePage().then(() => {
        sendResponse(buildPageStatus());
      });
      return true;
    }
    case "SCROLL_TO_GAME": {
      void scrollToGame(message.gameKey, message.campaignId).then((found) => {
        let queued = false;
        if (!found) {
          const normalizedKey = normalizeGameKey(message.gameKey);
          if (normalizedKey) {
            queuePendingDeepLink({
              gameKey: normalizedKey,
              ...(message.campaignId ? { campaignId: message.campaignId } : {})
            });
            scheduleReconcile();
            queued = true;
          }
        }
        sendResponse({ ok: true, found, queued });
      });
      return true;
    }
    case "CAMPAIGN_DATA_UPDATED": {
      invalidateHydratedSnapshot();
      if (isDropsCampaignsPage()) {
        if (inFlightReconcile) {
          rerunNeedsFreshStorage = true;
        }
        scheduleReconcile();
      }
      sendResponse({ ok: true });
      return false;
    }
    default:
      return false;
  }
}

chrome.runtime.onMessage.addListener(handleRuntimeMessage);

unsubscribeStorageChanged = onStorageChanged((_changes, areaName) => {
  if (areaName !== "sync" && areaName !== "local") {
    return;
  }
  invalidateHydratedSnapshot();
  if (!isDropsCampaignsPage()) {
    return;
  }
  if (inFlightReconcile) {
    rerunNeedsFreshStorage = true;
  }
  scheduleReconcile();
});

const observer = new MutationObserver((mutations) => {
  if (isExtensionOnlyMutation(mutations)) {
    return;
  }
  handleRouteChange();
  if (isDropsCampaignsPage()) {
    scheduleReconcile();
  }
});

export function cleanupContentScript(): void {
  if (isCleanedUp) {
    return;
  }
  isCleanedUp = true;
  detachObserver();
  resetPageState();
  wasOnDropsCampaignsPage = false;

  if (urlPollTimer !== null) {
    window.clearInterval(urlPollTimer);
    urlPollTimer = null;
  }
  if (activeNavigation) {
    activeNavigation.removeEventListener("navigatesuccess", handleRouteChange);
    activeNavigation.removeEventListener("navigate", handleRouteChange);
    activeNavigation = null;
  }
  window.removeEventListener("popstate", handleRouteChange);
  window.removeEventListener("hashchange", handleHashChange);
  window.removeEventListener("pagehide", cleanupContentScript);

  if (unsubscribeStorageChanged) {
    unsubscribeStorageChanged();
    unsubscribeStorageChanged = null;
  }
  if (
    typeof chrome !== "undefined" &&
    chrome.runtime?.onMessage?.removeListener
  ) {
    chrome.runtime.onMessage.removeListener(handleRuntimeMessage);
  }
}

function initRouteTracking(): void {
  activeNavigation = getWindowNavigation();
  if (activeNavigation) {
    activeNavigation.addEventListener("navigatesuccess", handleRouteChange);
    activeNavigation.addEventListener("navigate", handleRouteChange);
  } else {
    urlPollTimer = window.setInterval(() => {
      if (window.location.href !== lastUrl) {
        handleRouteChange();
      }
    }, ROUTE_POLL_INTERVAL_MS);
  }

  window.addEventListener("popstate", handleRouteChange);
  window.addEventListener("hashchange", handleHashChange);
  window.addEventListener("pagehide", cleanupContentScript);
}

initRouteTracking();

if (isDropsCampaignsPage()) {
  const target = extractDeepLinkTarget(window.location.hash);
  if (target) {
    queuePendingDeepLink(target);
  }
  attachObserver();
  void reconcilePage();
}
