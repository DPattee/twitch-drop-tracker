import type {
  CampaignCache,
  ExtensionSettings,
  GamePreference,
  GamesMeta
} from "./types";

export const SETTINGS_KEY = "tdt_settings";
export const GAMES_META_KEY = "tdt_games_meta";
export const GAMES_SHARD_PREFIX = "tdt_games_";
export const CAMPAIGN_CACHE_KEY = "tdt_campaign_cache";
export const NOTIFIED_CAMPAIGNS_KEY = "tdt_notified_campaigns";

export const LEGACY_SETTINGS_KEYS = [
  "enableFiltering",
  "enableNotifications"
] as const;

export const DEFAULT_SETTINGS: ExtensionSettings = {
  enableFiltering: true,
  enableNotifications: false,
  scanIntervalMinutes: 30
};

export const MAX_SHARD_BYTES = 6500;
export const MAX_SYNC_ITEM_BYTES = 8192;
export const MAX_SYNC_TOTAL_BYTES = 102400;
export const MAX_DISPLAY_NAME_LENGTH = 200;
export const MAX_KEY_LENGTH = 200;
export const MAX_METADATA_FIELD_LENGTH = 200;
const MAX_TWITCH_GAME_ID_LENGTH = 64;
export const NOTIFIED_TTL_MS = 30 * 24 * 60 * 60 * 1000;

export class SyncQuotaError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SyncQuotaError";
  }
}

export function formatStorageErrorMessage(err: unknown): string {
  if (err instanceof SyncQuotaError) {
    return err.message;
  }

  const rawMessage = err instanceof Error ? err.message : String(err ?? "");
  const lower = rawMessage.toLowerCase();

  if (
    lower.includes("max_write_operations_per_minute") ||
    lower.includes("max_write_operations_per_hour")
  ) {
    return "Chrome sync rate limit reached (too many writes per minute). Please wait a moment and try again.";
  }

  if (lower.includes("quota_bytes_per_item")) {
    return "Synced storage item size limit exceeded (8,192 bytes per item). Shorten long names or remove unused entries.";
  }

  if (lower.includes("quota_bytes") || lower.includes("quota")) {
    return "Chrome synced storage quota exceeded (102,400 bytes max). Remove some games before adding or importing more.";
  }

  return rawMessage || "Failed to save changes to Chrome synced storage.";
}

let syncLockChain: Promise<void> = Promise.resolve();

/**
 * Serializes read-modify-write operations on `chrome.storage.sync` in-process
 * so concurrent updates cannot clobber each other.
 */
export function withSyncLock<T>(fn: () => Promise<T>): Promise<T> {
  const run = syncLockChain.then(fn, fn);
  syncLockChain = run.then(
    () => undefined,
    () => undefined
  );
  return run;
}

const utf8Encoder = new TextEncoder();

function shardKey(index: number): string {
  return `${GAMES_SHARD_PREFIX}${index}`;
}

function utf8ByteLength(value: string): number {
  return utf8Encoder.encode(value).byteLength;
}

export function sanitizeGamePreference(entry: GamePreference): GamePreference {
  const key = entry.key.trim().slice(0, MAX_KEY_LENGTH);
  const displayName = entry.displayName.trim().slice(0, MAX_DISPLAY_NAME_LENGTH);

  const sanitized: GamePreference = {
    key,
    displayName: displayName || key,
    status: entry.status,
    updatedAt:
      typeof entry.updatedAt === "number" && Number.isFinite(entry.updatedAt)
        ? entry.updatedAt
        : Date.now()
  };

  if (typeof entry.twitchGameId === "string") {
    const trimmedId = entry.twitchGameId
      .trim()
      .slice(0, MAX_TWITCH_GAME_ID_LENGTH);
    if (trimmedId) {
      sanitized.twitchGameId = trimmedId;
    }
  }

  if (typeof entry.slug === "string") {
    const trimmedSlug = entry.slug.trim().slice(0, MAX_METADATA_FIELD_LENGTH);
    if (trimmedSlug) {
      sanitized.slug = trimmedSlug;
    }
  }

  return sanitized;
}

