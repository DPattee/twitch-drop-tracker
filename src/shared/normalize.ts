import type { GamePreference } from "./types";

const TRADEMARK_SYMBOLS_RE = /[\u2122\u00ae\u00a9]/g;
const COMBINING_MARKS_RE = /\p{M}/gu;
const APOSTROPHES_RE = /['’‘‛ʼ′`]/g;
const NON_ALNUM_RUN_RE = /[^\p{L}\p{N}]+/gu;
const WHITESPACE_RUN_RE = /\s+/g;

const MINUTE_MS = 60 * 1000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

/**
 * Normalizes a game title into a stable lookup key:
 * strips trademark symbols before NFKD decomposition (so `™` does not become `tm`),
 * removes diacritics, lowercases, strips apostrophes, and collapses punctuation/whitespace.
 */
export function normalizeGameKey(name: string): string {
  return name
    .replace(TRADEMARK_SYMBOLS_RE, "")
    .normalize("NFKD")
    .replace(COMBINING_MARKS_RE, "")
    .toLowerCase()
    .replace(APOSTROPHES_RE, "")
    .replace(NON_ALNUM_RUN_RE, " ")
    .trim()
    .replace(WHITESPACE_RUN_RE, " ");
}

/**
 * Precomputed lookup index for O(1) preference matching across campaigns.
 */
export interface PreferenceIndex {
  byTwitchGameId: Map<string, GamePreference>;
  byKey: Map<string, GamePreference>;
  byNormalizedDisplayName: Map<string, GamePreference>;
}

interface CachedPreferenceIndex {
  index: PreferenceIndex;
  isDeepFrozen: boolean;
  keys: string[];
  entries: GamePreference[];
  twitchGameIds: Array<string | undefined>;
  prefKeys: string[];
  displayNames: string[];
  statuses: GamePreference["status"][];
}

const preferenceIndexCache = new WeakMap<
  Record<string, GamePreference>,
  CachedPreferenceIndex
>();

function createPreferenceIndex(
  prefs: Record<string, GamePreference>
): PreferenceIndex {
  const byTwitchGameId = new Map<string, GamePreference>();
  const byKey = new Map<string, GamePreference>();
  const byNormalizedDisplayName = new Map<string, GamePreference>();

  for (const mapKey in prefs) {
    if (!Object.prototype.hasOwnProperty.call(prefs, mapKey)) {
      continue;
    }
    const entry = prefs[mapKey];
    if (!entry) {
      continue;
    }

    if (entry.twitchGameId && !byTwitchGameId.has(entry.twitchGameId)) {
      byTwitchGameId.set(entry.twitchGameId, entry);
    }

    if (!byKey.has(mapKey)) {
      byKey.set(mapKey, entry);
    }
    if (entry.key && !byKey.has(entry.key)) {
      byKey.set(entry.key, entry);
    }

    const normalizedDisplayName = normalizeGameKey(entry.displayName);
    if (normalizedDisplayName && !byNormalizedDisplayName.has(normalizedDisplayName)) {
      byNormalizedDisplayName.set(normalizedDisplayName, entry);
    }
  }

  return {
    byTwitchGameId,
    byKey,
    byNormalizedDisplayName
  };
}

function isCachedIndexValid(
  prefs: Record<string, GamePreference>,
  cached: CachedPreferenceIndex
): boolean {
  if (cached.isDeepFrozen) {
    return true;
  }

  let count = 0;
  const { keys, entries, twitchGameIds, prefKeys, displayNames, statuses } = cached;

  for (const k in prefs) {
    if (!Object.prototype.hasOwnProperty.call(prefs, k)) {
      continue;
    }
    if (count >= keys.length || keys[count] !== k) {
      return false;
    }
    const entry = prefs[k];
    if (entry !== entries[count]) {
      return false;
    }
    if (
      entry &&
      (entry.twitchGameId !== twitchGameIds[count] ||
        entry.key !== prefKeys[count] ||
        entry.displayName !== displayNames[count] ||
        entry.status !== statuses[count])
    ) {
      return false;
    }
    count += 1;
  }

  return count === keys.length;
}

function snapshotPreferenceIndex(
  prefs: Record<string, GamePreference>,
  index: PreferenceIndex
): CachedPreferenceIndex {
  const keys: string[] = [];
  const entries: GamePreference[] = [];
  const twitchGameIds: Array<string | undefined> = [];
  const prefKeys: string[] = [];
  const displayNames: string[] = [];
  const statuses: GamePreference["status"][] = [];
  let isDeepFrozen = Object.isFrozen(prefs);

  for (const k in prefs) {
    if (!Object.prototype.hasOwnProperty.call(prefs, k)) {
      continue;
    }
    const entry = prefs[k];
    if (isDeepFrozen && entry && !Object.isFrozen(entry)) {
      isDeepFrozen = false;
    }
    keys.push(k);
    entries.push(entry);
    twitchGameIds.push(entry?.twitchGameId);
    prefKeys.push(entry?.key ?? "");
    displayNames.push(entry?.displayName ?? "");
    statuses.push(entry?.status ?? "followed");
  }

  return {
    index,
    isDeepFrozen,
    keys,
    entries,
    twitchGameIds,
    prefKeys,
    displayNames,
    statuses
  };
}

/**
 * Builds an O(1) lookup index for a preference map and refreshes its WeakMap entry.
 */
export function buildPreferenceIndex(
  prefs: Record<string, GamePreference>
): PreferenceIndex {
  const index = createPreferenceIndex(prefs);
  preferenceIndexCache.set(prefs, snapshotPreferenceIndex(prefs, index));
  return index;
}

function getMemoizedPreferenceIndex(
  prefs: Record<string, GamePreference>
): PreferenceIndex {
  const cached = preferenceIndexCache.get(prefs);
  if (cached && isCachedIndexValid(prefs, cached)) {
    return cached.index;
  }
  return buildPreferenceIndex(prefs);
}

/**
 * Matches a game against a prebuilt `PreferenceIndex` in O(1) time.
 * Checks `twitchGameId` first when present, then falls back to `normalizeGameKey(game.name)`.
 */
export function matchGamePreferenceFromIndex(
  game: { id?: string; name: string },
  index: PreferenceIndex
): GamePreference | undefined {
  if (game.id) {
    const byId = index.byTwitchGameId.get(game.id);
    if (byId) {
      return byId;
    }
  }

  const key = normalizeGameKey(game.name);
  if (!key) {
    return undefined;
  }

  return index.byKey.get(key) ?? index.byNormalizedDisplayName.get(key);
}

/**
 * Matches a game against stored preferences.
 * Checks `twitchGameId` first when present, then falls back to `normalizeGameKey(game.name)`.
 */
export function matchGamePreference(
  game: { id?: string; name: string },
  prefs: Record<string, GamePreference>,
  index?: PreferenceIndex
): GamePreference | undefined {
  const resolvedIndex = index ?? getMemoizedPreferenceIndex(prefs);
  return matchGamePreferenceFromIndex(game, resolvedIndex);
}

/**
 * Formats a remaining duration in milliseconds for compact UI badges.
 */
export function formatTimeRemaining(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) {
    return "Ended";
  }

  if (ms < MINUTE_MS) {
    return "< 1m";
  }

  const totalMinutes = Math.floor(ms / MINUTE_MS);
  if (totalMinutes < 60) {
    return `${totalMinutes}m`;
  }

  const totalHours = Math.floor(totalMinutes / 60);
  const remMinutes = totalMinutes % 60;
  if (totalHours < 24) {
    return remMinutes === 0 ? `${totalHours}h` : `${totalHours}h ${remMinutes}m`;
  }

  const days = Math.floor(totalHours / 24);
  const remHours = totalHours % 24;
  if (days < 3 && remHours > 0) {
    return `${days}d ${remHours}h`;
  }

  return `${days}d`;
}

