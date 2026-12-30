import { isCampaignActive } from "../shared/campaignEvaluator";
import type { RefreshCampaignsResponse } from "../shared/messages";
import {
  buildPreferenceIndex,
  formatRelativeTime,
  matchGamePreference,
  matchGamePreferenceFromIndex,
  normalizeGameKey
} from "../shared/normalize";
import {
  GAMES_META_KEY,
  GAMES_SHARD_PREFIX,
  LEGACY_SETTINGS_KEYS,
  SETTINGS_KEY,
  dedupePreferencesByTwitchGameId,
  formatStorageErrorMessage,
  getCampaignCache,
  getCampaignCacheKey,
  getGamePreferences,
  getSettings,
  mergeGamePreferences,
  normalizeScanInterval,
  onStorageChanged,
  removeGamePreference,
  replaceAllGamePreferences,
  resetSettings,
  saveSettings,
  setGamePreference
} from "../shared/storage";
import type {
  BackupPayload,
  CampaignCache,
  ExtensionSettings,
  GamePreference,
  GamePreferenceStatus
} from "../shared/types";

type FeedbackKind = "neutral" | "success" | "error";

const SAVE_INDICATOR_MS = 2000;
const FEEDBACK_MS = 4500;

// DOM references
const saveIndicator = document.getElementById("save-indicator") as HTMLSpanElement | null;
const enableFilteringInput = document.getElementById(
  "enable-filtering"
) as HTMLInputElement | null;
const enableNotificationsInput = document.getElementById(
  "enable-notifications"
) as HTMLInputElement | null;
const scanIntervalSelect = document.getElementById(
  "scan-interval"
) as HTMLSelectElement | null;
const settingsFeedback = document.getElementById(
  "settings-feedback"
) as HTMLParagraphElement | null;

const gameSearchInput = document.getElementById("game-search") as HTMLInputElement | null;
const addGameForm = document.getElementById("add-game-form") as HTMLFormElement | null;
const addGameInput = document.getElementById("add-game-input") as HTMLInputElement | null;
const addIgnoredBtn = document.getElementById("add-ignored-btn") as HTMLButtonElement | null;
const addGameFeedback = document.getElementById(
  "add-game-feedback"
) as HTMLParagraphElement | null;

const undoBanner = document.getElementById("undo-banner") as HTMLDivElement | null;
const undoText = document.getElementById("undo-text") as HTMLSpanElement | null;
const undoBtn = document.getElementById("undo-btn") as HTMLButtonElement | null;
const undoDismissBtn = document.getElementById(
  "undo-dismiss-btn"
) as HTMLButtonElement | null;

const followedCount = document.getElementById("followed-count") as HTMLSpanElement | null;
const ignoredCount = document.getElementById("ignored-count") as HTMLSpanElement | null;
const followedList = document.getElementById("followed-list") as HTMLDivElement | null;
const ignoredList = document.getElementById("ignored-list") as HTMLDivElement | null;
const cacheStatusText = document.getElementById(
  "cache-status-text"
) as HTMLSpanElement | null;
const refreshCampaignsBtn = document.getElementById(
  "refresh-campaigns-btn"
) as HTMLButtonElement | null;

const exportBtn = document.getElementById("export-btn") as HTMLButtonElement | null;
const importBtn = document.getElementById("import-btn") as HTMLButtonElement | null;
const importInput = document.getElementById("import-input") as HTMLInputElement | null;
const resetSettingsBtn = document.getElementById(
  "reset-settings-btn"
) as HTMLButtonElement | null;
const clearGamesBtn = document.getElementById("clear-games-btn") as HTMLButtonElement | null;
const clearConfirmBox = document.getElementById(
  "clear-confirm-box"
) as HTMLDivElement | null;
const clearConfirmBtn = document.getElementById(
  "clear-confirm-btn"
) as HTMLButtonElement | null;
const clearCancelBtn = document.getElementById(
  "clear-cancel-btn"
) as HTMLButtonElement | null;
const backupFeedback = document.getElementById(
  "backup-feedback"
) as HTMLParagraphElement | null;

interface UndoStep {
  label: string;
  entries: GamePreference[];
}

interface SearchIndexEntry {
  entry: GamePreference;
  rawDisplayName: string;
  rawKey: string;
  lowerDisplayName: string;
  normalizedDisplayName: string;
}

interface IndexedGameRow extends SearchIndexEntry {
  isActive: boolean;
  rowEl: HTMLDivElement | null;
}

interface CachedSearchArray {
  items: SearchIndexEntry[];
}

const searchArrayCache = new WeakMap<readonly GamePreference[], CachedSearchArray>();

// In-memory UI state
let currentSettings: ExtensionSettings = {
  enableFiltering: true,
  enableNotifications: false,
  scanIntervalMinutes: 30
};
let gamePrefs: Record<string, GamePreference> = {};
let campaignCache: CampaignCache | null = null;
let activeFollowedKeys = new Set<string>();
let indexedFollowed: IndexedGameRow[] = [];
let indexedIgnored: IndexedGameRow[] = [];

const undoStack: UndoStep[] = [];
const pendingGameOps = new Set<string>();
let isUndoing = false;
let isClearing = false;
let isRefreshingCampaigns = false;
let isDisposed = false;
let transientCacheError: string | null = null;