/**
 * Packs game preference entries into deterministic UTF-8 size-bounded shards
 * safely below Chrome's 8192-byte `QUOTA_BYTES_PER_ITEM` limit.
 */
export function packShards(
  entries: GamePreference[],
  maxBytes: number = MAX_SHARD_BYTES
): GamePreference[][] {
  if (entries.length === 0) {
    return [];
  }

  const deduped = new Map<string, GamePreference>();
  for (const rawEntry of entries) {
    if (!rawEntry || typeof rawEntry.key !== "string") {
      continue;
    }
    const sanitized = sanitizeGamePreference(rawEntry);
    if (!sanitized.key) {
      continue;
    }
    deduped.set(sanitized.key, sanitized);
  }

  const sorted = Array.from(deduped.values()).sort((a, b) =>
    a.key < b.key ? -1 : a.key > b.key ? 1 : 0
  );

  if (sorted.length === 0) {
    return [];
  }

  const shards: GamePreference[][] = [];
  let current: GamePreference[] = [];

  for (const entry of sorted) {
    const nextShardIndex = shards.length;
    const keyBytes = utf8ByteLength(shardKey(nextShardIndex));

    const singleSerialized = JSON.stringify([entry]);
    const singleValueBytes = utf8ByteLength(singleSerialized);
    if (
      singleValueBytes > maxBytes ||
      keyBytes + singleValueBytes >= MAX_SYNC_ITEM_BYTES
    ) {
      throw new SyncQuotaError(
        `Game preference "${entry.displayName}" exceeds the Chrome sync per-item size limit.`
      );
    }

    const candidate = [...current, entry];
    const candidateValueBytes = utf8ByteLength(JSON.stringify(candidate));
    if (
      candidateValueBytes <= maxBytes &&
      keyBytes + candidateValueBytes < MAX_SYNC_ITEM_BYTES
    ) {
      current = candidate;
      continue;
    }

    if (current.length > 0) {
      shards.push(current);
    }

    const afterPushKeyBytes = utf8ByteLength(shardKey(shards.length));
    if (afterPushKeyBytes + singleValueBytes >= MAX_SYNC_ITEM_BYTES) {
      throw new SyncQuotaError(
        `Game preference "${entry.displayName}" exceeds the Chrome sync per-item size limit.`
      );
    }
    current = [entry];
  }

  if (current.length > 0) {
    shards.push(current);
  }

  return shards;
}

/**
 * Flattens shard arrays back into a key-indexed preference map.
 */
export function unpackShards(
  shards: GamePreference[][]
): Record<string, GamePreference> {
  const result: Record<string, GamePreference> = {};
  for (const shard of shards) {
    if (!Array.isArray(shard)) {
      continue;
    }
    for (const entry of shard) {
      if (!entry || typeof entry.key !== "string" || entry.key.length === 0) {
        continue;
      }
      result[entry.key] = entry;
    }
  }
  return result;
}

function normalizeSettings(raw: unknown): ExtensionSettings {
  if (!raw || typeof raw !== "object") {
    return { ...DEFAULT_SETTINGS };
  }
  const obj = raw as Partial<ExtensionSettings>;
  return {
    enableFiltering:
      typeof obj.enableFiltering === "boolean"
        ? obj.enableFiltering
        : DEFAULT_SETTINGS.enableFiltering,
    enableNotifications:
      typeof obj.enableNotifications === "boolean"
        ? obj.enableNotifications
        : DEFAULT_SETTINGS.enableNotifications,
    scanIntervalMinutes:
      typeof obj.scanIntervalMinutes === "number" &&
      Number.isFinite(obj.scanIntervalMinutes) &&
      obj.scanIntervalMinutes >= 0
        ? obj.scanIntervalMinutes
        : DEFAULT_SETTINGS.scanIntervalMinutes
  };
}

export interface GameMetadataPatch {
  key: string;
  twitchGameId?: string;
  slug?: string;
  updatedAt?: number;
}

