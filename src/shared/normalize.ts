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
 * Matches a game against stored preferences.
 * Checks `twitchGameId` first when present, then falls back to `normalizeGameKey(game.name)`.
 */
export function matchGamePreference(
  game: { id?: string; name: string },
  prefs: Record<string, GamePreference>
): GamePreference | undefined {
  const entries = Object.values(prefs);

  if (game.id) {
    const byId = entries.find(
      (entry) => Boolean(entry.twitchGameId) && entry.twitchGameId === game.id
    );
    if (byId) {
      return byId;
    }
  }

  const key = normalizeGameKey(game.name);
  if (!key) {
    return undefined;
  }

  const direct = prefs[key];
  if (direct) {
    return direct;
  }

  return entries.find(
    (entry) => entry.key === key || normalizeGameKey(entry.displayName) === key
  );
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

  const yearFormatter = new Intl.DateTimeFormat(options?.locale, {
    year: "numeric",
    timeZone: options?.timeZone
  });
  const endYear = yearFormatter.format(new Date(ts));
  const nowYear = yearFormatter.format(new Date(nowMs));

  const formatOptions: Intl.DateTimeFormatOptions =
    endYear === nowYear
      ? { month: "short", day: "numeric", timeZone: options?.timeZone }
      : {
          month: "short",
          day: "numeric",
          year: "numeric",
          timeZone: options?.timeZone
        };

  return new Intl.DateTimeFormat(options?.locale, formatOptions).format(
    new Date(ts)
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

  return new Intl.DateTimeFormat(options?.locale, {
    month: "short",
    day: "numeric",
    year: "numeric",
    hour: "numeric",
    minute: "2-digit",
    timeZone: options?.timeZone
  }).format(new Date(ts));
}
