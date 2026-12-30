import { ENDING_SOON_MS } from "../shared/campaignEvaluator";
import { formatTimeRemaining, normalizeGameKey } from "../shared/normalize";
import type { GamePreferenceStatus } from "../shared/types";

export interface ParsedCampaignRow {
  rowEl: HTMLElement;
  titleEl: HTMLElement;
  mountEl: HTMLElement;
  gameName: string;
  gameKey: string;
  campaignName?: string;
  fallbackEndAt?: string;
}

export interface RowControlState {
  preference: GamePreferenceStatus | "neutral";
  isTempRevealed: boolean;
  shouldDim: boolean;
  allCollected?: boolean;
  unclaimedEarnedWatchDrops?: number;
  ignoredSubDropCount?: number;
  isEndingSoon: boolean;
  isDropStatusUnknown?: boolean;
  msRemaining: number;
  totalWatchDrops: number;
  collectedWatchDrops: number;
  gameName: string;
}

export interface RowControlHandlers {
  onToggleFollow: () => void;
  onToggleIgnore: () => void;
}

interface ControlRefs {
  controlsEl: HTMLElement;
  gameLabelEl: HTMLElement;
  gameNameEl: HTMLElement;
  pillsEl: HTMLElement;
  followBtn: HTMLButtonElement;
  ignoreBtn: HTMLButtonElement;
  pillSignature?: string;
}

const rowToControlsMap = new WeakMap<HTMLElement, ControlRefs>();
const controlsToRowMap = new WeakMap<HTMLElement, HTMLElement>();
const controlsToHandlersMap = new WeakMap<HTMLElement, RowControlHandlers>();

const MONTH_INDEX: Record<string, number> = {
  jan: 0,
  january: 0,
  feb: 1,
  february: 1,
  mar: 2,
  march: 2,
  apr: 3,
  april: 3,
  may: 4,
  jun: 5,
  june: 5,
  jul: 6,
  july: 6,
  aug: 7,
  august: 7,
  sep: 8,
  sept: 8,
  september: 8,
  oct: 9,
  october: 9,
  nov: 10,
  november: 10,
  dec: 11,
  december: 11
};

const TZ_OFFSET_MINUTES: Record<string, number> = {
  UTC: 0,
  GMT: 0,
  Z: 0,
  WET: 0,
  WEST: 60,
  BST: 60,
  CET: 60,
  CEST: 120,
  EET: 120,
  EEST: 180,
  IST: 330,
  JST: 540,
  KST: 540,
  AEST: 600,
  AEDT: 660,
  PST: -480,
  PDT: -420,
  MST: -420,
  MDT: -360,
  CST: -360,
  CDT: -300,
  EST: -300,
  EDT: -240,
  AKST: -540,
  AKDT: -480,
  HST: -600
};

const BOILERPLATE_TITLES = new Set([
  "all campaigns",
  "active campaigns",
  "upcoming campaigns",
  "drops",
  "drops campaigns",
  "open drops campaigns",
  "inventory",
  "details",
  "about this drop",
  "participating live channels",
  "how to earn",
  "active",
  "upcoming",
  "expired",
  "claim",
  "connect",
  "linked",
  "follow",
  "following",
  "ignore",
  "un ignore",
  "hidden",
  "collected"
]);

const MONTH_NAME_PATTERN =
  "(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)";
const WEEKDAY_PREFIX_PATTERN =
  "(?:(?:mon|tue|tues|wed|thu|thur|thurs|fri|sat|sun)(?:day)?\\.?\\s*,?\\s*)?";
const TIME_TZ_PATTERN =
  "(?:(?:,?\\s*(?:at\\s+)?)?(\\d{1,2})(?::(\\d{2}))?(?::(\\d{2}))?\\s*(am|pm)?)?(?:\\s+(UTC|GMT|PST|PDT|MST|MDT|CST|CDT|EST|EDT|AKST|AKDT|HST|CET|CEST|WET|WEST|EET|EEST|BST|IST|JST|KST|AEST|AEDT|Z|(?:UTC|GMT)?[+-]\\d{1,2}(?::?\\d{2})?))?";

const DATE_TOKEN_EXTRACT_RE = new RegExp(
  `${WEEKDAY_PREFIX_PATTERN}(?:` +
    `\\d{4}-\\d{1,2}-\\d{1,2}|` +
    `\\d{1,2}\\/\\d{1,2}\\/\\d{2,4}|` +
    `${MONTH_NAME_PATTERN}\\.?\\s+\\d{1,2}(?:st|nd|rd|th)?(?:,?\\s*\\d{4})?|` +
    `\\d{1,2}(?:st|nd|rd|th)?\\s+${MONTH_NAME_PATTERN}\\.?(?:,?\\s*\\d{4})?` +
    `)(?:,?\\s*(?:at\\s+)?\\d{1,2}:\\d{2}(?::\\d{2})?(?:\\s*(?:am|pm))?|,?\\s*(?:at\\s+)?\\d{1,2}\\s*(?:am|pm))?(?:\\s+(?:UTC|GMT|PST|PDT|MST|MDT|CST|CDT|EST|EDT|AKST|AKDT|HST|CET|CEST|WET|WEST|EET|EEST|BST|IST|JST|KST|AEST|AEDT|Z|(?:UTC|GMT)?[+-]\\d{1,2}(?::?\\d{2})?))?`,
  "gi"
);

const RANGE_SEPARATOR_RE = /\s+[–—-]\s+|\s*[–—]\s*|\s+to\s+/i;

const MONTH_DAY_RE = new RegExp(
  `^${WEEKDAY_PREFIX_PATTERN}(${MONTH_NAME_PATTERN})\\.?\\s+(\\d{1,2})(?:st|nd|rd|th)?(?:,?\\s*(\\d{4}))?${TIME_TZ_PATTERN}$`,
  "i"
);