async function migrateLegacySettingsUnlocked(): Promise<ExtensionSettings> {
  const stored = await chrome.storage.sync.get([
    SETTINGS_KEY,
    ...LEGACY_SETTINGS_KEYS
  ]);

  if (stored[SETTINGS_KEY] && typeof stored[SETTINGS_KEY] === "object") {
    return normalizeSettings(stored[SETTINGS_KEY]);
  }

  const legacyToRemove: string[] = [];
  const migrated: ExtensionSettings = { ...DEFAULT_SETTINGS };

  if (typeof stored.enableFiltering === "boolean") {
    migrated.enableFiltering = stored.enableFiltering;
  }
  if ("enableFiltering" in stored) {
    legacyToRemove.push("enableFiltering");
  }

  if (typeof stored.enableNotifications === "boolean") {
    migrated.enableNotifications = stored.enableNotifications;
  }
  if ("enableNotifications" in stored) {
    legacyToRemove.push("enableNotifications");
  }

  await chrome.storage.sync.set({ [SETTINGS_KEY]: migrated });

  if (legacyToRemove.length > 0) {
    await chrome.storage.sync.remove(legacyToRemove);
  }

  return migrated;
}

async function readSettingsUnlocked(): Promise<ExtensionSettings> {
  const stored = await chrome.storage.sync.get([
    SETTINGS_KEY,
    ...LEGACY_SETTINGS_KEYS
  ]);

  if (stored[SETTINGS_KEY] && typeof stored[SETTINGS_KEY] === "object") {
    return normalizeSettings(stored[SETTINGS_KEY]);
  }

  const hasLegacy = LEGACY_SETTINGS_KEYS.some((key) => key in stored);
  if (hasLegacy) {
    return migrateLegacySettingsUnlocked();
  }

  return { ...DEFAULT_SETTINGS };
}

/**
 * Migrates legacy v0.1.0 top-level `enableFiltering` and `enableNotifications`
 * keys into `tdt_settings` when `tdt_settings` is absent.
 */
export async function migrateLegacySettings(): Promise<ExtensionSettings> {
  return withSyncLock(() => migrateLegacySettingsUnlocked());
}

export async function getSettings(): Promise<ExtensionSettings> {
  const stored = await chrome.storage.sync.get([
    SETTINGS_KEY,
    ...LEGACY_SETTINGS_KEYS
  ]);

  if (stored[SETTINGS_KEY] && typeof stored[SETTINGS_KEY] === "object") {
    return normalizeSettings(stored[SETTINGS_KEY]);
  }

  const hasLegacy = LEGACY_SETTINGS_KEYS.some((key) => key in stored);
  if (hasLegacy) {
    return migrateLegacySettings();
  }

  return { ...DEFAULT_SETTINGS };
}

export async function saveSettings(
  partial: Partial<ExtensionSettings>
): Promise<ExtensionSettings> {
  return withSyncLock(async () => {
    const current = await readSettingsUnlocked();
    const next = normalizeSettings({ ...current, ...partial });
    await chrome.storage.sync.set({ [SETTINGS_KEY]: next });
    return next;
  });
}

export async function resetSettings(): Promise<ExtensionSettings> {
  return withSyncLock(async () => {
    const defaults = { ...DEFAULT_SETTINGS };
    await chrome.storage.sync.set({ [SETTINGS_KEY]: defaults });
    return defaults;
  });
}

async function readGamesMetaUnlocked(): Promise<GamesMeta | undefined> {
  const stored = await chrome.storage.sync.get(GAMES_META_KEY);
  const meta = stored[GAMES_META_KEY] as GamesMeta | undefined;
  if (
    !meta ||
    typeof meta !== "object" ||
    typeof meta.shardCount !== "number" ||
    meta.shardCount < 0
  ) {
    return undefined;
  }
  return meta;
}

async function readGamePreferencesUnlocked(): Promise<
  Record<string, GamePreference>