// Monotonic sequence guards prevent stale async reads from clobbering newer state
let settingsSeq = 0;
let prefsSeq = 0;
let cacheSeq = 0;

let saveIndicatorTimer: ReturnType<typeof setTimeout> | null = null;
let settingsFeedbackTimer: ReturnType<typeof setTimeout> | null = null;
let addFeedbackTimer: ReturnType<typeof setTimeout> | null = null;
let backupFeedbackTimer: ReturnType<typeof setTimeout> | null = null;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function createSearchIndexEntry(entry: GamePreference): SearchIndexEntry {
  return {
    entry,
    rawDisplayName: entry.displayName,
    rawKey: entry.key,
    lowerDisplayName: entry.displayName.toLowerCase(),
    normalizedDisplayName: normalizeGameKey(entry.displayName)
  };
}

function matchesIndexedSearch(
  item: SearchIndexEntry,
  rawQuery: string,
  normalizedQuery: string
): boolean {
  if (!rawQuery) {
    return true;
  }
  if (
    item.lowerDisplayName.includes(rawQuery) ||
    item.rawKey.includes(rawQuery)
  ) {
    return true;
  }
  if (normalizedQuery.length > 0) {
    if (
      item.normalizedDisplayName.includes(normalizedQuery) ||
      item.rawKey.includes(normalizedQuery)
    ) {
      return true;
    }
  }
  return false;
}

function getSearchIndexForArray(
  entries: readonly GamePreference[]
): SearchIndexEntry[] {
  const cached = searchArrayCache.get(entries);
  if (cached && cached.items.length === entries.length) {
    let same = true;
    for (let i = 0; i < entries.length; i += 1) {
      const item = cached.items[i];
      const entry = entries[i];
      if (
        item.entry !== entry ||
        item.rawDisplayName !== entry.displayName ||
        item.rawKey !== entry.key
      ) {
        same = false;
        break;
      }
    }
    if (same) {
      return cached.items;
    }
  }

  const items: SearchIndexEntry[] = new Array(entries.length);
  for (let i = 0; i < entries.length; i += 1) {
    items[i] = createSearchIndexEntry(entries[i]);
  }
  searchArrayCache.set(entries, { items });
  return items;
}

/**
 * Filters a preference array against a search query using pre-indexed
 * normalized search keys cached per array reference.
 */
export function filterGamePreferences(
  entries: readonly GamePreference[],
  query: string
): GamePreference[] {
  const rawQuery = query.trim().toLowerCase();
  if (!rawQuery) {
    return entries.slice();
  }
  const normalizedQuery = normalizeGameKey(rawQuery);
  const indexed = getSearchIndexForArray(entries);
  const result: GamePreference[] = [];
  for (let i = 0; i < indexed.length; i += 1) {
    const item = indexed[i];
    if (matchesIndexedSearch(item, rawQuery, normalizedQuery)) {
      result.push(item.entry);
    }
  }
  return result;
}

function flashSaveIndicator(): void {
  if (!saveIndicator || isDisposed) {
    return;
  }
  saveIndicator.hidden = false;
  if (saveIndicatorTimer) {
    clearTimeout(saveIndicatorTimer);
  }
  saveIndicatorTimer = setTimeout(() => {
    saveIndicatorTimer = null;
    if (saveIndicator) {
      saveIndicator.hidden = true;
    }
  }, SAVE_INDICATOR_MS);
}

function setFeedback(
  el: HTMLParagraphElement | null,
  message: string,
  kind: FeedbackKind,
  timerSlot: "settings" | "add" | "backup"
): void {
  if (!el) {
    return;
  }
  const existingTimer =
    timerSlot === "settings"
      ? settingsFeedbackTimer
      : timerSlot === "add"
        ? addFeedbackTimer
        : backupFeedbackTimer;
  if (existingTimer) {
    clearTimeout(existingTimer);
  }

  el.textContent = message;
  el.classList.remove("is-success", "is-error");
  if (kind === "success") {
    el.classList.add("is-success");
  } else if (kind === "error") {
    el.classList.add("is-error");
  }
  el.hidden = message.length === 0;

  if (message.length > 0 && kind !== "error" && !isDisposed) {
    const nextTimer = setTimeout(() => {
      el.hidden = true;
      el.textContent = "";
      el.classList.remove("is-success", "is-error");
      if (timerSlot === "settings") {
        settingsFeedbackTimer = null;
      } else if (timerSlot === "add") {
        addFeedbackTimer = null;
      } else {
        backupFeedbackTimer = null;
      }
    }, FEEDBACK_MS);
    if (timerSlot === "settings") {
      settingsFeedbackTimer = nextTimer;
    } else if (timerSlot === "add") {
      addFeedbackTimer = nextTimer;
    } else {
      backupFeedbackTimer = nextTimer;
    }
  } else if (timerSlot === "settings") {
    settingsFeedbackTimer = null;
  } else if (timerSlot === "add") {
    addFeedbackTimer = null;
  } else {
    backupFeedbackTimer = null;
  }
}

