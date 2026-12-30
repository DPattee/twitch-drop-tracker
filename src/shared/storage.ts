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
export const CAMPAIGN_CACHE_INCOGNITO_KEY = "tdt_campaign_cache_incognito";
export const NOTIFIED_CAMPAIGNS_KEY = "tdt_notified_campaigns";
export const NOTIFIED_CAMPAIGNS_INCOGNITO_KEY = "tdt_notified_campaigns_incognito";

export function isIncognitoContext(): boolean {
  return Boolean(
    typeof chrome !== "undefined" &&
      chrome.extension &&
      chrome.extension.inIncognitoContext
  );
}

export function getCampaignCacheKey(): string {
  return isIncognitoContext() ? CAMPAIGN_CACHE_INCOGNITO_KEY : CAMPAIGN_CACHE_KEY;
}

export function getNotifiedCampaignsKey(): string {
  return isIncognitoContext()
    ? NOTIFIED_CAMPAIGNS_INCOGNITO_KEY
    : NOTIFIED_CAMPAIGNS_KEY;
}

export const LEGACY_SETTINGS_KEYS = [
  "enableFiltering",
  "enableNotifications"
] as const;

export const ALLOWED_SCAN_INTERVALS = [0, 15, 30, 60] as const;

export const DEFAULT_SETTINGS: ExtensionSettings = {
  enableFiltering: true,
  enableNotifications: false,
  scanIntervalMinutes: 30
};

/**
 * Clamps/maps arbitrary scan intervals onto the allowed selector values
 * (`0` manual only, or nearest of `15 | 30 | 60` for positive numbers).
 */