> {
  const meta = await readGamesMetaUnlocked();
  if (!meta || meta.shardCount === 0) {
    return {};
  }

  const keys: string[] = [];
  for (let i = 0; i < meta.shardCount; i += 1) {
    keys.push(shardKey(i));
  }

  const stored = await chrome.storage.sync.get(keys);
  const shards: GamePreference[][] = keys.map((key) => {
    const value = stored[key];
    return Array.isArray(value) ? (value as GamePreference[]) : [];
  });

  return unpackShards(shards);
}

export async function getGamePreferences(): Promise<
  Record<string, GamePreference>
> {
  return readGamePreferencesUnlocked();
}

async function writeGamePreferencesUnlocked(
  entries: GamePreference[]
): Promise<Record<string, GamePreference>> {
  const [prevMeta, currentSettings] = await Promise.all([
    readGamesMetaUnlocked(),
    readSettingsUnlocked()
  ]);
  const prevShardCount = prevMeta?.shardCount ?? 0;

  const shards = packShards(entries, MAX_SHARD_BYTES);
  const nextMeta: GamesMeta = {
    version: 2,
    shardCount: shards.length,
    updatedAt: Date.now()
  };

  let totalBytes =
    utf8ByteLength(SETTINGS_KEY + JSON.stringify(currentSettings)) +
    utf8ByteLength(GAMES_META_KEY + JSON.stringify(nextMeta));

  const payload: Record<string, unknown> = {
    [GAMES_META_KEY]: nextMeta
  };
  for (let i = 0; i < shards.length; i += 1) {
    const key = shardKey(i);
    const serialized = JSON.stringify(shards[i]);
    const itemBytes = utf8ByteLength(key + serialized);
    if (itemBytes >= MAX_SYNC_ITEM_BYTES) {
      throw new SyncQuotaError(
        `Synced storage item "${key}" exceeds the ${MAX_SYNC_ITEM_BYTES}-byte per-item limit.`
      );
    }
    totalBytes += itemBytes;
    payload[key] = shards[i];
  }

  if (totalBytes > MAX_SYNC_TOTAL_BYTES) {
    throw new SyncQuotaError(
      `Synced storage quota exceeded (${totalBytes} / ${MAX_SYNC_TOTAL_BYTES} bytes). Remove unused games before saving.`
    );
  }

  await chrome.storage.sync.set(payload);

  if (prevShardCount > shards.length) {
    const staleKeys: string[] = [];
    for (let i = shards.length; i < prevShardCount; i += 1) {
      staleKeys.push(shardKey(i));
    }
    await chrome.storage.sync.remove(staleKeys);
  }

  return unpackShards(shards);
}

export async function setGamePreference(
  entry: GamePreference
): Promise<Record<string, GamePreference>> {
  return withSyncLock(async () => {
    const current = await readGamePreferencesUnlocked();
    const sanitized = sanitizeGamePreference(entry);
    if (!sanitized.key) {
      return current;
    }
    current[sanitized.key] = sanitized;
    return writeGamePreferencesUnlocked(Object.values(current));
  });
}

export async function removeGamePreference(
  key: string
): Promise<Record<string, GamePreference>> {
  return withSyncLock(async () => {
    const current = await readGamePreferencesUnlocked();
    if (!(key in current)) {
      return current;
    }
    delete current[key];
    return writeGamePreferencesUnlocked(Object.values(current));
  });
}

export async function replaceAllGamePreferences(
  entries: GamePreference[]
): Promise<Record<string, GamePreference>> {
  return withSyncLock(() => writeGamePreferencesUnlocked(entries));
}

export async function mergeGamePreferences(
  entries: GamePreference[]
): Promise<Record<string, GamePreference>> {
  return withSyncLock(async () => {
    const current = await readGamePreferencesUnlocked();
    for (const rawEntry of entries) {
      if (!rawEntry || typeof rawEntry.key !== "string") {
        continue;
      }
      const sanitized = sanitizeGamePreference(rawEntry);
      if (!sanitized.key) {
        continue;
      }
      current[sanitized.key] = sanitized;
    }
    return writeGamePreferencesUnlocked(Object.values(current));
  });
}