function applySettingsToForm(settings: ExtensionSettings): void {
  const normalizedInterval = normalizeScanInterval(settings.scanIntervalMinutes);
  currentSettings = {
    ...settings,
    scanIntervalMinutes: normalizedInterval
  };
  if (enableFilteringInput) {
    enableFilteringInput.checked = currentSettings.enableFiltering;
  }
  if (enableNotificationsInput) {
    enableNotificationsInput.checked = currentSettings.enableNotifications;
  }
  if (scanIntervalSelect) {
    scanIntervalSelect.value = String(normalizedInterval);
  }
}

function computeActiveFollowedKeys(
  prefs: Record<string, GamePreference>,
  cache: CampaignCache | null,
  nowMs: number = Date.now()
): Set<string> {
  const activeKeys = new Set<string>();
  if (!cache || !Array.isArray(cache.campaigns)) {
    return activeKeys;
  }

  const prefIndex = buildPreferenceIndex(prefs);
  const activeGameIds = new Set<string>();
  const activeNormalizedNames = new Set<string>();

  for (const camp of cache.campaigns) {
    if (!isCampaignActive(camp, nowMs)) {
      continue;
    }
    if (camp.gameId) {
      activeGameIds.add(camp.gameId);
    }
    const normalizedName = normalizeGameKey(camp.gameName) || camp.gameKey;
    if (normalizedName) {
      activeNormalizedNames.add(normalizedName);
    }

    const matched = matchGamePreferenceFromIndex(
      { id: camp.gameId || undefined, name: camp.gameName || camp.gameKey },
      prefIndex
    );
    if (matched && matched.status === "followed") {
      activeKeys.add(matched.key);
    }
  }

  for (const pref of Object.values(prefs)) {
    if (pref.status !== "followed") {
      continue;
    }
    if (
      (pref.twitchGameId && activeGameIds.has(pref.twitchGameId)) ||
      activeNormalizedNames.has(pref.key)
    ) {
      activeKeys.add(pref.key);
    }
  }

  return activeKeys;
}

function rebuildGameIndex(nowMs: number = Date.now()): void {
  activeFollowedKeys = computeActiveFollowedKeys(gamePrefs, campaignCache, nowMs);

  const followedEntries: GamePreference[] = [];
  const ignoredEntries: GamePreference[] = [];

  for (const entry of Object.values(gamePrefs)) {
    if (entry.status === "followed") {
      followedEntries.push(entry);
    } else if (entry.status === "ignored") {
      ignoredEntries.push(entry);
    }
  }

  const byDisplayName = (a: GamePreference, b: GamePreference): number =>
    a.displayName.localeCompare(b.displayName, undefined, { sensitivity: "base" });

  followedEntries.sort(byDisplayName);
  ignoredEntries.sort(byDisplayName);

  indexedFollowed = followedEntries.map((entry) => ({
    ...createSearchIndexEntry(entry),
    isActive: activeFollowedKeys.has(entry.key),
    rowEl: null
  }));
  indexedIgnored = ignoredEntries.map((entry) => ({
    ...createSearchIndexEntry(entry),
    isActive: false,
    rowEl: null
  }));
}

function renderCacheStatus(nowMs: number = Date.now()): void {
  if (!cacheStatusText) {
    return;
  }

  cacheStatusText.classList.remove("is-ok", "is-warning", "is-error");
  cacheStatusText.removeAttribute("title");

  if (transientCacheError) {
    cacheStatusText.textContent = transientCacheError;
    cacheStatusText.classList.add("is-error");
    return;
  }

  if (!campaignCache) {
    cacheStatusText.textContent =
      "Active drop badges: Not scanned yet. Click Refresh to check Twitch Drops.";
    return;
  }

  const tooltipParts: string[] = [];
  if (
    typeof campaignCache.lastAttemptedAt === "number" &&
    campaignCache.lastAttemptedAt > 0
  ) {
    tooltipParts.push(
      `Last attempt: ${formatRelativeTime(campaignCache.lastAttemptedAt, nowMs)}`
    );
  }
  if (
    typeof campaignCache.lastErrorAt === "number" &&
    campaignCache.lastErrorAt > 0
  ) {
    tooltipParts.push(
      `Last error: ${formatRelativeTime(campaignCache.lastErrorAt, nowMs)}`
    );
  }
  if (tooltipParts.length > 0) {
    cacheStatusText.title = tooltipParts.join(" · ");
  }

  if (campaignCache.authState === "logged_out") {
    cacheStatusText.textContent =
      "Twitch: Logged out — log in to twitch.tv to detect active drops.";
    cacheStatusText.classList.add("is-warning");
    return;
  }

  if (campaignCache.authState === "error") {
    const errMsg = campaignCache.errorMessage?.trim() || "Refresh failed";
    cacheStatusText.textContent =
      campaignCache.fetchedAt > 0
        ? `Twitch scan error (${errMsg}) · Cached ${formatRelativeTime(campaignCache.fetchedAt, nowMs)}`
        : `Twitch scan error: ${errMsg}`;
    cacheStatusText.classList.add("is-error");
    return;
  }

  if (campaignCache.authState === "authenticated" && campaignCache.partialFailure) {
    const warningMsg =
      campaignCache.warningMessage?.trim() ||
      "Some campaign drop details could not be loaded.";
    cacheStatusText.textContent =
      campaignCache.fetchedAt > 0
        ? `Twitch partial data (${warningMsg}) · Last scanned ${formatRelativeTime(campaignCache.fetchedAt, nowMs)}`
        : `Twitch partial data: ${warningMsg}`;
    cacheStatusText.classList.add("is-warning");
    return;
  }

  if (campaignCache.fetchedAt > 0) {
    cacheStatusText.textContent = `Twitch connected · Last scanned ${formatRelativeTime(campaignCache.fetchedAt, nowMs)}`;
    cacheStatusText.classList.add("is-ok");
  } else {
    cacheStatusText.textContent = "Twitch connected · Not scanned yet.";
  }
}