const DAY_MONTH_RE = new RegExp(
  `^${WEEKDAY_PREFIX_PATTERN}(\\d{1,2})(?:st|nd|rd|th)?\\s+(${MONTH_NAME_PATTERN})\\.?(?:,?\\s*(\\d{4}))?${TIME_TZ_PATTERN}$`,
  "i"
);

const SLASH_DATE_RE = new RegExp(
  `^${WEEKDAY_PREFIX_PATTERN}(\\d{1,2})\\/(\\d{1,2})(?:\\/(\\d{2,4}))?${TIME_TZ_PATTERN}$`,
  "i"
);

const ISO_DATE_RE = new RegExp(
  `^(\\d{4})-(\\d{1,2})-(\\d{1,2})(?:[T\\s]+(\\d{1,2})(?::(\\d{2}))?(?::(\\d{2}))?\\s*(am|pm)?)?(?:\\s*(UTC|GMT|PST|PDT|MST|MDT|CST|CDT|EST|EDT|AKST|AKDT|HST|CET|CEST|WET|WEST|EET|EEST|BST|IST|JST|KST|AEST|AEDT|Z|(?:UTC|GMT)?[+-]\\d{1,2}(?::?\\d{2})?))?$`,
  "i"
);

const LOOKS_LIKE_DATE_RE = new RegExp(
  `\\b(?:` +
    `\\d{4}-\\d{1,2}-\\d{1,2}\\b|` +
    `\\d{1,2}\\/\\d{1,2}\\/\\d{2,4}\\b|` +
    `${MONTH_NAME_PATTERN}\\.?\\s+\\d{1,2}(?:st|nd|rd|th)?\\b|` +
    `\\d{1,2}(?:st|nd|rd|th)?\\s+${MONTH_NAME_PATTERN}\\b` +
    `)`,
  "i"
);

const SLASH_DATE_CONTEXT_RE =
  /(?:^|\s)\d{1,2}\/\d{1,2}(?:\/\d{2,4}|\s*(?:[–—-]|\bto\b)|,?\s*(?:at\s+)?(?:\d{1,2}:\d{2}|\d{1,2}\s*(?:am|pm)\b)|(?:\s+(?:UTC|GMT|PST|PDT|MST|MDT|CST|CDT|EST|EDT|AKST|AKDT|HST|CET|CEST|WET|WEST|EET|EEST|BST|IST|JST|KST|AEST|AEDT|Z|(?:UTC|GMT)?[+-]\d{1,2}(?::?\d{2})?)\b))/i;

const MAX_LOCALE_CACHE_SIZE = 64;
const dayFirstLocaleCache = new Map<string, boolean>();

function looksLikeDateString(text: string): boolean {
  if (!text) {
    return false;
  }
  return LOOKS_LIKE_DATE_RE.test(text) || SLASH_DATE_CONTEXT_RE.test(text);
}

interface ParsedDateParts {
  year?: number;
  month: number; // 0-11
  day: number; // 1-31
  hour: number;
  minute: number;
  second: number;
  tzOffsetMinutes: number | null;
}

function parseTimezoneOffsetMinutes(raw?: string): number | null {
  if (!raw) {
    return null;
  }
  const upper = raw.trim().toUpperCase();
  if (upper in TZ_OFFSET_MINUTES) {
    return TZ_OFFSET_MINUTES[upper];
  }

  const offsetMatch = upper.match(/^(?:UTC|GMT)?([+-])(\d{1,2})(?::?(\d{2}))?$/);
  if (!offsetMatch) {
    return null;
  }
  const sign = offsetMatch[1] === "-" ? -1 : 1;
  const hours = Number.parseInt(offsetMatch[2], 10);
  const minutes = offsetMatch[3] ? Number.parseInt(offsetMatch[3], 10) : 0;
  if (hours > 14 || minutes >= 60) {
    return null;
  }
  return sign * (hours * 60 + minutes);
}

function parseTimeParts(
  hourStr?: string,
  minuteStr?: string,
  secondStr?: string,
  ampm?: string
): { hour: number; minute: number; second: number } | null {
  if (!hourStr) {
    return { hour: 23, minute: 59, second: 59 };
  }

  let hour = Number.parseInt(hourStr, 10);
  const minute = minuteStr ? Number.parseInt(minuteStr, 10) : 0;
  const second = secondStr ? Number.parseInt(secondStr, 10) : 0;

  if (minute < 0 || minute > 59 || second < 0 || second > 59) {
    return null;
  }

  if (ampm) {
    if (hour < 1 || hour > 12) {
      return null;
    }
    const lower = ampm.toLowerCase();
    if (lower === "am") {
      hour = hour === 12 ? 0 : hour;
    } else {
      hour = hour === 12 ? 12 : hour + 12;
    }
  } else if (hour < 0 || hour > 23) {
    return null;
  }

  return { hour, minute, second };
}

function isValidCalendarDate(year: number, month: number, day: number): boolean {
  if (month < 0 || month > 11 || day < 1 || day > 31) {
    return false;
  }
  const check = new Date(Date.UTC(year, month, day));
  return (
    check.getUTCFullYear() === year &&
    check.getUTCMonth() === month &&
    check.getUTCDate() === day
  );
}

function cleanDateToken(raw: string): string {
  return raw
    .trim()
    .replace(/^(?:ends|ending|until|through|active\s+until)\s+/i, "")
    .replace(/[.,;:\s]+$/, "")
    .replace(/\s+/g, " ");
}

