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
export const NOTIFIED_TTL_MS = 30 * 24 * 60 * 60 * 1000;

const utf8Encoder = new TextEncoder();

function shardKey(index: number): string {
  return `${GAMES_SHARD_PREFIX}${index}`;
}

function utf8ByteLength(value: string): number {
  return utf8Encoder.encode(value).byteLength;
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
  for (const entry of entries) {
    if (!entry || typeof entry.key !== "string" || entry.key.length === 0) {
      continue;
    }
    deduped.set(entry.key, entry);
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
    const candidate = [...current, entry];
    if (utf8ByteLength(JSON.stringify(candidate)) <= maxBytes) {
      current = candidate;
      continue;
    }

    if (current.length > 0) {
      shards.push(current);
    }

    // If a single entry exceeds maxBytes on its own, still place it in its own
    // shard to avoid infinite loops or silent data loss.
    if (utf8ByteLength(JSON.stringify([entry])) <= maxBytes) {
      current = [entry];
    } else {
      shards.push([entry]);
      current = [];
    }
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

/**
 * Migrates legacy v0.1.0 top-level `enableFiltering` and `enableNotifications`
 * keys into `tdt_settings` when `tdt_settings` is absent.
 */
export async function migrateLegacySettings(): Promise<ExtensionSettings> {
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
  const current = await getSettings();
  const next = normalizeSettings({ ...current, ...partial });
  await chrome.storage.sync.set({ [SETTINGS_KEY]: next });
  return next;
}

export async function resetSettings(): Promise<ExtensionSettings> {
  const defaults = { ...DEFAULT_SETTINGS };
  await chrome.storage.sync.set({ [SETTINGS_KEY]: defaults });
  return defaults;
}

async function readGamesMeta(): Promise<GamesMeta | undefined> {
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

export async function getGamePreferences(): Promise<
  Record<string, GamePreference>
> {
  const meta = await readGamesMeta();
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

async function writeGamePreferences(
  entries: GamePreference[]
): Promise<Record<string, GamePreference>> {
  const prevMeta = await readGamesMeta();
  const prevShardCount = prevMeta?.shardCount ?? 0;

  const shards = packShards(entries, MAX_SHARD_BYTES);
  const nextMeta: GamesMeta = {
    version: 2,
    shardCount: shards.length,
    updatedAt: Date.now()
  };

  const payload: Record<string, unknown> = {
    [GAMES_META_KEY]: nextMeta
  };
  for (let i = 0; i < shards.length; i += 1) {
    payload[shardKey(i)] = shards[i];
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
  const current = await getGamePreferences();
  current[entry.key] = entry;
  return writeGamePreferences(Object.values(current));
}

export async function removeGamePreference(
  key: string
): Promise<Record<string, GamePreference>> {
  const current = await getGamePreferences();
  if (!(key in current)) {
    return current;
  }
  delete current[key];
  return writeGamePreferences(Object.values(current));
}

export async function replaceAllGamePreferences(
  entries: GamePreference[]
): Promise<Record<string, GamePreference>> {
  return writeGamePreferences(entries);
}

export async function mergeGamePreferences(
  entries: GamePreference[]
): Promise<Record<string, GamePreference>> {
  const current = await getGamePreferences();
  for (const entry of entries) {
    if (!entry || typeof entry.key !== "string" || entry.key.length === 0) {
      continue;
    }
    current[entry.key] = entry;
  }
  return writeGamePreferences(Object.values(current));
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