function updateUndoBanner(): void {
  const top = undoStack[undoStack.length - 1];
  if (!top) {
    if (undoBanner) {
      undoBanner.hidden = true;
    }
    if (undoText) {
      undoText.textContent = "";
    }
    return;
  }

  if (undoText) {
    undoText.textContent = top.label;
  }
  if (undoBanner) {
    undoBanner.hidden = false;
  }
}

function pushUndoStep(step: UndoStep): void {
  undoStack.push(step);
  updateUndoBanner();
}

function clearUndoStack(): void {
  undoStack.length = 0;
  updateUndoBanner();
}

function pruneKeyFromUndoStack(key: string): void {
  for (let i = undoStack.length - 1; i >= 0; i -= 1) {
    const step = undoStack[i];
    if (step.entries.length === 1 && step.entries[0].key === key) {
      undoStack.splice(i, 1);
    }
  }
  updateUndoBanner();
}

async function handleRemoveGame(entry: GamePreference): Promise<void> {
  if (pendingGameOps.has(entry.key)) {
    return;
  }
  pendingGameOps.add(entry.key);
  const snapshot: GamePreference = { ...entry };
  try {
    const nextPrefs = await removeGamePreference(entry.key);
    prefsSeq += 1;
    gamePrefs = nextPrefs;
    pushUndoStep({
      label: `Removed ${snapshot.displayName}.`,
      entries: [snapshot]
    });
    rebuildGameIndex();
    renderFilteredGameLists();
  } catch (err) {
    setFeedback(
      addGameFeedback,
      formatStorageErrorMessage(err),
      "error",
      "add"
    );
  } finally {
    pendingGameOps.delete(entry.key);
  }
}

async function handleMoveGame(
  entry: GamePreference,
  targetStatus: GamePreferenceStatus
): Promise<void> {
  if (pendingGameOps.has(entry.key)) {
    return;
  }
  pendingGameOps.add(entry.key);
  const updated: GamePreference = {
    ...entry,
    status: targetStatus,
    updatedAt: Date.now()
  };
  try {
    const nextPrefs = await setGamePreference(updated);
    prefsSeq += 1;
    gamePrefs = nextPrefs;
    pruneKeyFromUndoStack(entry.key);
    rebuildGameIndex();
    renderFilteredGameLists();
  } catch (err) {
    setFeedback(
      addGameFeedback,
      formatStorageErrorMessage(err),
      "error",
      "add"
    );
  } finally {
    pendingGameOps.delete(entry.key);
  }
}

function createEmptyState(text: string): HTMLDivElement {
  const empty = document.createElement("div");
  empty.className = "empty-state";
  empty.textContent = text;
  return empty;
}

function createGameRow(
  entry: GamePreference,
  listStatus: GamePreferenceStatus,
  isActive: boolean
): HTMLDivElement {
  const row = document.createElement("div");
  row.className = "game-row";
  row.dataset.gameKey = entry.key;

  const info = document.createElement("div");
  info.className = "game-row-info";

  const nameEl = document.createElement("span");
  nameEl.className = "game-name";
  nameEl.textContent = entry.displayName;
  info.appendChild(nameEl);

  if (listStatus === "followed" && isActive) {
    const activeBadge = document.createElement("span");
    activeBadge.className = "badge-active";
    activeBadge.textContent = "Active drop";
    info.appendChild(activeBadge);
  }

  const actions = document.createElement("div");
  actions.className = "game-row-actions";

  const removeBtn = document.createElement("button");
  removeBtn.type = "button";
  removeBtn.className = "btn btn-primary btn-sm";
  removeBtn.textContent = listStatus === "followed" ? "Un-follow" : "Un-ignore";
  removeBtn.addEventListener("click", () => {
    void handleRemoveGame(entry);
  });

  const moveTarget: GamePreferenceStatus =
    listStatus === "followed" ? "ignored" : "followed";
  const moveBtn = document.createElement("button");
  moveBtn.type = "button";
  moveBtn.className = "btn btn-secondary btn-sm";
  moveBtn.textContent =
    listStatus === "followed" ? "Move to Ignored" : "Move to Followed";
  moveBtn.addEventListener("click", () => {
    void handleMoveGame(entry, moveTarget);
  });

  actions.appendChild(removeBtn);
  actions.appendChild(moveBtn);

  row.appendChild(info);
  row.appendChild(actions);
  return row;
}

function getOrCreateGameRow(
  item: IndexedGameRow,
  listStatus: GamePreferenceStatus
): HTMLDivElement {
  if (!item.rowEl) {
    item.rowEl = createGameRow(item.entry, listStatus, item.isActive);
  }
  return item.rowEl;
}