function isDayFirstLocale(locale?: string): boolean {
  const cacheKey = locale ?? "";
  const cached = dayFirstLocaleCache.get(cacheKey);
  if (cached !== undefined) {
    return cached;
  }

  let result = false;
  try {
    const parts = new Intl.DateTimeFormat(locale).formatToParts(
      new Date(2026, 11, 25)
    );
    const dayIdx = parts.findIndex((part) => part.type === "day");
    const monthIdx = parts.findIndex((part) => part.type === "month");
    if (dayIdx !== -1 && monthIdx !== -1) {
      result = dayIdx < monthIdx;
    }
  } catch {
    try {
      const parts = new Intl.DateTimeFormat().formatToParts(
        new Date(2026, 11, 25)
      );
      const dayIdx = parts.findIndex((part) => part.type === "day");
      const monthIdx = parts.findIndex((part) => part.type === "month");
      if (dayIdx !== -1 && monthIdx !== -1) {
        result = dayIdx < monthIdx;
      }
    } catch {
      result = false;
    }
  }

  if (dayFirstLocaleCache.size >= MAX_LOCALE_CACHE_SIZE) {
    const oldestKey = dayFirstLocaleCache.keys().next().value;
    if (oldestKey !== undefined) {
      dayFirstLocaleCache.delete(oldestKey);
    }
  }
  dayFirstLocaleCache.set(cacheKey, result);
  return result;
}

function inferSlashDayFirst(tokens: string[], locale?: string): boolean {
  let sawSlashToken = false;
  let sawDayFirst = false;
  let sawMonthFirst = false;

  for (const raw of tokens) {
    if (!raw.includes("/")) {
      continue;
    }
    const cleaned = cleanDateToken(raw);
    const match = cleaned.match(SLASH_DATE_RE);
    if (!match) {
      continue;
    }
    sawSlashToken = true;
    const first = Number.parseInt(match[1], 10);
    const second = Number.parseInt(match[2], 10);
    if (first > 12 && second <= 12) {
      sawDayFirst = true;
    } else if (first <= 12 && second > 12) {
      sawMonthFirst = true;
    }
  }

  if (!sawSlashToken) {
    return false;
  }
  if (sawDayFirst && !sawMonthFirst) {
    return true;
  }
  if (sawMonthFirst && !sawDayFirst) {
    return false;
  }
  return isDayFirstLocale(locale);
}

function parseDateParts(
  raw: string,
  slashDayFirst: boolean = false
): ParsedDateParts | null {
  const cleaned = cleanDateToken(raw);

  if (!cleaned) {
    return null;
  }

  let match = cleaned.match(ISO_DATE_RE);
  if (match) {
    const year = Number.parseInt(match[1], 10);
    const month = Number.parseInt(match[2], 10) - 1;
    const day = Number.parseInt(match[3], 10);
    const time = parseTimeParts(match[4], match[5], match[6], match[7]);
    if (!time || !isValidCalendarDate(year, month, day)) {
      return null;
    }
    return {
      year,
      month,
      day,
      ...time,
      tzOffsetMinutes: parseTimezoneOffsetMinutes(match[8])
    };
  }

  match = cleaned.match(MONTH_DAY_RE);
  if (match) {
    const month = MONTH_INDEX[match[1].toLowerCase()];
    const day = Number.parseInt(match[2], 10);
    const year = match[3] ? Number.parseInt(match[3], 10) : undefined;
    const time = parseTimeParts(match[4], match[5], match[6], match[7]);
    if (month === undefined || !time || day < 1 || day > 31) {
      return null;
    }
    if (year !== undefined && !isValidCalendarDate(year, month, day)) {
      return null;
    }
    return {
      year,
      month,
      day,
      ...time,
      tzOffsetMinutes: parseTimezoneOffsetMinutes(match[8])
    };
  }

  match = cleaned.match(DAY_MONTH_RE);
  if (match) {
    const day = Number.parseInt(match[1], 10);
    const month = MONTH_INDEX[match[2].toLowerCase()];
    const year = match[3] ? Number.parseInt(match[3], 10) : undefined;
    const time = parseTimeParts(match[4], match[5], match[6], match[7]);
    if (month === undefined || !time || day < 1 || day > 31) {
      return null;
    }
    if (year !== undefined && !isValidCalendarDate(year, month, day)) {
      return null;
    }
    return {
      year,
      month,
      day,
      ...time,
      tzOffsetMinutes: parseTimezoneOffsetMinutes(match[8])
    };
  }

  match = cleaned.match(SLASH_DATE_RE);
  if (match) {
    const first = Number.parseInt(match[1], 10);
    const second = Number.parseInt(match[2], 10);
    let month: number;
    let day: number;

    if (first > 12 && second <= 12) {
      day = first;
      month = second - 1;
    } else if (first <= 12 && second > 12) {
      month = first - 1;
      day = second;
    } else if (first > 12 && second > 12) {
      return null;
    } else if (slashDayFirst) {
      day = first;
      month = second - 1;
    } else {
      month = first - 1;
      day = second;
    }

    let year: number | undefined;
    if (match[3]) {
      const rawYear = Number.parseInt(match[3], 10);
      year = match[3].length === 2 ? 2000 + rawYear : rawYear;
    }
    const time = parseTimeParts(match[4], match[5], match[6], match[7]);
    if (!time || month < 0 || month > 11 || day < 1 || day > 31) {
      return null;
    }
    if (year !== undefined && !isValidCalendarDate(year, month, day)) {
      return null;
    }
    return {
      year,
      month,
      day,
      ...time,
      tzOffsetMinutes: parseTimezoneOffsetMinutes(match[8])
    };
  }

  return null;
}

function buildTimestamp(parts: ParsedDateParts, year: number): number | null {
  if (!isValidCalendarDate(year, parts.month, parts.day)) {
    return null;
  }
  if (parts.tzOffsetMinutes !== null) {
    return (
      Date.UTC(
        year,
        parts.month,
        parts.day,
        parts.hour,
        parts.minute,
        parts.second
      ) -
      parts.tzOffsetMinutes * 60 * 1000
    );
  }
  const localDate = new Date(
    year,
    parts.month,
    parts.day,
    parts.hour,
    parts.minute,
    parts.second
  );
  if (year >= 0 && year < 100) {
    localDate.setFullYear(year);
  }
  return localDate.getTime();
}