/**
 * Applies metadata patches (`twitchGameId`, `slug`) only to preferences that
 * still exist in current synced storage, preventing stale scans from
 * resurrecting games deleted while a scan was in flight.
 */
export async function patchExistingGamePreferences(
  patches: GameMetadataPatch[]
): Promise<Record<string, GamePreference>> {
  if (patches.length === 0) {
    return getGamePreferences();
  }

  return withSyncLock(async () => {
    const current = await readGamePreferencesUnlocked();
    let changed = false;

    for (const patch of patches) {
      if (!patch || typeof patch.key !== "string") {
        continue;
      }

      let target: GamePreference | undefined = current[patch.key];
      if (!target && patch.twitchGameId) {
        target = Object.values(current).find(
          (entry) => entry.twitchGameId === patch.twitchGameId
        );
      }

      if (!target) {
        continue;
      }

      const nextGameId =
        !target.twitchGameId && patch.twitchGameId
          ? patch.twitchGameId.trim().slice(0, MAX_TWITCH_GAME_ID_LENGTH)
          : undefined;
      const nextSlug =
        !target.slug && patch.slug
          ? patch.slug.trim().slice(0, MAX_METADATA_FIELD_LENGTH)
          : undefined;

      if (!nextGameId && !nextSlug) {
        continue;
      }

      current[target.key] = sanitizeGamePreference({
        ...target,
        ...(nextGameId ? { twitchGameId: nextGameId } : {}),
        ...(nextSlug ? { slug: nextSlug } : {}),
        updatedAt:
          typeof patch.updatedAt === "number" && Number.isFinite(patch.updatedAt)
            ? patch.updatedAt
            : Date.now()
      });
      changed = true;
    }

    if (!changed) {
      return current;
    }

    return writeGamePreferencesUnlocked(Object.values(current));
  });
}

export async function getCampaignCache(): Promise<CampaignCache | null> {
  const stored = await chrome.storage.local.get(CAMPAIGN_CACHE_KEY);
  const cache = stored[CAMPAIGN_CACHE_KEY];
  if (!cache || typeof cache !== "object") {
    return null;
  }
  return cache as CampaignCache;
}

export async function saveCampaignCache(cache: CampaignCache): Promise<void> {
  await chrome.storage.local.set({ [CAMPAIGN_CACHE_KEY]: cache });
}

function pruneNotifiedMap(
  raw: unknown,
  nowMs: number
): Record<string, number> {
  const pruned: Record<string, number> = {};
  if (!raw || typeof raw !== "object") {
    return pruned;
  }

  const cutoff = nowMs - NOTIFIED_TTL_MS;
  for (const [campaignId, notifiedAt] of Object.entries(
    raw as Record<string, unknown>
  )) {
    if (
      typeof notifiedAt === "number" &&
      Number.isFinite(notifiedAt) &&
      notifiedAt >= cutoff
    ) {
      pruned[campaignId] = notifiedAt;
    }
  }
  return pruned;
}

export async function getNotifiedCampaignIds(
  nowMs: number = Date.now()
): Promise<Record<string, number>> {
  const stored = await chrome.storage.local.get(NOTIFIED_CAMPAIGNS_KEY);
  return pruneNotifiedMap(stored[NOTIFIED_CAMPAIGNS_KEY], nowMs);
}

export async function markCampaignsNotified(
  ids: string[],
  nowMs: number = Date.now()
): Promise<Record<string, number>> {
  const current = await getNotifiedCampaignIds(nowMs);
  for (const id of ids) {
    if (id) {
      current[id] = nowMs;
    }
  }
  await chrome.storage.local.set({ [NOTIFIED_CAMPAIGNS_KEY]: current });
  return current;
}

export function onStorageChanged(
  cb: (
    changes: Record<string, chrome.storage.StorageChange>,
    areaName: string
  ) => void
): () => void {
  chrome.storage.onChanged.addListener(cb);
  return () => {
    chrome.storage.onChanged.removeListener(cb);
  };
}