export function normalizeScanInterval(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    return DEFAULT_SETTINGS.scanIntervalMinutes;
  }
  if (value === 0) {
    return 0;
  }
  if (value < 22.5) {
    return 15;
  }
  if (value < 45) {
    return 30;
  }
  return 60;
}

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

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function hasOwn(obj: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

function getOwnProp<T>(obj: Record<string, T>, key: string): T | undefined {
  return hasOwn(obj, key) ? obj[key] : undefined;
}

function setOwnProp<T>(obj: Record<string, T>, key: string, value: T): void {
  if (key === "__proto__") {
    Object.defineProperty(obj, key, {
      value,
      enumerable: true,
      configurable: true,
      writable: true
    });
  } else {
    obj[key] = value;
  }
}

export function sanitizeGamePreference(entry: GamePreference): GamePreference {
  const key =
    typeof entry.key === "string" ? entry.key.trim().slice(0, MAX_KEY_LENGTH) : "";
  const displayName =
    typeof entry.displayName === "string"
      ? entry.displayName.trim().slice(0, MAX_DISPLAY_NAME_LENGTH)
      : "";
  const status = entry.status === "ignored" ? "ignored" : "followed";

  const sanitized: GamePreference = {
    key,
    displayName: displayName || key,
    status,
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
 * safely below Chrome's 8192-byte `QUOTA_BYTES_PER_ITEM` limit in O(N log N) time
 * (O(N) serialization work, computing each entry's UTF-8 byte length once).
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
  let currentValueBytes = 0;
  let currentKeyBytes = utf8ByteLength(shardKey(0));

  for (const entry of sorted) {
    const entryBytes = utf8ByteLength(JSON.stringify(entry));
    // JSON.stringify([e1, ..., ek]) has exact byte length: 2 ("[]") + sum(entryBytes) + (k - 1) (",")
    const singleValueBytes = 2 + entryBytes;
    if (
      singleValueBytes > maxBytes ||
      currentKeyBytes + singleValueBytes >= MAX_SYNC_ITEM_BYTES
    ) {
      throw new SyncQuotaError(
        `Game preference "${entry.displayName}" exceeds the Chrome sync per-item size limit.`
      );
    }

    if (current.length === 0) {
      current = [entry];
      currentValueBytes = singleValueBytes;
      continue;
    }

    const nextValueBytes = currentValueBytes + 1 + entryBytes;
    if (
      nextValueBytes <= maxBytes &&
      currentKeyBytes + nextValueBytes < MAX_SYNC_ITEM_BYTES
    ) {
      current.push(entry);
      currentValueBytes = nextValueBytes;
      continue;
    }

    shards.push(current);
    const nextKeyBytes = utf8ByteLength(shardKey(shards.length));
    if (nextKeyBytes + singleValueBytes >= MAX_SYNC_ITEM_BYTES) {
      throw new SyncQuotaError(
        `Game preference "${entry.displayName}" exceeds the Chrome sync per-item size limit.`
      );
    }
    current = [entry];
    currentValueBytes = singleValueBytes;
    currentKeyBytes = nextKeyBytes;
  }

  if (current.length > 0) {
    shards.push(current);
  }

  return shards;
}

/**
 * Flattens shard arrays back into a key-indexed preference map,
 * tolerating malformed shard arrays or corrupted entries.
 */
export function unpackShards(
  shards: GamePreference[][]
): Record<string, GamePreference> {
  const result: Record<string, GamePreference> = {};
  if (!Array.isArray(shards)) {
    return result;
  }
  for (const shard of shards) {
    if (!Array.isArray(shard)) {
      continue;
    }
    for (const entry of shard) {
      if (
        !isPlainRecord(entry) ||
        typeof entry.key !== "string" ||
        entry.key.length === 0
      ) {
        continue;
      }
      if (entry.status !== "followed" && entry.status !== "ignored") {
        continue;
      }
      if (
        typeof entry.displayName === "string" &&
        typeof entry.updatedAt === "number" &&
        Number.isFinite(entry.updatedAt)
      ) {
        setOwnProp(result, entry.key, entry as unknown as GamePreference);
      } else {
        const sanitized = sanitizeGamePreference(entry as unknown as GamePreference);
        if (sanitized.key) {
          setOwnProp(result, sanitized.key, sanitized);
        }
      }
    }
  }
  return result;
}

function pickPreferredEntry(
  existing: GamePreference,
  incoming: GamePreference
): GamePreference {
  if (incoming.updatedAt >= existing.updatedAt) {
    return sanitizeGamePreference({
      ...incoming,
      ...(!incoming.twitchGameId && existing.twitchGameId
        ? { twitchGameId: existing.twitchGameId }
        : {}),
      ...(!incoming.slug && existing.slug ? { slug: existing.slug } : {})
    });
  }

  return sanitizeGamePreference({
    ...existing,
    ...(!existing.twitchGameId && incoming.twitchGameId
      ? { twitchGameId: incoming.twitchGameId }
      : {}),
    ...(!existing.slug && incoming.slug ? { slug: incoming.slug } : {})
  });
}

/**
 * Deduplicates game preference records by `key` and non-empty `twitchGameId`,
 * keeping the entry with the newest `updatedAt` and inheriting missing metadata.
 */
export function dedupePreferencesByTwitchGameId(
  entries: GamePreference[]
): GamePreference[] {
  const byKey = new Map<string, GamePreference>();
  const keyByGameId = new Map<string, string>();

  const removeFromMaps = (entryKey: string): void => {
    const existing = byKey.get(entryKey);
    if (!existing) {
      return;
    }
    byKey.delete(entryKey);
    if (
      existing.twitchGameId &&
      keyByGameId.get(existing.twitchGameId) === entryKey
    ) {
      keyByGameId.delete(existing.twitchGameId);
    }
  };

  for (const rawEntry of entries) {
    if (!rawEntry || typeof rawEntry.key !== "string") {
      continue;
    }
    const sanitized = sanitizeGamePreference(rawEntry);
    if (!sanitized.key) {
      continue;
    }

    let winner = sanitized;
    const sameKeyExisting = byKey.get(winner.key);
    if (sameKeyExisting) {
      winner = pickPreferredEntry(sameKeyExisting, winner);
      removeFromMaps(sameKeyExisting.key);
    }

    if (winner.twitchGameId) {
      const sameIdKey = keyByGameId.get(winner.twitchGameId);
      if (sameIdKey && sameIdKey !== winner.key) {
        const sameIdExisting = byKey.get(sameIdKey);
        if (sameIdExisting) {
          winner = pickPreferredEntry(sameIdExisting, winner);
          removeFromMaps(sameIdKey);
          const displacedSameKey = byKey.get(winner.key);
          if (displacedSameKey) {
            winner = pickPreferredEntry(displacedSameKey, winner);
            removeFromMaps(displacedSameKey.key);
          }
        }
      }
    }

    byKey.set(winner.key, winner);
    if (winner.twitchGameId) {
      keyByGameId.set(winner.twitchGameId, winner.key);
    }
  }

  return Array.from(byKey.values());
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
    scanIntervalMinutes: normalizeScanInterval(obj.scanIntervalMinutes)
  };
}

export interface GameMetadataPatch {
  key: string;
  displayName?: string;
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

function parseGamesMeta(raw: unknown): GamesMeta | undefined {
  if (
    !isPlainRecord(raw) ||
    typeof raw.shardCount !== "number" ||
    !Number.isInteger(raw.shardCount) ||
    raw.shardCount < 0
  ) {
    return undefined;
  }
  return {
    version: 2,
    shardCount: raw.shardCount,
    updatedAt:
      typeof raw.updatedAt === "number" && Number.isFinite(raw.updatedAt)
        ? raw.updatedAt
        : 0
  };
}

interface SyncBundle {
  settings: ExtensionSettings;
  needsSettingsWrite: boolean;
  legacyKeysToRemove: string[];
  meta: GamesMeta | undefined;
  prefs: Record<string, GamePreference>;
  existingShards: Record<string, unknown>;
}

const MAX_CONTIGUOUS_SHARD_SCAN = 512;

async function readSyncBundleUnlocked(): Promise<SyncBundle> {
  const stored = await chrome.storage.sync.get(null);

  let settings: ExtensionSettings;
  let needsSettingsWrite = false;
  const legacyKeysToRemove: string[] = [];

  if (isPlainRecord(stored[SETTINGS_KEY])) {
    settings = normalizeSettings(stored[SETTINGS_KEY]);
  } else {
    const hasLegacy = LEGACY_SETTINGS_KEYS.some((key) => key in stored);
    settings = { ...DEFAULT_SETTINGS };
    if (hasLegacy) {
      needsSettingsWrite = true;
      if (typeof stored.enableFiltering === "boolean") {
        settings.enableFiltering = stored.enableFiltering;
      }
      if ("enableFiltering" in stored) {
        legacyKeysToRemove.push("enableFiltering");
      }
      if (typeof stored.enableNotifications === "boolean") {
        settings.enableNotifications = stored.enableNotifications;
      }
      if ("enableNotifications" in stored) {
        legacyKeysToRemove.push("enableNotifications");
      }
    }
  }

  const meta = parseGamesMeta(stored[GAMES_META_KEY]);
  const existingShards: Record<string, unknown> = {};
  const shards: GamePreference[][] = [];

  if (meta && meta.shardCount > 0) {
    if (meta.shardCount <= MAX_CONTIGUOUS_SHARD_SCAN) {
      for (let i = 0; i < meta.shardCount; i += 1) {
        const key = shardKey(i);
        const value = stored[key];
        if (value !== undefined) {
          existingShards[key] = value;
        }
        shards.push(Array.isArray(value) ? (value as GamePreference[]) : []);
      }
    } else {
      for (const [k, value] of Object.entries(stored)) {
        if (!k.startsWith(GAMES_SHARD_PREFIX)) {
          continue;
        }
        const suffix = k.slice(GAMES_SHARD_PREFIX.length);
        if (!/^\d+$/.test(suffix)) {
          continue;
        }
        const idx = Number(suffix);
        if (idx >= 0 && idx < meta.shardCount) {
          existingShards[k] = value;
          if (Array.isArray(value)) {
            shards.push(value as GamePreference[]);
          }
        }
      }
    }
  }

  return {
    settings,
    needsSettingsWrite,
    legacyKeysToRemove,
    meta,
    prefs: unpackShards(shards),
    existingShards
  };
}

export async function getGamePreferences(): Promise<
  Record<string, GamePreference>
> {
  const bundle = await readSyncBundleUnlocked();
  return bundle.prefs;
}

async function writeGamePreferencesUnlocked(
  entries: GamePreference[],
  preloadedBundle?: SyncBundle
): Promise<Record<string, GamePreference>> {
  const bundle = preloadedBundle ?? (await readSyncBundleUnlocked());
  const prevMeta = bundle.meta;
  const currentSettings = bundle.settings;
  const existingShards = bundle.existingShards;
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

  const payload: Record<string, unknown> = {};
  let hasChangedShard = false;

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

    const existingValue = existingShards[key];
    const existingSerialized =
      Array.isArray(existingValue) ? JSON.stringify(existingValue) : null;
    if (existingSerialized !== serialized) {
      payload[key] = shards[i];
      hasChangedShard = true;
    }
  }

  if (totalBytes > MAX_SYNC_TOTAL_BYTES) {
    throw new SyncQuotaError(
      `Synced storage quota exceeded (${totalBytes} / ${MAX_SYNC_TOTAL_BYTES} bytes). Remove unused games before saving.`
    );
  }

  const staleKeys: string[] = [];
  if (prevShardCount > shards.length) {
    if (prevShardCount <= MAX_CONTIGUOUS_SHARD_SCAN) {
      for (let i = shards.length; i < prevShardCount; i += 1) {
        staleKeys.push(shardKey(i));
      }
    } else {
      for (const existingKey of Object.keys(existingShards)) {
        const suffix = existingKey.slice(GAMES_SHARD_PREFIX.length);
        const idx = Number(suffix);
        if (Number.isInteger(idx) && idx >= shards.length) {
          staleKeys.push(existingKey);
        }
      }
    }
  }

  const hasStaleShards = staleKeys.length > 0;
  if (hasStaleShards) {
    // Clear tail shards in the same `set` batch as the updated metadata so a
    // cold-wake service worker sees their `oldValue` in `onStorageChanged`
    // before the follow-up `remove` deletes them (preventing false re-seeding).
    for (const staleKey of staleKeys) {
      payload[staleKey] = [];
    }
  }
  if (!prevMeta || hasChangedShard || hasStaleShards) {
    payload[GAMES_META_KEY] = nextMeta;
  }
  if (bundle.needsSettingsWrite) {
    payload[SETTINGS_KEY] = currentSettings;
  }

  if (Object.keys(payload).length > 0) {
    await chrome.storage.sync.set(payload);
  }

  const keysToRemove =
    bundle.legacyKeysToRemove.length > 0
      ? [...staleKeys, ...bundle.legacyKeysToRemove]
      : staleKeys;
  if (keysToRemove.length > 0) {
    await chrome.storage.sync.remove(keysToRemove);
  }

  return unpackShards(shards);
}

function buildGameIdIndex(
  prefs: Record<string, GamePreference>
): Map<string, Set<string>> {
  const index = new Map<string, Set<string>>();
  for (const entry of Object.values(prefs)) {
    if (!entry.twitchGameId) {
      continue;
    }
    let keys = index.get(entry.twitchGameId);
    if (!keys) {
      keys = new Set<string>();
      index.set(entry.twitchGameId, keys);
    }
    keys.add(entry.key);
  }
  return index;
}

function indexAddPref(
  index: Map<string, Set<string>>,
  entry: GamePreference
): void {
  if (!entry.twitchGameId) {
    return;
  }
  let keys = index.get(entry.twitchGameId);
  if (!keys) {
    keys = new Set<string>();
    index.set(entry.twitchGameId, keys);
  }
  keys.add(entry.key);
}

function indexRemovePref(
  index: Map<string, Set<string>>,
  entry: GamePreference | undefined
): void {
  if (!entry?.twitchGameId) {
    return;
  }
  const keys = index.get(entry.twitchGameId);
  if (!keys) {
    return;
  }
  keys.delete(entry.key);
  if (keys.size === 0) {
    index.delete(entry.twitchGameId);
  }
}

type PendingPrefMutation =
  | { kind: "set"; entry: GamePreference }
  | { kind: "remove"; key: string };

interface QueuedPrefMutation {
  mutation: PendingPrefMutation;
  resolve: (value: Record<string, GamePreference>) => void;
  reject: (err: unknown) => void;
}

let pendingPrefMutations: QueuedPrefMutation[] = [];
let prefFlushScheduled = false;

function applyPrefMutation(
  current: Record<string, GamePreference>,
  idIndex: Map<string, Set<string>>,
  mutation: PendingPrefMutation
): boolean {
  if (mutation.kind === "remove") {
    const existing = getOwnProp(current, mutation.key);
    if (!existing) {
      return false;
    }
    indexRemovePref(idIndex, existing);
    delete current[mutation.key];
    return true;
  }

  const sanitized = sanitizeGamePreference(mutation.entry);
  if (!sanitized.key) {
    return false;
  }

  const existingSameKey = getOwnProp(current, sanitized.key);
  const resolvedTwitchGameId =
    sanitized.twitchGameId ?? existingSameKey?.twitchGameId;
  let inheritedSlug = sanitized.slug ?? existingSameKey?.slug;

  if (resolvedTwitchGameId) {
    const indexedKeys = idIndex.get(resolvedTwitchGameId);
    if (indexedKeys) {
      for (const existingKey of Array.from(indexedKeys)) {
        if (existingKey === sanitized.key) {
          continue;
        }
        const existingEntry = getOwnProp(current, existingKey);
        if (existingEntry) {
          if (!inheritedSlug && existingEntry.slug) {
            inheritedSlug = existingEntry.slug;
          }
          indexRemovePref(idIndex, existingEntry);
          delete current[existingKey];
        }
      }
    }
  }

  if (existingSameKey) {
    indexRemovePref(idIndex, existingSameKey);
  }

  const nextEntry = sanitizeGamePreference({
    ...sanitized,
    ...(resolvedTwitchGameId ? { twitchGameId: resolvedTwitchGameId } : {}),
    ...(inheritedSlug ? { slug: inheritedSlug } : {})
  });
  setOwnProp(current, nextEntry.key, nextEntry);
  indexAddPref(idIndex, nextEntry);
  return true;
}

function enqueuePrefMutation(
  mutation: PendingPrefMutation
): Promise<Record<string, GamePreference>> {
  return new Promise<Record<string, GamePreference>>((resolve, reject) => {
    pendingPrefMutations.push({ mutation, resolve, reject });
    if (prefFlushScheduled) {
      return;
    }
    prefFlushScheduled = true;

    void withSyncLock(async () => {
      const batch = pendingPrefMutations;
      pendingPrefMutations = [];
      prefFlushScheduled = false;

      try {
        const bundle = await readSyncBundleUnlocked();
        const current = bundle.prefs;
        const idIndex = buildGameIdIndex(current);
        let changed = false;
        for (const item of batch) {
          if (applyPrefMutation(current, idIndex, item.mutation)) {
            changed = true;
          }
        }
        const finalPrefs = changed
          ? await writeGamePreferencesUnlocked(Object.values(current), bundle)
          : current;
        for (const item of batch) {
          item.resolve(finalPrefs);
        }
      } catch (err) {
        for (const item of batch) {
          item.reject(err);
        }
      }
    });
  });
}

export async function setGamePreference(
  entry: GamePreference
): Promise<Record<string, GamePreference>> {
  return enqueuePrefMutation({ kind: "set", entry });
}

export async function removeGamePreference(
  key: string
): Promise<Record<string, GamePreference>> {
  return enqueuePrefMutation({ kind: "remove", key });
}

export async function replaceAllGamePreferences(
  entries: GamePreference[]
): Promise<Record<string, GamePreference>> {
  const deduped = dedupePreferencesByTwitchGameId(entries);
  return withSyncLock(() => writeGamePreferencesUnlocked(deduped));
}

export async function mergeGamePreferences(
  entries: GamePreference[]
): Promise<Record<string, GamePreference>> {
  return withSyncLock(async () => {
    const bundle = await readSyncBundleUnlocked();
    const current = bundle.prefs;
    const idIndex = buildGameIdIndex(current);
    const dedupedIncoming = dedupePreferencesByTwitchGameId(entries);

    for (const incoming of dedupedIncoming) {
      const existingByKey = getOwnProp(current, incoming.key);
      let existingById: GamePreference | undefined;
      const duplicateIdKeys: string[] = [];

      if (incoming.twitchGameId) {
        const indexedKeys = idIndex.get(incoming.twitchGameId);
        if (indexedKeys) {
          for (const candidateKey of indexedKeys) {
            const candidate = getOwnProp(current, candidateKey);
            if (!candidate) {
              continue;
            }
            if (!existingById || candidate.updatedAt > existingById.updatedAt) {
              existingById = candidate;
            }
            if (candidate.key !== incoming.key) {
              duplicateIdKeys.push(candidate.key);
            }
          }
        }
      }

      if (!existingByKey && !existingById) {
        setOwnProp(current, incoming.key, incoming);
        indexAddPref(idIndex, incoming);
        continue;
      }

      if (existingById && existingById.key !== incoming.key) {
        if (incoming.updatedAt >= existingById.updatedAt) {
          for (const dupKey of duplicateIdKeys) {
            indexRemovePref(idIndex, getOwnProp(current, dupKey));
            delete current[dupKey];
          }
          let winner = sanitizeGamePreference({
            ...incoming,
            ...(!incoming.slug && existingById.slug
              ? { slug: existingById.slug }
              : {})
          });
          if (existingByKey) {
            indexRemovePref(idIndex, existingByKey);
            winner = pickPreferredEntry(existingByKey, winner);
          }
          setOwnProp(current, winner.key, winner);
          indexAddPref(idIndex, winner);
        }
        continue;
      }

      const existing = existingByKey ?? existingById!;
      if (incoming.updatedAt >= existing.updatedAt) {
        indexRemovePref(idIndex, existing);
        const updated = sanitizeGamePreference({
          ...incoming,
          ...(!incoming.twitchGameId && existing.twitchGameId
            ? { twitchGameId: existing.twitchGameId }
            : {}),
          ...(!incoming.slug && existing.slug ? { slug: existing.slug } : {})
        });
        setOwnProp(current, existing.key, updated);
        indexAddPref(idIndex, updated);
      }
    }

    return writeGamePreferencesUnlocked(Object.values(current), bundle);
  });
}

/**
 * Applies metadata patches (`twitchGameId`, `slug`, and optional rename
 * `key` / `displayName`) only to preferences that still exist in current
 * synced storage, preventing stale scans from resurrecting deleted games
 * and deduplicating stale keys sharing the same `twitchGameId`.
 */
export async function patchExistingGamePreferences(
  patches: GameMetadataPatch[]
): Promise<Record<string, GamePreference>> {
  if (patches.length === 0) {
    return getGamePreferences();
  }

  return withSyncLock(async () => {
    const bundle = await readSyncBundleUnlocked();
    const current = bundle.prefs;
    const idIndex = buildGameIdIndex(current);
    let changed = false;

    for (const patch of patches) {
      if (!patch || typeof patch.key !== "string") {
        continue;
      }

      const trimmedPatchKey = patch.key.trim().slice(0, MAX_KEY_LENGTH);
      if (!trimmedPatchKey) {
        continue;
      }

      const normalizedPatchGameId =
        typeof patch.twitchGameId === "string"
          ? patch.twitchGameId.trim().slice(0, MAX_TWITCH_GAME_ID_LENGTH)
          : "";

      const matchingEntries: GamePreference[] = [];
      const seenKeys = new Set<string>();
      if (normalizedPatchGameId) {
        const indexedKeys = idIndex.get(normalizedPatchGameId);
        if (indexedKeys) {
          for (const candidateKey of indexedKeys) {
            const entry = getOwnProp(current, candidateKey);
            if (entry) {
              matchingEntries.push(entry);
              seenKeys.add(entry.key);
            }
          }
        }
      }

      const keyMatch = getOwnProp(current, trimmedPatchKey);
      if (
        keyMatch &&
        !seenKeys.has(keyMatch.key) &&
        (!normalizedPatchGameId ||
          !keyMatch.twitchGameId ||
          keyMatch.twitchGameId === normalizedPatchGameId)
      ) {
        matchingEntries.push(keyMatch);
      }

      let target: GamePreference | undefined;
      for (const candidate of matchingEntries) {
        if (!target) {
          target = candidate;
          continue;
        }
        if (candidate.updatedAt > target.updatedAt) {
          target = candidate;
        } else if (
          candidate.updatedAt === target.updatedAt &&
          candidate.key === trimmedPatchKey &&
          target.key !== trimmedPatchKey
        ) {
          target = candidate;
        }
      }

      if (!target) {
        continue;
      }

      const targetGameId = target.twitchGameId || normalizedPatchGameId;
      const isRename = Boolean(
        target.twitchGameId &&
          normalizedPatchGameId &&
          target.twitchGameId === normalizedPatchGameId &&
          trimmedPatchKey !== target.key
      );

      const finalKey = isRename ? trimmedPatchKey : target.key;
      const nextDisplayName =
        isRename && typeof patch.displayName === "string" && patch.displayName.trim()
          ? patch.displayName.trim().slice(0, MAX_DISPLAY_NAME_LENGTH)
          : target.displayName;

      const nextGameId =
        !target.twitchGameId && normalizedPatchGameId
          ? normalizedPatchGameId
          : undefined;
      const nextSlug =
        typeof patch.slug === "string" &&
        patch.slug.trim() &&
        (!target.slug || isRename)
          ? patch.slug.trim().slice(0, MAX_METADATA_FIELD_LENGTH)
          : undefined;

      const duplicateKeys: string[] = [];
      if (targetGameId) {
        const indexedKeys = idIndex.get(targetGameId);
        if (indexedKeys) {
          for (const existingKey of indexedKeys) {
            if (existingKey !== finalKey && hasOwn(current, existingKey)) {
              duplicateKeys.push(existingKey);
            }
          }
        }
      }

      if (
        !isRename &&
        !nextGameId &&
        !nextSlug &&
        duplicateKeys.length === 0
      ) {
        continue;
      }

      const inheritedSlug =
        nextSlug ??
        target.slug ??
        duplicateKeys
          .map((dupKey) => getOwnProp(current, dupKey)?.slug)
          .find((slug): slug is string => Boolean(slug));

      for (const dupKey of duplicateKeys) {
        indexRemovePref(idIndex, getOwnProp(current, dupKey));
        delete current[dupKey];
      }
      if (isRename) {
        indexRemovePref(idIndex, getOwnProp(current, target.key));
        delete current[target.key];
      } else {
        indexRemovePref(idIndex, getOwnProp(current, finalKey));
      }

      const updatedEntry = sanitizeGamePreference({
        ...target,
        key: finalKey,
        displayName: nextDisplayName,
        ...(nextGameId ? { twitchGameId: nextGameId } : {}),
        ...(inheritedSlug ? { slug: inheritedSlug } : {}),
        updatedAt:
          typeof patch.updatedAt === "number" && Number.isFinite(patch.updatedAt)
            ? patch.updatedAt
            : Date.now()
      });
      setOwnProp(current, finalKey, updatedEntry);
      indexAddPref(idIndex, updatedEntry);
      changed = true;
    }

    if (!changed) {
      return current;
    }

    return writeGamePreferencesUnlocked(Object.values(current), bundle);
  });
}

function isValidWatchDropStatus(
  drop: unknown
): drop is CampaignCache["campaigns"][number]["watchDrops"][number] {
  return (
    isPlainRecord(drop) &&
    typeof drop.id === "string" &&
    typeof drop.name === "string" &&
    typeof drop.requiredMinutesWatched === "number" &&
    Number.isFinite(drop.requiredMinutesWatched) &&
    typeof drop.currentMinutesWatched === "number" &&
    Number.isFinite(drop.currentMinutesWatched) &&
    typeof drop.isClaimed === "boolean" &&
    typeof drop.isCollected === "boolean"
  );
}

export async function getCampaignCache(): Promise<CampaignCache | null> {
  const key = getCampaignCacheKey();
  const stored = await chrome.storage.local.get(key);
  const raw = stored[key];
  if (!isPlainRecord(raw)) {
    return null;
  }

  const authState = raw.authState;
  if (
    authState !== "authenticated" &&
    authState !== "logged_out" &&
    authState !== "error"
  ) {
    return null;
  }

  const fetchedAt =
    typeof raw.fetchedAt === "number" && Number.isFinite(raw.fetchedAt)
      ? raw.fetchedAt
      : 0;

  const campaigns: CampaignCache["campaigns"] = [];
  if (Array.isArray(raw.campaigns)) {
    for (const item of raw.campaigns) {
      if (
        !isPlainRecord(item) ||
        typeof item.id !== "string" ||
        typeof item.name !== "string" ||
        typeof item.gameId !== "string" ||
        typeof item.gameKey !== "string" ||
        typeof item.gameName !== "string" ||
        typeof item.startAt !== "string" ||
        typeof item.endAt !== "string" ||
        (item.status !== "ACTIVE" &&
          item.status !== "UPCOMING" &&
          item.status !== "EXPIRED")
      ) {
        continue;
      }

      const rawDrops = item.watchDrops;
      let normalizedDrops: CampaignCache["campaigns"][number]["watchDrops"];
      let needsClone = false;

      if (!Array.isArray(rawDrops)) {
        normalizedDrops = [];
        needsClone = true;
      } else {
        const filteredDrops = rawDrops.filter(isValidWatchDropStatus);
        if (filteredDrops.length !== rawDrops.length) {
          normalizedDrops = filteredDrops;
          needsClone = true;
        } else {
          normalizedDrops = rawDrops;
        }
      }

      const rawSubCount = item.ignoredSubDropCount;
      const validSubCount =
        typeof rawSubCount === "number" && Number.isFinite(rawSubCount)
          ? rawSubCount
          : 0;
      if (validSubCount !== rawSubCount) {
        needsClone = true;
      }

      if (needsClone) {
        campaigns.push({
          ...(item as unknown as CampaignCache["campaigns"][number]),
          watchDrops: normalizedDrops,
          ignoredSubDropCount: validSubCount
        });
      } else {
        campaigns.push(item as unknown as CampaignCache["campaigns"][number]);
      }
    }
  }

  const normalized: CampaignCache = {
    fetchedAt,
    source: "gql",
    authState,
    campaigns
  };

  if (typeof raw.errorMessage === "string") {
    normalized.errorMessage = raw.errorMessage;
  }
  if (typeof raw.partialFailure === "boolean") {
    normalized.partialFailure = raw.partialFailure;
  }
  if (typeof raw.warningMessage === "string") {
    normalized.warningMessage = raw.warningMessage;
  }
  if (
    typeof raw.lastAttemptedAt === "number" &&
    Number.isFinite(raw.lastAttemptedAt)
  ) {
    normalized.lastAttemptedAt = raw.lastAttemptedAt;
  }
  if (typeof raw.lastErrorAt === "number" && Number.isFinite(raw.lastErrorAt)) {
    normalized.lastErrorAt = raw.lastErrorAt;
  }

  return normalized;
}

export async function saveCampaignCache(cache: CampaignCache): Promise<void> {
  await chrome.storage.local.set({ [getCampaignCacheKey()]: cache });
}

export function pruneNotifiedMap(
  raw: unknown,
  nowMs: number,
  activeCampaignIds?: Iterable<string>
): Record<string, number> {
  const pruned: Record<string, number> = {};
  if (!raw || typeof raw !== "object") {
    return pruned;
  }

  const activeSet = activeCampaignIds ? new Set(activeCampaignIds) : null;
  const cutoff = nowMs - NOTIFIED_TTL_MS;
  for (const [campaignId, notifiedAt] of Object.entries(
    raw as Record<string, unknown>
  )) {
    if (
      typeof notifiedAt === "number" &&
      Number.isFinite(notifiedAt) &&
      (notifiedAt >= cutoff || Boolean(activeSet?.has(campaignId)))
    ) {
      setOwnProp(pruned, campaignId, notifiedAt);
    }
  }
  return pruned;
}

export async function getNotifiedCampaignIds(
  nowMs: number = Date.now(),
  activeCampaignIds?: Iterable<string>
): Promise<Record<string, number>> {
  const key = getNotifiedCampaignsKey();
  const stored = await chrome.storage.local.get(key);
  return pruneNotifiedMap(stored[key], nowMs, activeCampaignIds);
}

let notifiedLockChain: Promise<void> = Promise.resolve();

/**
 * Serializes read-modify-write operations on `tdt_notified_campaigns` in
 * `chrome.storage.local` so concurrent scans and preference listeners do not
 * clobber each other's updates.
 */
export function withNotifiedLock<T>(fn: () => Promise<T>): Promise<T> {
  const run = notifiedLockChain.then(fn, fn);
  notifiedLockChain = run.then(
    () => undefined,
    () => undefined
  );
  return run;
}

export async function markCampaignsNotified(
  ids: string[],
  nowMs: number = Date.now(),
  activeCampaignIds?: Iterable<string>
): Promise<Record<string, number>> {
  return withNotifiedLock(async () => {
    const key = getNotifiedCampaignsKey();
    const current = await getNotifiedCampaignIds(nowMs, activeCampaignIds);
    for (const id of ids) {
      if (id) {
        setOwnProp(current, id, nowMs);
      }
    }
    await chrome.storage.local.set({ [key]: current });
    return current;
  });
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