function resolveYearForParts(
  endParts: ParsedDateParts,
  startParts: ParsedDateParts | null,
  referenceNowMs: number
): number | null {
  if (endParts.year !== undefined) {
    return endParts.year;
  }

  const refDate = new Date(referenceNowMs);
  const useLocal = endParts.tzOffsetMinutes === null;
  const refYear = useLocal ? refDate.getFullYear() : refDate.getUTCFullYear();
  const refMonth = useLocal ? refDate.getMonth() : refDate.getUTCMonth();

  // If the range crosses a year boundary (e.g., Dec -> Jan), infer the rollover year.
  if (startParts && startParts.month - endParts.month >= 6) {
    if (startParts.year !== undefined) {
      return startParts.year + 1;
    }
    return refMonth >= 6 ? refYear + 1 : refYear;
  }

  const candidates = [refYear - 1, refYear, refYear + 1];
  let bestYear: number | null = null;
  let bestDistance = Number.POSITIVE_INFINITY;

  for (const candidate of candidates) {
    const ts = buildTimestamp(endParts, candidate);
    if (ts === null) {
      continue;
    }
    const distance = Math.abs(ts - referenceNowMs);
    if (distance < bestDistance) {
      bestDistance = distance;
      bestYear = candidate;
    }
  }

  return bestYear;
}

function parseSingleRangeSegment(
  segment: string,
  referenceNowMs: number,
  locale?: string
): string | null {
  const parts = segment
    .split(RANGE_SEPARATOR_RE)
    .map((part) => part.trim())
    .filter(Boolean);

  if (parts.length === 0) {
    return null;
  }

  const slashDayFirst = inferSlashDayFirst(parts, locale);
  let endParts: ParsedDateParts | null = null;
  let startParts: ParsedDateParts | null = null;

  if (parts.length >= 2) {
    startParts = parseDateParts(parts[0], slashDayFirst);
    endParts = parseDateParts(parts[parts.length - 1], slashDayFirst);
  } else {
    // Reject bare yearless slash ratios like "1/3" when not part of a range.
    if (/^\d{1,2}\/\d{1,2}$/.test(parts[0])) {
      return null;
    }
    endParts = parseDateParts(parts[0], slashDayFirst);
  }

  if (!endParts) {
    return null;
  }

  const year = resolveYearForParts(endParts, startParts, referenceNowMs);
  if (year === null) {
    return null;
  }

  const timestamp = buildTimestamp(endParts, year);
  if (timestamp === null || !Number.isFinite(timestamp)) {
    return null;
  }

  return new Date(timestamp).toISOString();
}

/**
 * Parses a visible Twitch date or date range string (taking the end side of a range)
 * into an ISO-8601 UTC timestamp string, or returns `null` if unparseable.
 */
export function parseFallbackEndDate(
  text: string,
  referenceNowMs: number = Date.now(),
  options?: { locale?: string }
): string | null {
  if (!text || typeof text !== "string") {
    return null;
  }

  const normalized = text.replace(/\s+/g, " ").trim();
  if (!normalized) {
    return null;
  }

  // First try parsing the string directly (handles clean date & range strings).
  const direct = parseSingleRangeSegment(
    normalized,
    referenceNowMs,
    options?.locale
  );
  if (direct) {
    return direct;
  }

  // Otherwise extract date-like tokens from surrounding row text.
  const matches = normalized.match(DATE_TOKEN_EXTRACT_RE);
  if (!matches || matches.length === 0) {
    return null;
  }

  const slashDayFirst = inferSlashDayFirst(matches, options?.locale);
  const parsedTokens = matches
    .map((token) => parseDateParts(token, slashDayFirst))
    .filter((token): token is ParsedDateParts => token !== null);

  if (parsedTokens.length === 0) {
    return null;
  }

  const endParts = parsedTokens[parsedTokens.length - 1];
  const startParts =
    parsedTokens.length >= 2 ? parsedTokens[parsedTokens.length - 2] : null;
  const year = resolveYearForParts(endParts, startParts, referenceNowMs);
  if (year === null) {
    return null;
  }

  const timestamp = buildTimestamp(endParts, year);
  if (timestamp === null || !Number.isFinite(timestamp)) {
    return null;
  }

  return new Date(timestamp).toISOString();
}

function isInsideExtensionUi(el: Element): boolean {
  return Boolean(el.closest(".tdt-root, .tdt-row-controls"));
}

function isInsideChromeLayout(el: Element, scopeRoot: ParentNode): boolean {
  if (el.closest("nav, aside, footer, [role='navigation'], [role='banner'], [role='complementary']")) {
    return true;
  }

  const headerAncestor = el.closest("header");
  if (headerAncestor) {
    const scopeEl = scopeRoot instanceof Element ? scopeRoot : null;
    const isMainHeader =
      scopeEl && (scopeEl.tagName === "MAIN" || scopeEl.getAttribute("role") === "main")
        ? !scopeEl.contains(headerAncestor)
        : !headerAncestor.closest("main, [role='main'], article");
    if (isMainHeader) {
      return true;
    }
  }

  return false;
}