/**
 * Formats a past epoch timestamp relative to `nowMs` for popup update indicators.
 */
export function formatRelativeTime(
  timestampMs: number,
  nowMs: number = Date.now()
): string {
  if (!Number.isFinite(timestampMs) || timestampMs <= 0) {
    return "never";
  }

  const diffMs = Math.max(0, nowMs - timestampMs);
  if (diffMs < MINUTE_MS) {
    return "just now";
  }

  const mins = Math.floor(diffMs / MINUTE_MS);
  if (mins < 60) {
    return `${mins}m ago`;
  }

  const hours = Math.floor(diffMs / HOUR_MS);
  if (hours < 24) {
    return `${hours}h ago`;
  }

  const days = Math.floor(diffMs / DAY_MS);
  return `${days}d ago`;
}

type DateFormatStyle = "year" | "monthDay" | "monthDayYear" | "full";

const MAX_FORMATTER_CACHE_SIZE = 64;
const dateFormatterCache = new Map<string, Intl.DateTimeFormat>();

function getDateTimeFormatter(
  locale: string | undefined,
  timeZone: string | undefined,
  style: DateFormatStyle
): Intl.DateTimeFormat {
  const cacheKey = `${locale ?? ""}\0${timeZone ?? ""}\0${style}`;
  const cached = dateFormatterCache.get(cacheKey);
  if (cached) {
    return cached;
  }

  let formatOptions: Intl.DateTimeFormatOptions;
  switch (style) {
    case "year":
      formatOptions = { year: "numeric", timeZone };
      break;
    case "monthDay":
      formatOptions = { month: "short", day: "numeric", timeZone };
      break;
    case "monthDayYear":
      formatOptions = {
        month: "short",
        day: "numeric",
        year: "numeric",
        timeZone
      };
      break;
    case "full":
      formatOptions = {
        month: "short",
        day: "numeric",
        year: "numeric",
        hour: "numeric",
        minute: "2-digit",
        timeZone
      };
      break;
  }

  const formatter = new Intl.DateTimeFormat(locale, formatOptions);
  if (dateFormatterCache.size >= MAX_FORMATTER_CACHE_SIZE) {
    const oldestKey = dateFormatterCache.keys().next().value;
    if (oldestKey !== undefined) {
      dateFormatterCache.delete(oldestKey);
    }
  }
  dateFormatterCache.set(cacheKey, formatter);
  return formatter;
}

