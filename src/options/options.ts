import { isCampaignActive } from "../shared/campaignEvaluator";
import type { RefreshCampaignsResponse } from "../shared/messages";
import {
  formatRelativeTime,
  matchGamePreference,
  normalizeGameKey
} from "../shared/normalize";
import {
  GAMES_META_KEY,
  GAMES_SHARD_PREFIX,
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

// In-memory UI state
let currentSettings: ExtensionSettings = {
  enableFiltering: true,
  enableNotifications: false,
  scanIntervalMinutes: 30
};
interface UndoStep {
  label: string;
  entries: GamePreference[];
}

let gamePrefs: Record<string, GamePreference> = {};
let campaignCache: CampaignCache | null = null;
const undoStack: UndoStep[] = [];
let isUndoing = false;
let isRefreshingCampaigns = false;
let transientCacheError: string | null = null;

let saveIndicatorTimer: ReturnType<typeof setTimeout> | null = null;
let settingsFeedbackTimer: ReturnType<typeof setTimeout> | null = null;
let addFeedbackTimer: ReturnType<typeof setTimeout> | null = null;
let backupFeedbackTimer: ReturnType<typeof setTimeout> | null = null;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function flashSaveIndicator(): void {
  if (!saveIndicator) {
    return;
  }
  saveIndicator.hidden = false;
  if (saveIndicatorTimer) {
    clearTimeout(saveIndicatorTimer);
  }
  saveIndicatorTimer = setTimeout(() => {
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

  if (message.length > 0 && kind !== "error") {
    const nextTimer = setTimeout(() => {
      el.hidden = true;
      el.textContent = "";
      el.classList.remove("is-success", "is-error");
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

  const activeGameIds = new Set<string>();
  const activeNormalizedNames = new Set<string>();

  for (const camp of cache.campaigns) {
    if (!isCampaignActive(camp, nowMs)) {
      continue;
    }
    if (camp.gameId) {
      activeGameIds.add(camp.gameId);
    }
    const normalizedName = normalizeGameKey(camp.gameName);
    if (normalizedName) {
      activeNormalizedNames.add(normalizedName);
    }

    const matched = matchGamePreference(
      { id: camp.gameId || undefined, name: camp.gameName },
      prefs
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

function matchesSearch(
  entry: GamePreference,
  rawQuery: string,
  normalizedQuery: string
): boolean {
  if (!rawQuery) {
    return true;
  }
  if (entry.displayName.toLowerCase().includes(rawQuery)) {
    return true;
  }
  if (entry.key.includes(rawQuery)) {
    return true;
  }
  if (normalizedQuery.length > 0) {
    if (
      normalizeGameKey(entry.displayName).includes(normalizedQuery) ||
      entry.key.includes(normalizedQuery)
    ) {
      return true;
    }
  }
  return false;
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
  const snapshot: GamePreference = { ...entry };
  try {
    gamePrefs = await removeGamePreference(entry.key);
    pushUndoStep({
      label: `Removed ${snapshot.displayName}.`,
      entries: [snapshot]
    });
    renderGameLists();
  } catch (err) {
    setFeedback(
      addGameFeedback,
      formatStorageErrorMessage(err),
      "error",
      "add"
    );
  }
}

async function handleMoveGame(
  entry: GamePreference,
  targetStatus: GamePreferenceStatus
): Promise<void> {
  const updated: GamePreference = {
    ...entry,
    status: targetStatus,
    updatedAt: Date.now()
  };
  try {
    gamePrefs = await setGamePreference(updated);
    pruneKeyFromUndoStack(entry.key);
    renderGameLists();
  } catch (err) {
    setFeedback(
      addGameFeedback,
      formatStorageErrorMessage(err),
      "error",
      "add"
    );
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

function renderListContainer(
  container: HTMLDivElement | null,
  countEl: HTMLSpanElement | null,
  allEntries: GamePreference[],
  filteredEntries: GamePreference[],
  listStatus: GamePreferenceStatus,
  activeFollowedKeys: Set<string>,
  hasSearchQuery: boolean
): void {
  if (countEl) {
    countEl.textContent = hasSearchQuery
      ? `${filteredEntries.length} / ${allEntries.length}`
      : String(allEntries.length);
  }

  if (!container) {
    return;
  }

  const fragment = document.createDocumentFragment();
  if (filteredEntries.length === 0) {
    const label = listStatus === "followed" ? "followed" : "ignored";
    const emptyText =
      allEntries.length === 0
        ? `No ${label} games yet.`
        : `No ${label} games match your search.`;
    fragment.appendChild(createEmptyState(emptyText));
  } else {
    for (const entry of filteredEntries) {
      const isActive =
        listStatus === "followed" && activeFollowedKeys.has(entry.key);
      fragment.appendChild(createGameRow(entry, listStatus, isActive));
    }
  }

  container.replaceChildren(fragment);
}

function renderGameLists(): void {
  const rawQuery = (gameSearchInput?.value ?? "").trim().toLowerCase();
  const normalizedQuery = normalizeGameKey(rawQuery);
  const hasSearchQuery = rawQuery.length > 0;

  const allFollowed: GamePreference[] = [];
  const allIgnored: GamePreference[] = [];

  for (const entry of Object.values(gamePrefs)) {
    if (entry.status === "followed") {
      allFollowed.push(entry);
    } else if (entry.status === "ignored") {
      allIgnored.push(entry);
    }
  }

  const byDisplayName = (a: GamePreference, b: GamePreference): number =>
    a.displayName.localeCompare(b.displayName, undefined, { sensitivity: "base" });

  allFollowed.sort(byDisplayName);
  allIgnored.sort(byDisplayName);

  const filteredFollowed = allFollowed.filter((entry) =>
    matchesSearch(entry, rawQuery, normalizedQuery)
  );
  const filteredIgnored = allIgnored.filter((entry) =>
    matchesSearch(entry, rawQuery, normalizedQuery)
  );

  const activeFollowedKeys = computeActiveFollowedKeys(gamePrefs, campaignCache);

  renderListContainer(
    followedList,
    followedCount,
    allFollowed,
    filteredFollowed,
    "followed",
    activeFollowedKeys,
    hasSearchQuery
  );
  renderListContainer(
    ignoredList,
    ignoredCount,
    allIgnored,
    filteredIgnored,
    "ignored",
    activeFollowedKeys,
    hasSearchQuery
  );
}

async function handleAutoSaveSetting(
  partial: Partial<ExtensionSettings>
): Promise<void> {
  try {
    currentSettings = await saveSettings(partial);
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

  const cacheMatch = campaignCache?.campaigns.find(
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
    gamePrefs = await setGamePreference(entry);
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
  renderGameLists();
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

    gamePrefs = await mergeGamePreferences(games);

    const hasSettingsUpdates = Object.keys(settings).length > 0;
    if (hasSettingsUpdates) {
      const nextSettings = await saveSettings(settings);
      applySettingsToForm(nextSettings);
    }

    renderGameLists();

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
    const response = (await chrome.runtime.sendMessage({
      type: "REFRESH_CAMPAIGNS"
    })) as RefreshCampaignsResponse | undefined;

    if (response?.ok && response.cache) {
      campaignCache = response.cache;
      renderGameLists();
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
    renderCacheStatus();
  }
}

async function loadInitialState(): Promise<void> {
  const [settings, prefs, cache] = await Promise.all([
    getSettings(),
    getGamePreferences(),
    getCampaignCache()
  ]);
  applySettingsToForm(settings);
  gamePrefs = prefs;
  campaignCache = cache;
  renderCacheStatus();
  renderGameLists();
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
      return;
    }
    void handleAutoSaveSetting({
      scanIntervalMinutes: normalizeScanInterval(parsed)
    });
  });

  gameSearchInput?.addEventListener("input", () => {
    renderGameLists();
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
        gamePrefs = await mergeGamePreferences(top.entries);
        undoStack.pop();
        updateUndoBanner();
        renderGameLists();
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
    void (async () => {
      try {
        const snapshot = Object.values(gamePrefs).map((entry) => ({ ...entry }));
        gamePrefs = await replaceAllGamePreferences([]);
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
        renderGameLists();
        setFeedback(backupFeedback, "All games cleared.", "success", "backup");
      } catch (err) {
        setFeedback(
          backupFeedback,
          `Failed to clear games: ${formatStorageErrorMessage(err)}`,
          "error",
          "backup"
        );
      }
    })();
  });

  const unsubscribe = onStorageChanged((changes, areaName) => {
    if (areaName === "sync") {
      if (SETTINGS_KEY in changes) {
        void getSettings().then((next) => {
          applySettingsToForm(next);
        });
      }
      const gamesChanged = Object.keys(changes).some(
        (key) => key === GAMES_META_KEY || key.startsWith(GAMES_SHARD_PREFIX)
      );
      if (gamesChanged) {
        void getGamePreferences().then((next) => {
          gamePrefs = next;
          renderGameLists();
        });
      }
    } else if (areaName === "local" && getCampaignCacheKey() in changes) {
      void getCampaignCache().then((next) => {
        campaignCache = next;
        transientCacheError = null;
        renderCacheStatus();
        renderGameLists();
      });
    }
  });

  const statusRefreshTimer = window.setInterval(() => {
    renderCacheStatus();
  }, 30_000);

  const cleanupOptions = (): void => {
    unsubscribe();
    window.clearInterval(statusRefreshTimer);
  };

  window.addEventListener("pagehide", cleanupOptions);
  window.addEventListener("beforeunload", cleanupOptions);
}

wireEvents();
void loadInitialState();