function getCleanText(el: Element): string {
  const first = el.firstChild;
  if (!first) {
    return "";
  }
  if (!first.nextSibling && (first.nodeType === 3 || first.nodeType === 4)) {
    return (first.nodeValue ?? "").replace(/\s+/g, " ").trim();
  }

  let result = "";
  let node: Node | null = first;
  while (node) {
    if (node.nodeType === 3 || node.nodeType === 4) {
      result += node.nodeValue ?? "";
    } else if (
      node.nodeType === 1 &&
      !(node as Element).classList.contains("tdt-root") &&
      !(node as Element).classList.contains("tdt-row-controls")
    ) {
      if (node.firstChild) {
        node = node.firstChild;
        continue;
      }
    }

    while (node && !node.nextSibling) {
      node = node.parentNode;
      if (node === el) {
        node = null;
        break;
      }
    }
    if (node) {
      node = node.nextSibling;
    }
  }

  return result.replace(/\s+/g, " ").trim();
}

function hasVisibleBoxArt(el: Element): boolean {
  for (const img of el.querySelectorAll("img")) {
    if (!isInsideExtensionUi(img)) {
      return true;
    }
  }
  return false;
}

function isBoilerplateText(text: string): boolean {
  const key = normalizeGameKey(text);
  if (!key) {
    return true;
  }
  return BOILERPLATE_TITLES.has(key);
}

function findTitleElement(container: HTMLElement): HTMLElement | null {
  for (const heading of container.querySelectorAll<HTMLElement>(
    "h1, h2, h3, h4, h5, h6"
  )) {
    if (isInsideExtensionUi(heading)) {
      continue;
    }
    const text = getCleanText(heading);
    if (text && !isBoilerplateText(text) && text.length <= 120) {
      return heading;
    }
  }

  for (const el of container.querySelectorAll<HTMLElement>(
    "[data-a-target*='title'], [data-a-target*='game'], strong, b"
  )) {
    if (isInsideExtensionUi(el)) {
      continue;
    }
    const text = getCleanText(el);
    if (
      text &&
      !isBoilerplateText(text) &&
      text.length <= 120 &&
      !looksLikeDateString(text)
    ) {
      return el;
    }
  }

  // Last resort: short leaf element with non-date text.
  for (const leaf of container.querySelectorAll<HTMLElement>("p, span, div")) {
    if (leaf.children.length !== 0 || isInsideExtensionUi(leaf)) {
      continue;
    }
    const text = getCleanText(leaf);
    if (
      text &&
      !isBoilerplateText(text) &&
      text.length >= 2 &&
      text.length <= 80 &&
      !looksLikeDateString(text)
    ) {
      return leaf;
    }
  }

  return null;
}

function extractCampaignName(
  container: HTMLElement,
  titleEl: HTMLElement,
  gameKey: string
): string | undefined {
  for (const candidate of container.querySelectorAll<HTMLElement>(
    "p, span, h3, h4, h5, h6"
  )) {
    if (
      candidate.children.length !== 0 ||
      candidate === titleEl ||
      candidate.contains(titleEl) ||
      titleEl.contains(candidate) ||
      isInsideExtensionUi(candidate)
    ) {
      continue;
    }
    const text = getCleanText(candidate);
    if (!text || text.length > 120) {
      continue;
    }
    if (isBoilerplateText(text)) {
      continue;
    }
    if (looksLikeDateString(text)) {
      continue;
    }
    const candidateKey = normalizeGameKey(text);
    if (!candidateKey || candidateKey === gameKey) {
      continue;
    }
    return text;
  }

  return undefined;
}

function resolveScopeRoot(root: ParentNode): ParentNode {
  if (root instanceof Element) {
    if (root.tagName === "MAIN" || root.getAttribute("role") === "main") {
      return root;
    }
  }
  const mainEl = root.querySelector("main, [role='main']");
  return mainEl ?? root;
}

function findRowContainer(
  headerEl: HTMLElement,
  scopeRoot: ParentNode,
  triggerCountByAncestor: Map<Element, number>
): HTMLElement {
  let current: HTMLElement = headerEl;
  const scopeEl = scopeRoot instanceof Element ? scopeRoot : null;

  // Walk up through single-row wrapper containers without crossing into
  // `main` or a container shared by multiple campaign triggers.
  for (let depth = 0; depth < 3; depth += 1) {
    const parent = current.parentElement;
    if (!parent) {
      break;
    }
    if (
      parent === scopeEl ||
      parent.tagName === "MAIN" ||
      parent.tagName === "BODY" ||
      parent.tagName === "HTML" ||
      parent.getAttribute("role") === "main"
    ) {
      break;
    }
    if ((triggerCountByAncestor.get(parent) ?? 0) > 1) {
      break;
    }
    // Avoid climbing up into a section that holds an unrelated heading above this row.
    if (parent.tagName === "SECTION") {
      let hasExternalHeading = false;
      for (const h of parent.querySelectorAll("h1, h2, h3, h4, h5, h6")) {
        if (!isInsideExtensionUi(h) && !current.contains(h)) {
          hasExternalHeading = true;
          break;
        }
      }
      if (hasExternalHeading) {
        break;
      }
    }
    current = parent;
  }

  return current;
}

function resolveSafeMountEl(headerEl: HTMLElement, rowEl: HTMLElement): HTMLElement {
  const enclosingButton = headerEl.closest("button");
  if (enclosingButton) {
    // HTML forbids nested <button> elements; walk up to the nearest non-<button> ancestor.
    let candidate: HTMLElement | null = enclosingButton.parentElement;
    while (candidate && candidate.tagName === "BUTTON") {
      candidate = candidate.parentElement;
    }
    return candidate ?? rowEl;
  }

  if (rowEl.tagName === "BUTTON") {
    let candidate: HTMLElement | null = rowEl.parentElement;
    while (candidate && candidate.tagName === "BUTTON") {
      candidate = candidate.parentElement;
    }
    return candidate ?? rowEl;
  }

  return rowEl;
}