/**
 * Formats an ISO campaign end timestamp for compact popup display
 * (e.g. "Dec 28", or "Jan 5, 2027" when in a different calendar year).
 */
export function formatEndDate(
  endAt: string,
  nowMs: number = Date.now(),
  options?: { locale?: string; timeZone?: string }
): string | null {
  const ts = Date.parse(endAt);
  if (!Number.isFinite(ts)) {
    return null;
  }

  const yearFormatter = getDateTimeFormatter(
    options?.locale,
    options?.timeZone,
    "year"
  );
  const endDate = new Date(ts);
  const endYear = yearFormatter.format(endDate);
  const nowYear = yearFormatter.format(new Date(nowMs));

  const style: DateFormatStyle =
    endYear === nowYear ? "monthDay" : "monthDayYear";

  return getDateTimeFormatter(options?.locale, options?.timeZone, style).format(
    endDate
  );
}

/**
 * Formats an ISO campaign end timestamp with full date and time for tooltips.
 */
export function formatEndDateFull(
  endAt: string,
  options?: { locale?: string; timeZone?: string }
): string | null {
  const ts = Date.parse(endAt);
  if (!Number.isFinite(ts)) {
    return null;
  }

  return getDateTimeFormatter(options?.locale, options?.timeZone, "full").format(
    new Date(ts)
  );
}