function isSameMountedRows(
  container: HTMLDivElement,
  items: IndexedGameRow[]
): boolean {
  const children = container.children;
  if (children.length !== items.length) {
    return false;
  }
  for (let i = 0; i < items.length; i += 1) {
    if (children[i] !== items[i].rowEl) {
      return false;
    }
  }
  return true;
}

function renderListContainer(
  container: HTMLDivElement | null,
  countEl: HTMLSpanElement | null,
  allItems: IndexedGameRow[],
  filteredItems: IndexedGameRow[],
  listStatus: GamePreferenceStatus,
  hasSearchQuery: boolean
): void {
  if (countEl) {
    countEl.textContent = hasSearchQuery
      ? `${filteredItems.length} / ${allItems.length}`
      : String(allItems.length);
  }

  if (!container) {
    return;
  }

  if (filteredItems.length === 0) {
    const label = listStatus === "followed" ? "followed" : "ignored";
    const emptyText =
      allItems.length === 0
        ? `No ${label} games yet.`
        : `No ${label} games match your search.`;
    const firstChild = container.firstElementChild;
    if (
      container.childElementCount === 1 &&
      firstChild?.classList.contains("empty-state") &&
      firstChild.textContent === emptyText
    ) {
      return;
    }
    container.replaceChildren(createEmptyState(emptyText));
    return;
  }

  if (isSameMountedRows(container, filteredItems)) {
    return;
  }

  const fragment = document.createDocumentFragment();
  for (let i = 0; i < filteredItems.length; i += 1) {
    fragment.appendChild(getOrCreateGameRow(filteredItems[i], listStatus));
  }
  container.replaceChildren(fragment);
}

function filterIndexedList(
  items: IndexedGameRow[],
  rawQuery: string,
  normalizedQuery: string
): IndexedGameRow[] {
  if (!rawQuery) {
    return items;
  }
  const filtered: IndexedGameRow[] = [];
  for (let i = 0; i < items.length; i += 1) {
    const item = items[i];
    if (matchesIndexedSearch(item, rawQuery, normalizedQuery)) {
      filtered.push(item);
    }
  }
  return filtered;
}

function renderFilteredGameLists(): void {
  const rawQuery = (gameSearchInput?.value ?? "").trim().toLowerCase();
  const hasSearchQuery = rawQuery.length > 0;
  const normalizedQuery = hasSearchQuery ? normalizeGameKey(rawQuery) : "";

  const filteredFollowed = filterIndexedList(
    indexedFollowed,
    rawQuery,
    normalizedQuery
  );
  const filteredIgnored = filterIndexedList(
    indexedIgnored,
    rawQuery,
    normalizedQuery
  );

  renderListContainer(
    followedList,
    followedCount,
    indexedFollowed,
    filteredFollowed,
    "followed",
    hasSearchQuery
  );
  renderListContainer(
    ignoredList,
    ignoredCount,
    indexedIgnored,
    filteredIgnored,
    "ignored",
    hasSearchQuery
  );
}

async function handleAutoSaveSetting(
  partial: Partial<ExtensionSettings>
): Promise<void> {
  try {
    const saved = await saveSettings(partial);
    settingsSeq += 1;
    applySettingsToForm(saved);
    setFeedback(settingsFeedback, "", "neutral", "settings");
    flashSaveIndicator();
  } catch (err) {
    applySettingsToForm(currentSettings);
    setFeedback(
      settingsFeedback,
      `Failed to save settings: ${formatStorageErrorMessage(err)}`,
      "error",
      "settings"
    );
  }
}

async function handleAddGame(status: GamePreferenceStatus): Promise<void> {
  const displayName = (addGameInput?.value ?? "").trim();
  const key = normalizeGameKey(displayName);

  if (!displayName || !key) {
    setFeedback(
      addGameFeedback,
      "Enter a valid game name containing at least one letter or number.",
      "error",
      "add"
    );
    addGameInput?.focus();
    return;
  }

  const cacheMatch =
    campaignCache?.campaigns.find(
      (c) => (c.gameKey || normalizeGameKey(c.gameName)) === key && Boolean(c.gameId)
    ) ??
    campaignCache?.campaigns.find(
      (c) => (c.gameKey || normalizeGameKey(c.gameName)) === key
    );
  const existing = matchGamePreference(
    { id: cacheMatch?.gameId || undefined, name: displayName },
    gamePrefs
  );
  const entry: GamePreference = {
    key,
    displayName,
    status,
    updatedAt: Date.now()
  };

  const resolvedGameId = cacheMatch?.gameId || existing?.twitchGameId;
  const resolvedSlug = cacheMatch?.gameSlug || existing?.slug;
  if (resolvedGameId) {
    entry.twitchGameId = resolvedGameId;
  }
  if (resolvedSlug) {
    entry.slug = resolvedSlug;
  }

  try {
    const nextPrefs = await setGamePreference(entry);
    prefsSeq += 1;
    gamePrefs = nextPrefs;
  } catch (err) {
    setFeedback(
      addGameFeedback,
      formatStorageErrorMessage(err),
      "error",
      "add"
    );
    return;
  }

  pruneKeyFromUndoStack(key);
  if (existing && existing.key !== key) {
    pruneKeyFromUndoStack(existing.key);
  }
  if (addGameInput) {
    addGameInput.value = "";
  }

  const listLabel = status === "followed" ? "Followed" : "Ignored";
  const verb = existing ? "Updated" : "Added";
  setFeedback(
    addGameFeedback,
    `${verb} "${displayName}" in ${listLabel}.`,
    "success",
    "add"
  );
  rebuildGameIndex();
  renderFilteredGameLists();
}