function looksLikeCampaignContainer(el: HTMLElement): boolean {
  if (isInsideExtensionUi(el)) {
    return false;
  }
  const text = getCleanText(el);
  if (!text) {
    return false;
  }
  if (hasVisibleBoxArt(el)) {
    return true;
  }
  return looksLikeDateString(text) && parseFallbackEndDate(text) !== null;
}

function buildParsedRow(
  headerEl: HTMLElement,
  rowEl: HTMLElement
): ParsedCampaignRow | null {
  const titleEl = findTitleElement(headerEl) ?? findTitleElement(rowEl);
  if (!titleEl) {
    return null;
  }

  const gameName = getCleanText(titleEl);
  const gameKey = normalizeGameKey(gameName);
  if (!gameKey || BOILERPLATE_TITLES.has(gameKey)) {
    return null;
  }

  const rowText = getCleanText(rowEl);
  const headerText = getCleanText(headerEl);
  const fallbackEndAt =
    parseFallbackEndDate(headerText) ?? parseFallbackEndDate(rowText) ?? undefined;

  const campaignName =
    extractCampaignName(headerEl, titleEl, gameKey) ??
    extractCampaignName(rowEl, titleEl, gameKey);

  const mountEl = resolveSafeMountEl(headerEl, rowEl);

  return {
    rowEl,
    titleEl,
    mountEl,
    gameName,
    gameKey,
    ...(campaignName ? { campaignName } : {}),
    ...(fallbackEndAt ? { fallbackEndAt } : {})
  };
}

/**
 * Discovers Twitch Drops campaign rows inside `main` (or `root` when no `main` exists)
 * using semantic/structural heuristics instead of hashed CSS class names.
 */
export function findCampaignRowElements(root: ParentNode): ParsedCampaignRow[] {
  const scopeRoot = resolveScopeRoot(root);
  const scopeEl = scopeRoot instanceof Element ? scopeRoot : null;
  const results: ParsedCampaignRow[] = [];
  const seenRowEls = new Set<HTMLElement>();
  const seenRowAncestors = new Set<Element>();

  const overlapsSeenRow = (el: Element): boolean => {
    if (seenRowAncestors.has(el)) {
      return true;
    }
    let cur: Element | null = el;
    while (cur) {
      if (seenRowEls.has(cur as HTMLElement)) {
        return true;
      }
      cur = cur.parentElement;
    }
    return false;
  };

  const addIfUnique = (row: ParsedCampaignRow): void => {
    if (overlapsSeenRow(row.rowEl)) {
      return;
    }
    seenRowEls.add(row.rowEl);
    let ancestor: Element | null = row.rowEl.parentElement;
    while (ancestor) {
      if (seenRowAncestors.has(ancestor)) {
        break;
      }
      seenRowAncestors.add(ancestor);
      ancestor = ancestor.parentElement;
    }
    results.push(row);
  };

  // Pass 1: Semantic accordion headers/buttons (`aria-expanded`).
  const triggers: HTMLElement[] = [];
  for (const el of scopeRoot.querySelectorAll<HTMLElement>(
    "button[aria-expanded], [role='button'][aria-expanded], [aria-expanded]"
  )) {
    if (!isInsideExtensionUi(el) && !isInsideChromeLayout(el, scopeRoot)) {
      triggers.push(el);
    }
  }

  const triggerCountByAncestor = new Map<Element, number>();
  for (const trigger of triggers) {
    let cur: Element | null = trigger;
    while (cur) {
      if (
        cur === scopeEl ||
        cur.tagName === "MAIN" ||
        cur.tagName === "BODY" ||
        cur.tagName === "HTML" ||
        cur.getAttribute("role") === "main"
      ) {
        break;
      }
      triggerCountByAncestor.set(cur, (triggerCountByAncestor.get(cur) ?? 0) + 1);
      cur = cur.parentElement;
    }
  }

  for (const trigger of triggers) {
    if (!looksLikeCampaignContainer(trigger)) {
      const parent = trigger.parentElement;
      if (!parent || !looksLikeCampaignContainer(parent)) {
        continue;
      }
    }

    const rowEl = findRowContainer(trigger, scopeRoot, triggerCountByAncestor);
    if (overlapsSeenRow(rowEl)) {
      continue;
    }
    const parsed = buildParsedRow(trigger, rowEl);
    if (parsed) {
      addIfUnique(parsed);
    }
  }

  // Pass 2: Fallback card heuristic (article / campaign card with heading + box art or date).
  for (const card of scopeRoot.querySelectorAll<HTMLElement>(
    "article, [data-test-selector*='campaign'], li"
  )) {
    if (
      isInsideExtensionUi(card) ||
      isInsideChromeLayout(card, scopeRoot) ||
      overlapsSeenRow(card) ||
      !looksLikeCampaignContainer(card)
    ) {
      continue;
    }
    const parsed = buildParsedRow(card, card);
    if (parsed) {
      addIfUnique(parsed);
    }
  }

  return results;
}

function createPill(text: string, extraClass?: string): HTMLSpanElement {
  const pill = document.createElement("span");
  pill.className = extraClass ? `tdt-pill ${extraClass}` : "tdt-pill";
  pill.textContent = text;
  return pill;
}

function swallowEvent(event: Event): void {
  event.preventDefault();
  event.stopPropagation();
}

function getSafeMountTarget(row: ParsedCampaignRow): HTMLElement {
  let target: HTMLElement | null = row.mountEl;
  const enclosingButton = target.closest("button");
  if (enclosingButton) {
    target = enclosingButton.parentElement;
  }
  while (target && target.tagName === "BUTTON") {
    target = target.parentElement;
  }
  return target ?? row.rowEl;
}

