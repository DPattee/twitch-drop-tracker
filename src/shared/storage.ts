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

  let existingShards: Record<string, unknown> = {};
  if (prevShardCount > 0) {
    const existingKeys: string[] = [];
    for (let i = 0; i < prevShardCount; i += 1) {
      existingKeys.push(shardKey(i));
    }
    existingShards = await chrome.storage.sync.get(existingKeys);
  }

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

  const hasStaleShards = prevShardCount > shards.length;
  if (hasStaleShards) {
    // Clear tail shards in the same `set` batch as the updated metadata so a
    // cold-wake service worker sees their `oldValue` in `onStorageChanged`
    // before the follow-up `remove` deletes them (preventing false re-seeding).
    for (let i = shards.length; i < prevShardCount; i += 1) {
      payload[shardKey(i)] = [];
    }
  }
  if (!prevMeta || hasChangedShard || hasStaleShards) {
    payload[GAMES_META_KEY] = nextMeta;
  }

  if (Object.keys(payload).length > 0) {
    await chrome.storage.sync.set(payload);
  }

  if (hasStaleShards) {
    const staleKeys: string[] = [];
    for (let i = shards.length; i < prevShardCount; i += 1) {
      staleKeys.push(shardKey(i));
    }
    await chrome.storage.sync.remove(staleKeys);
  }

  return unpackShards(shards);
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
  mutation: PendingPrefMutation
): boolean {
  if (mutation.kind === "remove") {
    if (!(mutation.key in current)) {
      return false;
    }
    delete current[mutation.key];
    return true;
  }

  const sanitized = sanitizeGamePreference(mutation.entry);
  if (!sanitized.key) {
    return false;
  }

  let inheritedSlug = current[sanitized.key]?.slug;
  if (sanitized.twitchGameId) {
    for (const [existingKey, existingEntry] of Object.entries(current)) {
      if (
        existingEntry.twitchGameId === sanitized.twitchGameId &&
        existingKey !== sanitized.key
      ) {
        if (!inheritedSlug && existingEntry.slug) {
          inheritedSlug = existingEntry.slug;
        }
        delete current[existingKey];
      }
    }
  }

  current[sanitized.key] = sanitizeGamePreference({
    ...sanitized,
    ...(!sanitized.slug && inheritedSlug ? { slug: inheritedSlug } : {})
  });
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
        const current = await readGamePreferencesUnlocked();
        let changed = false;
        for (const item of batch) {
          if (applyPrefMutation(current, item.mutation)) {
            changed = true;
          }
        }
        const finalPrefs = changed
          ? await writeGamePreferencesUnlocked(Object.values(current))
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
    const current = await readGamePreferencesUnlocked();
    const dedupedIncoming = dedupePreferencesByTwitchGameId(entries);

    for (const incoming of dedupedIncoming) {
      const existingByKey = current[incoming.key];
      let existingById: GamePreference | undefined;
      const duplicateIdKeys: string[] = [];
      if (incoming.twitchGameId) {
        for (const candidate of Object.values(current)) {
          if (candidate.twitchGameId !== incoming.twitchGameId) {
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

      if (!existingByKey && !existingById) {
        current[incoming.key] = incoming;
        continue;
      }

      if (existingById && existingById.key !== incoming.key) {
        if (incoming.updatedAt >= existingById.updatedAt) {
          for (const dupKey of duplicateIdKeys) {
            delete current[dupKey];
          }
          let winner = sanitizeGamePreference({
            ...incoming,
            ...(!incoming.slug && existingById.slug
              ? { slug: existingById.slug }
              : {})
          });
          if (existingByKey) {
            winner = pickPreferredEntry(existingByKey, winner);
          }
          current[winner.key] = winner;
        }
        continue;
      }

      const existing = existingByKey ?? existingById!;
      if (incoming.updatedAt >= existing.updatedAt) {
        current[existing.key] = sanitizeGamePreference({
          ...incoming,
          ...(!incoming.twitchGameId && existing.twitchGameId
            ? { twitchGameId: existing.twitchGameId }
            : {}),
          ...(!incoming.slug && existing.slug ? { slug: existing.slug } : {})
        });
      }
    }

    return writeGamePreferencesUnlocked(Object.values(current));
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
    const current = await readGamePreferencesUnlocked();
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
        for (const entry of Object.values(current)) {
          if (entry.twitchGameId === normalizedPatchGameId) {
            matchingEntries.push(entry);
            seenKeys.add(entry.key);
          }
        }
      }

      const keyMatch = current[trimmedPatchKey];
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
        for (const [existingKey, existingEntry] of Object.entries(current)) {
          if (
            existingEntry.twitchGameId === targetGameId &&
            existingKey !== finalKey
          ) {
            duplicateKeys.push(existingKey);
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
          .map((dupKey) => current[dupKey]?.slug)
          .find((slug): slug is string => Boolean(slug));

      for (const dupKey of duplicateKeys) {
        delete current[dupKey];
      }
      if (isRename) {
        delete current[target.key];
      }

      current[finalKey] = sanitizeGamePreference({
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
      changed = true;
    }

    if (!changed) {
      return current;
    }

    return writeGamePreferencesUnlocked(Object.values(current));
  });
}

export async function getCampaignCache(): Promise<CampaignCache | null> {
  const key = getCampaignCacheKey();
  const stored = await chrome.storage.local.get(key);
  const cache = stored[key];
  if (!cache || typeof cache !== "object") {
    return null;
  }
  return cache as CampaignCache;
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
      pruned[campaignId] = notifiedAt;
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
        current[id] = nowMs;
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