function handleExportJson(): void {
  const games = Object.values(gamePrefs).sort((a, b) =>
    a.displayName.localeCompare(b.displayName, undefined, { sensitivity: "base" })
  );

  const payload: BackupPayload = {
    version: 2,
    exportedAt: new Date().toISOString(),
    settings: currentSettings,
    games
  };

  const blob = new Blob([JSON.stringify(payload, null, 2)], {
    type: "application/json"
  });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = "twitch-drop-tracker-backup.json";
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => {
    URL.revokeObjectURL(url);
  }, 0);

  const noun = games.length === 1 ? "game" : "games";
  setFeedback(backupFeedback, `Exported ${games.length} ${noun}.`, "success", "backup");
}

interface ParsedBackup {
  games: GamePreference[];
  settings: Partial<ExtensionSettings>;
}

export function parseAndValidateBackup(rawText: string): ParsedBackup {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    throw new Error("Invalid JSON file.");
  }

  if (!isPlainObject(parsed)) {
    throw new Error("Backup must be a JSON object.");
  }

  if (parsed.version !== 2) {
    throw new Error("Unsupported backup version (expected version 2).");
  }

  if (!Array.isArray(parsed.games)) {
    throw new Error("Backup is missing a valid games array.");
  }

  const validGames: GamePreference[] = [];

  for (let i = 0; i < parsed.games.length; i += 1) {
    const rawEntry = parsed.games[i];
    if (!isPlainObject(rawEntry)) {
      throw new Error(`Invalid game entry at index ${i}.`);
    }

    if (typeof rawEntry.displayName !== "string") {
      throw new Error(`Game entry at index ${i} is missing displayName.`);
    }
    const displayName = rawEntry.displayName.trim();
    if (!displayName) {
      throw new Error(`Game entry at index ${i} has an empty displayName.`);
    }

    if (rawEntry.status !== "followed" && rawEntry.status !== "ignored") {
      throw new Error(
        `Game entry "${displayName}" has invalid status (must be "followed" or "ignored").`
      );
    }

    const rawKey =
      typeof rawEntry.key === "string" && rawEntry.key.trim().length > 0
        ? rawEntry.key
        : displayName;
    const key = normalizeGameKey(rawKey);
    if (!key) {
      throw new Error(`Game entry "${displayName}" produced an empty normalized key.`);
    }

    const game: GamePreference = {
      key,
      displayName,
      status: rawEntry.status,
      updatedAt:
        typeof rawEntry.updatedAt === "number" &&
        Number.isFinite(rawEntry.updatedAt) &&
        rawEntry.updatedAt > 0
          ? rawEntry.updatedAt
          : 0
    };

    if (typeof rawEntry.twitchGameId === "string" && rawEntry.twitchGameId.trim()) {
      game.twitchGameId = rawEntry.twitchGameId.trim();
    }
    if (typeof rawEntry.slug === "string" && rawEntry.slug.trim()) {
      game.slug = rawEntry.slug.trim();
    }

    validGames.push(game);
  }

  const validSettings: Partial<ExtensionSettings> = {};
  if (parsed.settings !== undefined) {
    if (!isPlainObject(parsed.settings)) {
      throw new Error("Backup settings field must be an object.");
    }
    if (typeof parsed.settings.enableFiltering === "boolean") {
      validSettings.enableFiltering = parsed.settings.enableFiltering;
    }
    if (typeof parsed.settings.enableNotifications === "boolean") {
      validSettings.enableNotifications = parsed.settings.enableNotifications;
    }
    if (
      typeof parsed.settings.scanIntervalMinutes === "number" &&
      Number.isFinite(parsed.settings.scanIntervalMinutes) &&
      parsed.settings.scanIntervalMinutes >= 0
    ) {
      validSettings.scanIntervalMinutes = normalizeScanInterval(
        parsed.settings.scanIntervalMinutes
      );
    }
  }

  return {
    games: dedupePreferencesByTwitchGameId(validGames),
    settings: validSettings
  };
}

async function handleImportFile(file: File): Promise<void> {
  try {
    const rawText = await file.text();
    const { games, settings } = parseAndValidateBackup(rawText);

    const mergedPrefs = await mergeGamePreferences(games);
    prefsSeq += 1;
    gamePrefs = mergedPrefs;
    rebuildGameIndex();
    renderFilteredGameLists();

    const hasSettingsUpdates = Object.keys(settings).length > 0;
    if (hasSettingsUpdates) {
      const nextSettings = await saveSettings(settings);
      settingsSeq += 1;
      applySettingsToForm(nextSettings);
    }

    const noun = games.length === 1 ? "game" : "games";
    const summary = hasSettingsUpdates
      ? `Imported ${games.length} ${noun} and settings.`
      : `Imported ${games.length} ${noun}.`;
    setFeedback(backupFeedback, summary, "success", "backup");
  } catch (err) {
    setFeedback(
      backupFeedback,
      `Import failed: ${formatStorageErrorMessage(err)}`,
      "error",
      "backup"
    );
  } finally {
    if (importInput) {
      importInput.value = "";
    }
  }
}