function findExistingControls(
  row: ParsedCampaignRow,
  mountTarget: HTMLElement
): HTMLElement | null {
  const cached = rowToControlsMap.get(row.rowEl);
  if (
    cached &&
    (cached.controlsEl.isConnected || !mountTarget.isConnected) &&
    mountTarget.contains(cached.controlsEl)
  ) {
    return cached.controlsEl;
  }

  for (const el of mountTarget.querySelectorAll<HTMLElement>(".tdt-row-controls")) {
    const ownerRow = controlsToRowMap.get(el);
    if (ownerRow) {
      if (ownerRow === row.rowEl) {
        return el;
      }
      // Never reuse controls bound to a different campaign row.
      continue;
    }

    const attr = el.getAttribute("data-tdt-controls-for");
    if (attr && attr !== row.gameKey) {
      continue;
    }

    if (row.rowEl.contains(el)) {
      return el;
    }
    if (
      row.rowEl.tagName === "BUTTON" &&
      row.rowEl.parentElement === mountTarget &&
      row.rowEl.nextElementSibling === el
    ) {
      return el;
    }
  }

  return null;
}

function createControlsElement(row: ParsedCampaignRow): ControlRefs {
  const controlsEl = document.createElement("div");
  controlsEl.className = "tdt-root tdt-row-controls";
  controlsEl.setAttribute("data-tdt-controls-for", row.gameKey);
  controlsEl.setAttribute("role", "group");
  controlsEl.setAttribute("aria-label", `Drop Tracker controls for ${row.gameName}`);

  const gameLabelEl = document.createElement("span");
  gameLabelEl.className = "tdt-row-game-label";
  const arrowEl = document.createElement("span");
  arrowEl.className = "tdt-row-game-arrow";
  arrowEl.setAttribute("aria-hidden", "true");
  arrowEl.textContent = "▲";
  const gameNameEl = document.createElement("span");
  gameNameEl.className = "tdt-row-game-name";
  gameLabelEl.appendChild(arrowEl);
  gameLabelEl.appendChild(gameNameEl);

  const pillsEl = document.createElement("div");
  pillsEl.className = "tdt-pills";

  const actionsEl = document.createElement("div");
  actionsEl.className = "tdt-actions";

  const followBtn = document.createElement("button");
  followBtn.type = "button";
  followBtn.className = "tdt-btn tdt-btn-follow";

  const ignoreBtn = document.createElement("button");
  ignoreBtn.type = "button";
  ignoreBtn.className = "tdt-btn tdt-btn-ignore";

  actionsEl.appendChild(followBtn);
  actionsEl.appendChild(ignoreBtn);
  controlsEl.appendChild(gameLabelEl);
  controlsEl.appendChild(pillsEl);
  controlsEl.appendChild(actionsEl);

  const stopPropagationOnly = (event: Event): void => {
    event.stopPropagation();
  };

  controlsEl.addEventListener("click", stopPropagationOnly);
  controlsEl.addEventListener("mousedown", stopPropagationOnly);
  controlsEl.addEventListener("pointerdown", stopPropagationOnly);
  controlsEl.addEventListener("pointerup", stopPropagationOnly);

  followBtn.addEventListener("mousedown", swallowEvent);
  followBtn.addEventListener("pointerdown", stopPropagationOnly);
  followBtn.addEventListener("pointerup", stopPropagationOnly);
  followBtn.addEventListener("click", (event) => {
    swallowEvent(event);
    controlsToHandlersMap.get(controlsEl)?.onToggleFollow();
  });
  followBtn.addEventListener("keydown", (event) => {
    if (event.key === "Enter" || event.key === " ") {
      swallowEvent(event);
      controlsToHandlersMap.get(controlsEl)?.onToggleFollow();
    }
  });

  ignoreBtn.addEventListener("mousedown", swallowEvent);
  ignoreBtn.addEventListener("pointerdown", stopPropagationOnly);
  ignoreBtn.addEventListener("pointerup", stopPropagationOnly);
  ignoreBtn.addEventListener("click", (event) => {
    swallowEvent(event);
    controlsToHandlersMap.get(controlsEl)?.onToggleIgnore();
  });
  ignoreBtn.addEventListener("keydown", (event) => {
    if (event.key === "Enter" || event.key === " ") {
      swallowEvent(event);
      controlsToHandlersMap.get(controlsEl)?.onToggleIgnore();
    }
  });

  return { controlsEl, gameLabelEl, gameNameEl, pillsEl, followBtn, ignoreBtn };
}

function getOrHydrateRefs(
  row: ParsedCampaignRow,
  mountTarget: HTMLElement
): ControlRefs {
  const existingEl = findExistingControls(row, mountTarget);
  if (existingEl) {
    const cached = rowToControlsMap.get(row.rowEl);
    if (cached && cached.controlsEl === existingEl) {
      return cached;
    }

    const gameLabelEl = existingEl.querySelector<HTMLElement>(".tdt-row-game-label");
    const gameNameEl = existingEl.querySelector<HTMLElement>(".tdt-row-game-name");
    const pillsEl = existingEl.querySelector<HTMLElement>(".tdt-pills");
    const followBtn = existingEl.querySelector<HTMLButtonElement>(".tdt-btn-follow");
    const ignoreBtn = existingEl.querySelector<HTMLButtonElement>(".tdt-btn-ignore");
    if (gameLabelEl && gameNameEl && pillsEl && followBtn && ignoreBtn) {
      const refs: ControlRefs = {
        controlsEl: existingEl,
        gameLabelEl,
        gameNameEl,
        pillsEl,
        followBtn,
        ignoreBtn
      };
      rowToControlsMap.set(row.rowEl, refs);
      controlsToRowMap.set(existingEl, row.rowEl);
      return refs;
    }

    // Replace incomplete/corrupted element cleanly.
    controlsToRowMap.delete(existingEl);
    rowToControlsMap.delete(row.rowEl);
    existingEl.remove();
  }

  const refs = createControlsElement(row);
  if (row.rowEl.tagName === "BUTTON" && row.rowEl.parentElement === mountTarget) {
    row.rowEl.insertAdjacentElement("afterend", refs.controlsEl);
  } else {
    mountTarget.appendChild(refs.controlsEl);
  }
  rowToControlsMap.set(row.rowEl, refs);
  controlsToRowMap.set(refs.controlsEl, row.rowEl);
  return refs;
}