async function handleRefreshCampaigns(): Promise<void> {
  if (isRefreshingCampaigns || !refreshCampaignsBtn) {
    return;
  }

  isRefreshingCampaigns = true;
  transientCacheError = null;
  refreshCampaignsBtn.disabled = true;
  refreshCampaignsBtn.textContent = "Refreshing…";

  try {
    if (typeof chrome === "undefined" || !chrome.runtime?.sendMessage) {
      throw new Error("Extension runtime unavailable.");
    }
    const response = (await chrome.runtime.sendMessage({
      type: "REFRESH_CAMPAIGNS"
    })) as RefreshCampaignsResponse | undefined;

    if (response?.ok && response.cache) {
      cacheSeq += 1;
      campaignCache = response.cache;
      rebuildGameIndex();
      renderFilteredGameLists();
    } else {
      transientCacheError = "Failed to refresh Twitch Drops campaigns.";
    }
  } catch (err) {
    transientCacheError =
      err instanceof Error
        ? err.message
        : "Failed to refresh Twitch Drops campaigns.";
  } finally {
    isRefreshingCampaigns = false;
    refreshCampaignsBtn.disabled = false;
    refreshCampaignsBtn.textContent = "Refresh";
    if (!isDisposed) {
      renderCacheStatus();
    }
  }
}

async function loadInitialState(): Promise<void> {
  const sSeq = ++settingsSeq;
  const pSeq = ++prefsSeq;
  const cSeq = ++cacheSeq;

  const [settingsResult, prefsResult, cacheResult] = await Promise.allSettled([
    getSettings(),
    getGamePreferences(),
    getCampaignCache()
  ]);

  if (isDisposed) {
    return;
  }

  if (settingsResult.status === "fulfilled") {
    if (sSeq === settingsSeq) {
      applySettingsToForm(settingsResult.value);
    }
  } else {
    setFeedback(
      settingsFeedback,
      `Failed to load settings: ${formatStorageErrorMessage(settingsResult.reason)}`,
      "error",
      "settings"
    );
  }

  if (prefsResult.status === "fulfilled") {
    if (pSeq === prefsSeq) {
      gamePrefs = prefsResult.value;
    }
  } else {
    setFeedback(
      addGameFeedback,
      `Failed to load games: ${formatStorageErrorMessage(prefsResult.reason)}`,
      "error",
      "add"
    );
  }

  if (cacheResult.status === "fulfilled") {
    if (cSeq === cacheSeq) {
      campaignCache = cacheResult.value;
      transientCacheError = null;
    }
  } else {
    transientCacheError = formatStorageErrorMessage(cacheResult.reason);
  }

  renderCacheStatus();
  rebuildGameIndex();
  renderFilteredGameLists();
}

function wireEvents(): void {
  enableFilteringInput?.addEventListener("change", () => {
    void handleAutoSaveSetting({
      enableFiltering: Boolean(enableFilteringInput.checked)
    });
  });

  enableNotificationsInput?.addEventListener("change", () => {
    void handleAutoSaveSetting({
      enableNotifications: Boolean(enableNotificationsInput.checked)
    });
  });

  scanIntervalSelect?.addEventListener("change", () => {
    const parsed = Number(scanIntervalSelect.value);
    if (!Number.isFinite(parsed) || parsed < 0) {
      applySettingsToForm(currentSettings);
      return;
    }
    void handleAutoSaveSetting({
      scanIntervalMinutes: normalizeScanInterval(parsed)
    });
  });

  gameSearchInput?.addEventListener("input", () => {
    renderFilteredGameLists();
  });

  addGameForm?.addEventListener("submit", (event) => {
    event.preventDefault();
    void handleAddGame("followed");
  });

  addIgnoredBtn?.addEventListener("click", () => {
    void handleAddGame("ignored");
  });

  undoBtn?.addEventListener("click", () => {
    if (isUndoing) {
      return;
    }
    const top = undoStack[undoStack.length - 1];
    if (!top) {
      updateUndoBanner();
      return;
    }
    isUndoing = true;
    undoBtn.disabled = true;
    void (async () => {
      try {
        const nextPrefs = await mergeGamePreferences(top.entries);
        prefsSeq += 1;
        gamePrefs = nextPrefs;
        if (undoStack[undoStack.length - 1] === top) {
          undoStack.pop();
        }
        updateUndoBanner();
        rebuildGameIndex();
        renderFilteredGameLists();
      } catch (err) {
        setFeedback(
          addGameFeedback,
          formatStorageErrorMessage(err),
          "error",
          "add"
        );
      } finally {
        isUndoing = false;
        undoBtn.disabled = false;
      }
    })();
  });

  undoDismissBtn?.addEventListener("click", () => {
    if (isUndoing) {
      return;
    }
    clearUndoStack();
  });

  refreshCampaignsBtn?.addEventListener("click", () => {
    void handleRefreshCampaigns();
  });

  exportBtn?.addEventListener("click", () => {
    handleExportJson();
  });

  importBtn?.addEventListener("click", () => {
    importInput?.click();
  });

  importInput?.addEventListener("change", () => {
    const file = importInput.files?.[0];
    if (!file) {
      return;
    }
    void handleImportFile(file);
  });

  resetSettingsBtn?.addEventListener("click", () => {
    void (async () => {
      try {
        const defaults = await resetSettings();
        settingsSeq += 1;
        applySettingsToForm(defaults);
        setFeedback(backupFeedback, "Defaults restored.", "success", "backup");
      } catch (err) {
        setFeedback(
          backupFeedback,
          `Failed to restore defaults: ${formatStorageErrorMessage(err)}`,
          "error",
          "backup"
        );
      }
    })();
  });

  clearGamesBtn?.addEventListener("click", () => {
    if (clearConfirmBox) {
      clearConfirmBox.hidden = false;
    }
    clearCancelBtn?.focus();
  });

  clearCancelBtn?.addEventListener("click", () => {
    if (clearConfirmBox) {
      clearConfirmBox.hidden = true;
    }
  });

  clearConfirmBtn?.addEventListener("click", () => {
    if (isClearing) {
      return;
    }
    isClearing = true;
    clearConfirmBtn.disabled = true;
    void (async () => {
      try {
        const snapshot = Object.values(gamePrefs).map((entry) => ({ ...entry }));
        const nextPrefs = await replaceAllGamePreferences([]);
        prefsSeq += 1;
        gamePrefs = nextPrefs;
        if (snapshot.length > 0) {
          const noun = snapshot.length === 1 ? "game" : "games";
          pushUndoStep({
            label: `Cleared ${snapshot.length} ${noun}.`,
            entries: snapshot
          });
        }
        if (clearConfirmBox) {
          clearConfirmBox.hidden = true;
        }
        rebuildGameIndex();
        renderFilteredGameLists();
        setFeedback(backupFeedback, "All games cleared.", "success", "backup");
      } catch (err) {
        setFeedback(
          backupFeedback,
          `Failed to clear games: ${formatStorageErrorMessage(err)}`,
          "error",
          "backup"
        );
      } finally {
        isClearing = false;
        clearConfirmBtn.disabled = false;
      }
    })();
  });

  const unsubscribe = onStorageChanged((changes, areaName) => {
    if (isDisposed) {
      return;
    }

    if (areaName === "sync") {
      const settingsChanged =
        SETTINGS_KEY in changes ||
        LEGACY_SETTINGS_KEYS.some((key) => key in changes);
      if (settingsChanged) {
        const seq = ++settingsSeq;
        void getSettings()
          .then((next) => {
            if (isDisposed || seq !== settingsSeq) {
              return;
            }
            applySettingsToForm(next);
          })
          .catch((err) => {
            if (!isDisposed) {
              setFeedback(
                settingsFeedback,
                `Failed to reload settings: ${formatStorageErrorMessage(err)}`,
                "error",
                "settings"
              );
            }
          });
      }

      const gamesChanged = Object.keys(changes).some(
        (key) => key === GAMES_META_KEY || key.startsWith(GAMES_SHARD_PREFIX)
      );
      if (gamesChanged) {
        const seq = ++prefsSeq;
        void getGamePreferences()
          .then((next) => {
            if (isDisposed || seq !== prefsSeq) {
              return;
            }
            gamePrefs = next;
            rebuildGameIndex();
            renderFilteredGameLists();
          })
          .catch((err) => {
            if (!isDisposed) {
              setFeedback(
                addGameFeedback,
                `Failed to reload games: ${formatStorageErrorMessage(err)}`,
                "error",
                "add"
              );
            }
          });
      }
    } else if (areaName === "local") {
      const cacheKey = getCampaignCacheKey();
      if (!(cacheKey in changes)) {
        return;
      }
      const seq = ++cacheSeq;
      void getCampaignCache()
        .then((next) => {
          if (isDisposed || seq !== cacheSeq) {
            return;
          }
          campaignCache = next;
          transientCacheError = null;
          renderCacheStatus();
          rebuildGameIndex();
          renderFilteredGameLists();
        })
        .catch((err) => {
          if (!isDisposed) {
            transientCacheError = formatStorageErrorMessage(err);
            renderCacheStatus();
          }
        });
    }
  });

  const statusRefreshTimer = window.setInterval(() => {
    renderCacheStatus();
  }, 30_000);

  const cleanupOptions = (): void => {
    if (isDisposed) {
      return;
    }
    isDisposed = true;
    unsubscribe();
    window.clearInterval(statusRefreshTimer);
    if (saveIndicatorTimer) {
      clearTimeout(saveIndicatorTimer);
      saveIndicatorTimer = null;
    }
    if (settingsFeedbackTimer) {
      clearTimeout(settingsFeedbackTimer);
      settingsFeedbackTimer = null;
    }
    if (addFeedbackTimer) {
      clearTimeout(addFeedbackTimer);
      addFeedbackTimer = null;
    }
    if (backupFeedbackTimer) {
      clearTimeout(backupFeedbackTimer);
      backupFeedbackTimer = null;
    }
  };

  window.addEventListener("pagehide", cleanupOptions);
  window.addEventListener("beforeunload", cleanupOptions);
}

wireEvents();
void loadInitialState();