/**
 * Idempotently mounts or updates `.tdt-row-controls` (status pills + Follow/Ignore buttons)
 * using safe DOM APIs only. Click listeners are bound once and read the latest handlers.
 */
export function mountRowControls(
  row: ParsedCampaignRow,
  state: RowControlState,
  handlers: RowControlHandlers
): HTMLElement {
  const mountTarget = getSafeMountTarget(row);
  const refs = getOrHydrateRefs(row, mountTarget);

  controlsToHandlersMap.set(refs.controlsEl, handlers);
  refs.controlsEl.setAttribute("data-tdt-controls-for", row.gameKey);
  refs.controlsEl.setAttribute(
    "aria-label",
    `Drop Tracker controls for ${state.gameName}`
  );
  refs.gameNameEl.textContent = state.gameName;
  refs.gameLabelEl.title = state.gameName;
  refs.controlsEl.classList.toggle(
    "tdt-controls-followed",
    state.preference === "followed"
  );
  refs.controlsEl.classList.toggle(
    "tdt-controls-ignored",
    state.preference === "ignored"
  );

  // Update pills in place only when their signature changed.
  const isComplete = Boolean(state.allCollected || state.shouldDim);
  const unclaimedEarned = state.unclaimedEarnedWatchDrops ?? 0;
  const subDropCount = state.ignoredSubDropCount ?? 0;
  const showInfoEndingSoon =
    !isComplete &&
    !state.isEndingSoon &&
    Boolean(state.isDropStatusUnknown) &&
    state.msRemaining > 0 &&
    state.msRemaining <= ENDING_SOON_MS;
  const endingLabel =
    !isComplete && (state.isEndingSoon || showInfoEndingSoon)
      ? `Ends in ${formatTimeRemaining(state.msRemaining)}`
      : "";

  const pillSignature = isComplete
    ? `${state.isTempRevealed ? "H" : ""}|C|${unclaimedEarned > 0 ? "R" : "D"}`
    : `${state.isTempRevealed ? "H" : ""}|A|${state.isEndingSoon ? `U:${endingLabel}` : showInfoEndingSoon ? `I:${endingLabel}` : ""}|${state.isDropStatusUnknown ? "U" : ""}|${unclaimedEarned}|${state.totalWatchDrops > 0 ? `${state.collectedWatchDrops}/${state.totalWatchDrops}` : !state.isDropStatusUnknown && subDropCount > 0 ? "S" : ""}`;

  if (refs.pillSignature !== pillSignature) {
    refs.pillSignature = pillSignature;
    refs.pillsEl.replaceChildren();

    if (state.isTempRevealed) {
      refs.pillsEl.appendChild(createPill("Hidden", "tdt-pill-hidden"));
    }
    if (isComplete) {
      if (unclaimedEarned > 0) {
        refs.pillsEl.appendChild(createPill("Ready to claim", "tdt-pill-claim"));
      } else {
        refs.pillsEl.appendChild(createPill("Collected", "tdt-pill-collected"));
      }
    } else {
      if (state.isEndingSoon) {
        refs.pillsEl.appendChild(createPill(endingLabel, "tdt-pill-urgent"));
      } else if (showInfoEndingSoon) {
        refs.pillsEl.appendChild(createPill(endingLabel));
      }
      if (state.isDropStatusUnknown) {
        refs.pillsEl.appendChild(createPill("Drop status unknown"));
      }
      if (unclaimedEarned > 0) {
        refs.pillsEl.appendChild(
          createPill(`${unclaimedEarned} ready to claim`, "tdt-pill-claim")
        );
      }
      if (state.totalWatchDrops > 0) {
        refs.pillsEl.appendChild(
          createPill(`${state.collectedWatchDrops}/${state.totalWatchDrops} drops`)
        );
      } else if (!state.isDropStatusUnknown && subDropCount > 0) {
        refs.pillsEl.appendChild(createPill("Sub-only drops"));
      }
    }
  }

  const isFollowed = state.preference === "followed";
  refs.followBtn.textContent = isFollowed ? "Following" : "Follow";
  refs.followBtn.setAttribute("aria-pressed", isFollowed ? "true" : "false");
  refs.followBtn.setAttribute(
    "aria-label",
    isFollowed ? `Un-follow ${state.gameName}` : `Follow ${state.gameName}`
  );
  refs.followBtn.classList.toggle("tdt-btn-active", isFollowed);

  const isIgnored = state.preference === "ignored";
  refs.ignoreBtn.textContent = isIgnored ? "Un-ignore" : "Ignore";
  refs.ignoreBtn.setAttribute("aria-pressed", isIgnored ? "true" : "false");
  refs.ignoreBtn.setAttribute(
    "aria-label",
    isIgnored ? `Un-ignore ${state.gameName}` : `Ignore ${state.gameName}`
  );
  refs.ignoreBtn.classList.toggle("tdt-btn-active", isIgnored);

  return refs.controlsEl;
}

/**
 * Removes any `.tdt-row-controls` elements in `root` that are no longer
 * associated with an active discovered campaign row (e.g. sibling controls
 * left behind when Twitch unmounts `<button>` rows).
 */
export function pruneOrphanedControls(
  activeControls: Set<HTMLElement>,
  root: ParentNode = document
): void {
  const mountedControls = root.querySelectorAll<HTMLElement>(".tdt-row-controls");
  for (const el of mountedControls) {
    if (!activeControls.has(el)) {
      el.remove();
    }
  }
}
