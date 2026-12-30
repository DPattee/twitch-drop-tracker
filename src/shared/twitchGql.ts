import { normalizeGameKey } from "./normalize";
import type { CampaignSnapshot, WatchDropStatus } from "./types";

export const TWITCH_GQL_ENDPOINT = "https://gql.twitch.tv/gql";
export const TWITCH_CLIENT_ID = "kimne78kx3ncx6brgo4mv6wki5h1ko";
export const DETAILS_BATCH_SIZE = 25;
export const MAX_STAGE2_CONCURRENCY = 2;
export const DEFAULT_GQL_TIMEOUT_MS = 15_000;
export const MAX_GQL_RETRIES = 2;
export const DEFAULT_RETRY_DELAY_MS = 500;
export const MAX_RETRY_AFTER_MS = 30_000;

export interface GqlFetchOptions {
  timeoutMs?: number;
  maxRetries?: number;
  retryDelayMs?: number;
  jitterRatio?: number;
  sleep?: (ms: number) => Promise<void>;
}

export interface GqlFetchResult {
  campaigns: CampaignSnapshot[];
  partialFailure: boolean;
  warningMessage?: string;
}

const AUTH_ERROR_PATTERN = /unauth|invalid.*token|not logged in|oauth/i;

const VIEWER_DROPS_DASHBOARD_QUERY = `
query ViewerDropsDashboard {
  currentUser {
    id
    login
    dropCampaigns {
      id
      name
      status
      startAt
      endAt
      game {
        id
        name
        slug
      }
      timeBasedDrops {
        id
        name
        requiredMinutesWatched
        benefitEdges {
          benefit {
            id
            name
          }
        }
        self {
          currentMinutesWatched
          isClaimed
        }
      }
      eventBasedDrops {
        id
        name
      }
    }
  }
}
`.trim();

const INVENTORY_QUERY = `
query Inventory {
  currentUser {
    id
    inventory {
      dropCampaignsInProgress {
        id
        name
        status
        startAt
        endAt
        game {
          id
          name
          slug
        }
        timeBasedDrops {
          id
          name
          requiredMinutesWatched
          benefitEdges {
            benefit {
              id
              name
            }
          }
          self {
            currentMinutesWatched
            isClaimed
          }
        }
        eventBasedDrops {
          id
          name
        }
      }
      gameEventDrops {
        id
        name
        lastAwardedAt
      }
    }
  }
}
`.trim();

const DROP_CAMPAIGN_DETAILS_QUERY = `
query DropCampaignDetails($dropID: ID!, $channelLogin: String!) {
  user(login: $channelLogin) {
    id
    dropCampaign(id: $dropID) {
      id
      name
      status
      startAt
      endAt
      game {
        id
        name
        slug
      }
      timeBasedDrops {
        id
        name
        requiredMinutesWatched
        benefitEdges {
          benefit {
            id
            name
          }
        }
        self {
          currentMinutesWatched
          isClaimed
        }
      }
      eventBasedDrops {
        id
        name
      }
    }
  }
}
`.trim();

export class TwitchGqlError extends Error {
  readonly authState: "logged_out" | "error";

  constructor(message: string, authState: "logged_out" | "error") {
    super(message);
    this.name = "TwitchGqlError";
    this.authState = authState;
  }
}

interface GqlOperation {
  operationName: string;
  variables?: Record<string, unknown>;
  query: string;
}

interface GqlResponseEnvelope {
  data?: unknown;
  errors?: Array<{ message?: unknown }>;
}

interface RawBenefitEdge {
  benefit?: {
    id?: unknown;
    name?: unknown;
  } | null;
}

interface RawTimeBasedDrop {
  id?: unknown;
  name?: unknown;
  requiredMinutesWatched?: unknown;
  currentMinutesWatched?: unknown;
  isClaimed?: unknown;
  benefitEdges?: unknown;
  self?: {
    currentMinutesWatched?: unknown;
    isClaimed?: unknown;
  } | null;
}

interface RawEventBasedDrop {
  id?: unknown;
  name?: unknown;
}

interface RawCampaign {
  id?: unknown;
  name?: unknown;
  status?: unknown;
  startAt?: unknown;
  endAt?: unknown;
  game?: {
    id?: unknown;
    name?: unknown;
    slug?: unknown;
  } | null;
  timeBasedDrops?: unknown;
  eventBasedDrops?: unknown;
}

interface NormalizedDropDraft {
  id: string;
  name: string;
  requiredMinutesWatched: number;
  currentMinutesWatched: number;
  isClaimed: boolean;
  benefitIds: string[];
}

interface MergedCampaignDraft {
  id: string;
  name: string;
  status: "ACTIVE" | "UPCOMING" | "EXPIRED";
  gameId: string;
  gameName: string;
  gameSlug?: string;
  startAt: string;
  endAt: string;
  drops: Map<string, NormalizedDropDraft>;
  eventDropIds: Set<string>;
  anonymousEventDropCount: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function asNonEmptyString(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function asNonNegativeNumber(value: unknown): number {
  if (typeof value === "number" && Number.isFinite(value) && value >= 0) {
    return value;
  }
  return 0;
}

/**
 * Unwraps a GraphQL `{ data: ... }` envelope if present; otherwise returns
 * the input unchanged so callers can handle both enveloped and unwrapped shapes.
 */
function unwrapGqlData(value: unknown): Record<string, unknown> | null {
  if (!isRecord(value)) {
    return null;
  }
  if ("data" in value) {
    return isRecord(value.data) ? value.data : null;
  }
  return value;
}

function normalizeCampaignStatus(
  raw: unknown,
  fallback: "ACTIVE" | "UPCOMING" | "EXPIRED"
): "ACTIVE" | "UPCOMING" | "EXPIRED" {
  if (typeof raw === "string") {
    const upper = raw.trim().toUpperCase();
    if (upper === "ACTIVE" || upper === "UPCOMING" || upper === "EXPIRED") {
      return upper;
    }
  }
  return fallback;
}

function extractBenefitIds(rawEdges: unknown): string[] {
  if (!Array.isArray(rawEdges)) {
    return [];
  }
  const ids = new Set<string>();
  for (const edge of rawEdges) {
    if (!isRecord(edge)) {
      continue;
    }
    const benefit = (edge as RawBenefitEdge).benefit;
    if (!isRecord(benefit)) {
      continue;
    }
    const id = asNonEmptyString(benefit.id);
    if (id) {
      ids.add(id);
    }
  }
  return Array.from(ids);
}

function extractBenefitAwardTimes(inventoryData: unknown): Map<string, number> {
  const result = new Map<string, number>();
  const root = unwrapGqlData(inventoryData);
  const currentUser = root && isRecord(root.currentUser) ? root.currentUser : null;
  const inventory =
    currentUser && isRecord(currentUser.inventory) ? currentUser.inventory : null;
  const gameEventDrops = inventory?.gameEventDrops;

  if (!Array.isArray(gameEventDrops)) {
    return result;
  }

  for (const entry of gameEventDrops) {
    if (!isRecord(entry)) {
      continue;
    }
    const id = asNonEmptyString(entry.id);
    const lastAwardedAt = asNonEmptyString(entry.lastAwardedAt);
    if (!id || !lastAwardedAt) {
      continue;
    }
    const parsedMs = Date.parse(lastAwardedAt);
    if (!Number.isFinite(parsedMs)) {
      continue;
    }
    const prev = result.get(id);
    if (prev === undefined || parsedMs > prev) {
      result.set(id, parsedMs);
    }
  }

  return result;
}

function extractDashboardCampaigns(dashboardData: unknown): RawCampaign[] {
  const root = unwrapGqlData(dashboardData);
  const currentUser = root && isRecord(root.currentUser) ? root.currentUser : null;
  const dropCampaigns = currentUser?.dropCampaigns;
  if (!Array.isArray(dropCampaigns)) {
    return [];
  }
  return dropCampaigns.filter(isRecord) as RawCampaign[];
}

function extractInProgressCampaigns(inventoryData: unknown): RawCampaign[] {
  const root = unwrapGqlData(inventoryData);
  const currentUser = root && isRecord(root.currentUser) ? root.currentUser : null;
  const inventory =
    currentUser && isRecord(currentUser.inventory) ? currentUser.inventory : null;
  const inProgress = inventory?.dropCampaignsInProgress;
  if (!Array.isArray(inProgress)) {
    return [];
  }
  return inProgress.filter(isRecord) as RawCampaign[];
}

/**
 * Extracts a single campaign record from a `DropCampaignDetails` response item.
 * Supports `{ data: { user: { dropCampaign } } }`, `{ user: { dropCampaign } }`,
 * `{ data: { dropCampaign } }`, `{ dropCampaign }`, or a raw campaign object.
 */
function extractCampaignFromDetailsEntry(
  entry: unknown,
  fallbackId?: string
): RawCampaign | null {
  const unwrapped = unwrapGqlData(entry);
  if (!unwrapped) {
    return null;
  }

  let candidate: unknown = null;
  if (isRecord(unwrapped.user) && isRecord(unwrapped.user.dropCampaign)) {
    candidate = unwrapped.user.dropCampaign;
  } else if (isRecord(unwrapped.dropCampaign)) {
    candidate = unwrapped.dropCampaign;
  } else if (
    "id" in unwrapped ||
    "timeBasedDrops" in unwrapped ||
    "eventBasedDrops" in unwrapped
  ) {
    candidate = unwrapped;
  }

  if (!isRecord(candidate)) {
    return null;
  }

  const rawCampaign = candidate as RawCampaign;
  if (!asNonEmptyString(rawCampaign.id) && fallbackId) {
    return { ...rawCampaign, id: fallbackId };
  }
  return rawCampaign;
}

/**
 * Normalizes `detailsData` into an array of raw campaign objects.
 * Accepts either:
 * - an array of `DropCampaignDetails` responses (raw `{ data: ... }` or unwrapped),
 * - a single `DropCampaignDetails` response object, or
 * - a `Record<campaignId, detailsResponseOrCampaign>` map.
 */
function extractDetailsCampaigns(detailsData: unknown): RawCampaign[] {
  if (!detailsData) {
    return [];
  }

  if (Array.isArray(detailsData)) {
    const out: RawCampaign[] = [];
    for (const item of detailsData) {
      const campaign = extractCampaignFromDetailsEntry(item);
      if (campaign) {
        out.push(campaign);
      }
    }
    return out;
  }

  if (!isRecord(detailsData)) {
    return [];
  }

  const looksLikeSingleEntry =
    "data" in detailsData ||
    "user" in detailsData ||
    "dropCampaign" in detailsData ||
    typeof detailsData.id === "string";

  if (looksLikeSingleEntry) {
    const single = extractCampaignFromDetailsEntry(detailsData);
    return single ? [single] : [];
  }

  const out: RawCampaign[] = [];
  for (const [key, value] of Object.entries(detailsData)) {
    const campaign = extractCampaignFromDetailsEntry(value, key);
    if (campaign) {
      out.push(campaign);
    }
  }
  return out;
}

function mergeCampaignIntoDrafts(
  drafts: Map<string, MergedCampaignDraft>,
  raw: RawCampaign,
  defaultStatus: "ACTIVE" | "UPCOMING" | "EXPIRED",
  preferEventDropCount: boolean
): void {
  const id = asNonEmptyString(raw.id);
  if (!id) {
    return;
  }

  const existing = drafts.get(id);
  const game = isRecord(raw.game) ? raw.game : null;

  const gameName = asNonEmptyString(game?.name) ?? existing?.gameName;
  if (!gameName) {
    return;
  }

  const draft: MergedCampaignDraft = existing ?? {
    id,
    name: asNonEmptyString(raw.name) ?? gameName,
    status: normalizeCampaignStatus(raw.status, defaultStatus),
    gameId: asNonEmptyString(game?.id) ?? "",
    gameName,
    gameSlug: asNonEmptyString(game?.slug),
    startAt: asNonEmptyString(raw.startAt) ?? "",
    endAt: asNonEmptyString(raw.endAt) ?? "",
    drops: new Map<string, NormalizedDropDraft>(),
    eventDropIds: new Set<string>(),
    anonymousEventDropCount: 0
  };

  if (existing) {
    draft.name = asNonEmptyString(raw.name) ?? draft.name;
    if (raw.status !== undefined && raw.status !== null) {
      draft.status = normalizeCampaignStatus(raw.status, draft.status);
    }
    draft.gameId = asNonEmptyString(game?.id) ?? draft.gameId;
    draft.gameName = gameName;
    draft.gameSlug = asNonEmptyString(game?.slug) ?? draft.gameSlug;
    draft.startAt = asNonEmptyString(raw.startAt) ?? draft.startAt;
    draft.endAt = asNonEmptyString(raw.endAt) ?? draft.endAt;
  }

  if (Array.isArray(raw.timeBasedDrops)) {
    for (const rawDrop of raw.timeBasedDrops) {
      if (!isRecord(rawDrop)) {
        continue;
      }
      const dropRecord = rawDrop as RawTimeBasedDrop;
      const dropId = asNonEmptyString(dropRecord.id);
      if (!dropId) {
        continue;
      }

      const self = isRecord(dropRecord.self) ? dropRecord.self : null;
      const dropName = asNonEmptyString(dropRecord.name) ?? "";
      const requiredMinutesWatched = asNonNegativeNumber(
        dropRecord.requiredMinutesWatched
      );
      const currentMinutesWatched = asNonNegativeNumber(
        self?.currentMinutesWatched ?? dropRecord.currentMinutesWatched
      );
      const isClaimed = Boolean(self?.isClaimed ?? dropRecord.isClaimed);
      const benefitIds = extractBenefitIds(dropRecord.benefitEdges);

      const prevDrop = draft.drops.get(dropId);
      if (!prevDrop) {
        draft.drops.set(dropId, {
          id: dropId,
          name: dropName,
          requiredMinutesWatched,
          currentMinutesWatched,
          isClaimed,
          benefitIds
        });
      } else {
        prevDrop.name = dropName || prevDrop.name;
        if (requiredMinutesWatched > 0 || prevDrop.requiredMinutesWatched === 0) {
          prevDrop.requiredMinutesWatched = Math.max(
            prevDrop.requiredMinutesWatched,
            requiredMinutesWatched
          );
        }
        prevDrop.currentMinutesWatched = Math.max(
          prevDrop.currentMinutesWatched,
          currentMinutesWatched
        );
        prevDrop.isClaimed = prevDrop.isClaimed || isClaimed;
        if (benefitIds.length > 0) {
          const mergedBenefits = new Set([...prevDrop.benefitIds, ...benefitIds]);
          prevDrop.benefitIds = Array.from(mergedBenefits);
        }
      }
    }
  }

  if (Array.isArray(raw.eventBasedDrops)) {
    let anonCount = 0;
    for (const rawEventDrop of raw.eventBasedDrops) {
      if (!isRecord(rawEventDrop)) {
        continue;
      }
      const eventDrop = rawEventDrop as RawEventBasedDrop;
      const eventId = asNonEmptyString(eventDrop.id);
      if (eventId) {
        draft.eventDropIds.add(eventId);
      } else {
        anonCount += 1;
      }
    }
    if (preferEventDropCount) {
      draft.anonymousEventDropCount = anonCount;
    } else if (draft.anonymousEventDropCount === 0) {
      draft.anonymousEventDropCount = anonCount;
    }
  }

  drafts.set(id, draft);
}

/**
 * Pure parser merging Twitch GQL responses into normalized `CampaignSnapshot[]`.
 *
 * Accepted shapes (each may be raw `{ data: ... }` or unwrapped):
 * - `dashboardData`: `{ currentUser: { dropCampaigns: [...] } }`
 * - `inventoryData`: `{ currentUser: { inventory: { dropCampaignsInProgress: [...], gameEventDrops: [...] } } }`
 * - `detailsData` (optional): array of `DropCampaignDetails` responses, a single response,
 *   or a `Record<campaignId, responseOrCampaign>` map.
 */
export function parseGqlResponses(
  dashboardData: unknown,
  inventoryData: unknown,
  detailsData?: unknown
): CampaignSnapshot[] {
  const drafts = new Map<string, MergedCampaignDraft>();
  const benefitAwardTimes = extractBenefitAwardTimes(inventoryData);

  for (const rawCampaign of extractDashboardCampaigns(dashboardData)) {
    mergeCampaignIntoDrafts(drafts, rawCampaign, "EXPIRED", false);
  }

  for (const rawCampaign of extractInProgressCampaigns(inventoryData)) {
    mergeCampaignIntoDrafts(drafts, rawCampaign, "ACTIVE", false);
  }

  for (const rawCampaign of extractDetailsCampaigns(detailsData)) {
    mergeCampaignIntoDrafts(drafts, rawCampaign, "ACTIVE", true);
  }

  const snapshots: CampaignSnapshot[] = [];

  for (const draft of drafts.values()) {
    const gameKey = normalizeGameKey(draft.gameName);
    if (!gameKey) {
      continue;
    }

    const campaignStartMs = Date.parse(draft.startAt);
    const hasValidStartAt = Number.isFinite(campaignStartMs);

    const watchDrops: WatchDropStatus[] = [];
    for (const drop of draft.drops.values()) {
      const earnedByTime =
        drop.requiredMinutesWatched > 0 &&
        drop.currentMinutesWatched >= drop.requiredMinutesWatched;

      const benefitAwarded =
        hasValidStartAt &&
        drop.benefitIds.length > 0 &&
        drop.benefitIds.every((benefitId) => {
          const awardedMs = benefitAwardTimes.get(benefitId);
          return awardedMs !== undefined && awardedMs >= campaignStartMs;
        });

      const isCollected = drop.isClaimed || earnedByTime || benefitAwarded;

      watchDrops.push({
        id: drop.id,
        name: drop.name,
        requiredMinutesWatched: drop.requiredMinutesWatched,
        currentMinutesWatched: drop.currentMinutesWatched,
        isClaimed: drop.isClaimed,
        isCollected
      });
    }

    const snapshot: CampaignSnapshot = {
      id: draft.id,
      name: draft.name,
      status: draft.status,
      gameId: draft.gameId,
      gameKey,
      gameName: draft.gameName,
      ...(draft.gameSlug ? { gameSlug: draft.gameSlug } : {}),
      startAt: draft.startAt,
      endAt: draft.endAt,
      watchDrops,
      ignoredSubDropCount: draft.eventDropIds.size + draft.anonymousEventDropCount
    };

    snapshots.push(snapshot);
  }

  return snapshots;
}

/**
 * Reads Twitch's `auth-token` cookie for authenticated GQL calls.
 * With `"incognito": "split"`, regular and incognito service workers query their
 * respective profile cookie stores; an explicit `storeId` may also be passed.
 * Never log, persist, or forward this value outside the GQL Authorization header.
 */
export async function getTwitchAuthToken(
  storeId?: string
): Promise<string | null> {
  if (typeof chrome === "undefined" || !chrome.cookies?.get) {
    return null;
  }
  try {
    const cookie = await chrome.cookies.get({
      url: "https://www.twitch.tv",
      name: "auth-token",
      ...(storeId ? { storeId } : {})
    });
    const value = cookie?.value?.trim();
    return value ? value : null;
  } catch {
    return null;
  }
}

function getGqlErrorMessages(envelope: GqlResponseEnvelope): string[] {
  if (!Array.isArray(envelope.errors)) {
    return [];
  }
  const messages: string[] = [];
  for (const err of envelope.errors) {
    if (isRecord(err) && typeof err.message === "string" && err.message.trim()) {
      messages.push(err.message.trim());
    }
  }
  return messages;
}

function defaultSleep(ms: number): Promise<void> {
  if (ms <= 0) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function parseRetryAfterMs(
  headerValue: string | null | undefined,
  nowMs: number = Date.now()
): number | null {
  if (!headerValue) {
    return null;
  }
  const trimmed = headerValue.trim();
  if (!trimmed) {
    return null;
  }
  if (/^\d+(\.\d+)?$/.test(trimmed)) {
    const seconds = Number(trimmed);
    if (Number.isFinite(seconds) && seconds >= 0) {
      return Math.min(Math.round(seconds * 1000), MAX_RETRY_AFTER_MS);
    }
  }
  const parsedDate = Date.parse(trimmed);
  if (Number.isFinite(parsedDate)) {
    return Math.min(Math.max(0, parsedDate - nowMs), MAX_RETRY_AFTER_MS);
  }
  return null;
}

function isAbortError(err: unknown): boolean {
  return (
    (err instanceof Error && err.name === "AbortError") ||
    (isRecord(err) && err.name === "AbortError")
  );
}

async function executeGqlBatch(
  operations: GqlOperation[],
  authToken: string,
  fetchImpl: typeof fetch,
  options: GqlFetchOptions = {}
): Promise<GqlResponseEnvelope[]> {
  const timeoutMs =
    typeof options.timeoutMs === "number" &&
    Number.isFinite(options.timeoutMs) &&
    options.timeoutMs >= 0
      ? options.timeoutMs
      : DEFAULT_GQL_TIMEOUT_MS;
  const maxRetries =
    typeof options.maxRetries === "number" &&
    Number.isFinite(options.maxRetries) &&
    options.maxRetries >= 0
      ? Math.floor(options.maxRetries)
      : MAX_GQL_RETRIES;
  const retryDelayMs =
    typeof options.retryDelayMs === "number" &&
    Number.isFinite(options.retryDelayMs) &&
    options.retryDelayMs >= 0
      ? options.retryDelayMs
      : DEFAULT_RETRY_DELAY_MS;
  const jitterRatio =
    typeof options.jitterRatio === "number" &&
    Number.isFinite(options.jitterRatio) &&
    options.jitterRatio > 0
      ? Math.min(options.jitterRatio, 1)
      : 0;
  const sleep = options.sleep ?? defaultSleep;

  let payload: unknown;

  for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
    const controller = new AbortController();
    let didTimeout = false;
    const timer = setTimeout(() => {
      didTimeout = true;
      controller.abort();
    }, timeoutMs);

    let response: Response;
    let shouldRetry = false;
    let retryDelayOverrideMs: number | null = null;
    let lastAttemptError: TwitchGqlError | null = null;

    try {
      response = await fetchImpl(TWITCH_GQL_ENDPOINT, {
        method: "POST",
        headers: {
          "Client-Id": TWITCH_CLIENT_ID,
          Authorization: `OAuth ${authToken}`,
          "Content-Type": "application/json"
        },
        body: JSON.stringify(operations),
        signal: controller.signal
      });

      if (response.status === 401) {
        throw new TwitchGqlError(
          "Twitch authentication expired. Please log in again.",
          "logged_out"
        );
      }

      if (
        response.status === 429 ||
        (response.status >= 500 && response.status <= 599)
      ) {
        shouldRetry = true;
        retryDelayOverrideMs = parseRetryAfterMs(
          response.headers?.get?.("Retry-After")
        );
        lastAttemptError = new TwitchGqlError(
          `Twitch GQL request failed with HTTP ${response.status}.`,
          "error"
        );
      } else if (!response.ok) {
        throw new TwitchGqlError(
          `Twitch GQL request failed with HTTP ${response.status}.`,
          "error"
        );
      } else {
        try {
          payload = await response.json();
          break;
        } catch (jsonErr) {
          if (didTimeout || isAbortError(jsonErr)) {
            shouldRetry = true;
            lastAttemptError = new TwitchGqlError(
              `Twitch GQL request timed out after ${timeoutMs}ms.`,
              "error"
            );
          } else {
            throw new TwitchGqlError(
              "Twitch GQL returned invalid JSON.",
              "error"
            );
          }
        }
      }
    } catch (err) {
      if (err instanceof TwitchGqlError) {
        throw err;
      }
      shouldRetry = true;
      if (didTimeout || isAbortError(err)) {
        lastAttemptError = new TwitchGqlError(
          `Twitch GQL request timed out after ${timeoutMs}ms.`,
          "error"
        );
      } else {
        const detail = err instanceof Error ? err.message : String(err);
        lastAttemptError = new TwitchGqlError(
          `Network error contacting Twitch GQL: ${detail}`,
          "error"
        );
      }
    } finally {
      clearTimeout(timer);
    }

    if (shouldRetry && attempt < maxRetries) {
      let delayMs: number;
      if (retryDelayOverrideMs !== null) {
        delayMs = retryDelayOverrideMs;
      } else {
        const baseDelay = Math.min(
          retryDelayMs * 2 ** attempt,
          MAX_RETRY_AFTER_MS
        );
        if (jitterRatio > 0 && baseDelay > 0) {
          const factor = 1 + (Math.random() * 2 - 1) * jitterRatio;
          delayMs = Math.min(
            MAX_RETRY_AFTER_MS,
            Math.max(0, Math.round(baseDelay * factor))
          );
        } else {
          delayMs = baseDelay;
        }
      }
      await sleep(delayMs);
      continue;
    }

    throw (
      lastAttemptError ??
      new TwitchGqlError("Twitch GQL request failed.", "error")
    );
  }

  if (!Array.isArray(payload) || payload.length < operations.length) {
    if (isRecord(payload)) {
      const topMessage = asNonEmptyString(payload.message);
      if (topMessage && AUTH_ERROR_PATTERN.test(topMessage)) {
        throw new TwitchGqlError(topMessage, "logged_out");
      }
      const errorMessages = getGqlErrorMessages(payload as GqlResponseEnvelope);
      const authError = errorMessages.find((msg) => AUTH_ERROR_PATTERN.test(msg));
      if (authError) {
        throw new TwitchGqlError(authError, "logged_out");
      }
      if (errorMessages.length > 0) {
        throw new TwitchGqlError(errorMessages.join("; "), "error");
      }
    }
    throw new TwitchGqlError(
      "Twitch GQL returned an unexpected response shape.",
      "error"
    );
  }

  const envelopes: GqlResponseEnvelope[] = [];
  for (let i = 0; i < operations.length; i += 1) {
    const item = payload[i];
    if (!isRecord(item)) {
      throw new TwitchGqlError(
        "Twitch GQL returned a malformed operation response.",
        "error"
      );
    }
    const envelope = item as GqlResponseEnvelope;
    const errorMessages = getGqlErrorMessages(envelope);
    const authError = errorMessages.find((msg) => AUTH_ERROR_PATTERN.test(msg));
    if (authError) {
      throw new TwitchGqlError(authError, "logged_out");
    }
    envelopes.push(envelope);
  }

  return envelopes;
}

function validateStage1Envelope(
  envelope: GqlResponseEnvelope,
  operationLabel: string,
  requiredUserField: "dropCampaigns" | "inventory"
): Record<string, unknown> {
  const errorMessages = getGqlErrorMessages(envelope);
  if (!isRecord(envelope.data)) {
    const joined = errorMessages.join("; ");
    throw new TwitchGqlError(
      joined || `Twitch GQL ${operationLabel} response is missing data.`,
      "error"
    );
  }

  const data = envelope.data;
  if (!("currentUser" in data)) {
    throw new TwitchGqlError(
      errorMessages[0] ??
        `Twitch GQL ${operationLabel} response is missing currentUser.`,
      "error"
    );
  }

  if (data.currentUser === null) {
    throw new TwitchGqlError("Not logged in to Twitch.", "logged_out");
  }

  if (!isRecord(data.currentUser)) {
    throw new TwitchGqlError(
      `Twitch GQL ${operationLabel} returned an unexpected currentUser shape.`,
      "error"
    );
  }

  const fieldValue = data.currentUser[requiredUserField];
  const hasErrors = Array.isArray(envelope.errors) && envelope.errors.length > 0;
  if (hasErrors && (fieldValue === undefined || fieldValue === null)) {
    throw new TwitchGqlError(
      errorMessages.join("; ") ||
        `Twitch GQL ${operationLabel} failed with missing ${requiredUserField}.`,
      "error"
    );
  }

  return data;
}

interface Stage2ChunkResult {
  failedIds: string[];
  responses: GqlResponseEnvelope[];
}

async function fetchStage2Chunk(
  chunk: string[],
  viewerLogin: string,
  token: string,
  fetchImpl: typeof fetch,
  options: GqlFetchOptions
): Promise<Stage2ChunkResult> {
  const operations: GqlOperation[] = chunk.map((dropID) => ({
    operationName: "DropCampaignDetails",
    variables: {
      dropID,
      channelLogin: viewerLogin
    },
    query: DROP_CAMPAIGN_DETAILS_QUERY
  }));

  const failedIds: string[] = [];
  const responses: GqlResponseEnvelope[] = [];

  try {
    const batchEnvelopes = await executeGqlBatch(
      operations,
      token,
      fetchImpl,
      options
    );
    for (let idx = 0; idx < chunk.length; idx += 1) {
      const dropId = chunk[idx];
      const envelope = batchEnvelopes[idx];
      if (!envelope) {
        failedIds.push(dropId);
        continue;
      }

      const errorMessages = getGqlErrorMessages(envelope);
      const data = isRecord(envelope.data) ? envelope.data : null;
      const user = data && isRecord(data.user) ? data.user : null;
      const dropCampaign =
        user && isRecord(user.dropCampaign) ? user.dropCampaign : null;

      if (errorMessages.length > 0 || !dropCampaign) {
        failedIds.push(dropId);
      }

      if (data) {
        responses.push(envelope);
      }
    }
  } catch (err) {
    if (err instanceof TwitchGqlError && err.authState === "logged_out") {
      throw err;
    }
    for (const dropId of chunk) {
      failedIds.push(dropId);
    }
  }

  return { failedIds, responses };
}

/**
 * Fetches active Twitch Drops campaigns and user inventory via a 2-stage
 * batched GraphQL flow with diagnostics for partial Stage 2 failures.
 */
export async function fetchCampaignsWithDiagnostics(
  authToken: string,
  fetchImpl: typeof fetch = fetch,
  options: GqlFetchOptions = {}
): Promise<GqlFetchResult> {
  const token = authToken.trim();
  if (!token) {
    throw new TwitchGqlError("Not logged in to Twitch.", "logged_out");
  }

  // Stage 1: single batched POST for ViewerDropsDashboard + Inventory.
  const [dashboardEnvelope, inventoryEnvelope] = await executeGqlBatch(
    [
      {
        operationName: "ViewerDropsDashboard",
        query: VIEWER_DROPS_DASHBOARD_QUERY
      },
      {
        operationName: "Inventory",
        query: INVENTORY_QUERY
      }
    ],
    token,
    fetchImpl,
    options
  );

  const dashboardData = validateStage1Envelope(
    dashboardEnvelope,
    "ViewerDropsDashboard",
    "dropCampaigns"
  );
  const inventoryData = validateStage1Envelope(
    inventoryEnvelope,
    "Inventory",
    "inventory"
  );

  const dashboardCurrentUser = isRecord(dashboardData.currentUser)
    ? dashboardData.currentUser
    : null;
  const viewerLogin = asNonEmptyString(dashboardCurrentUser?.login) ?? "";

  // Stage 2: expand any ACTIVE campaign not already expanded in Inventory or Dashboard.
  const expandedIds = new Set<string>();
  const activeCampaignIds = new Set<string>();

  for (const campaign of extractInProgressCampaigns(inventoryData)) {
    const id = asNonEmptyString(campaign.id);
    if (!id) {
      continue;
    }
    if (Array.isArray(campaign.timeBasedDrops)) {
      expandedIds.add(id);
    }
    if (normalizeCampaignStatus(campaign.status, "ACTIVE") === "ACTIVE") {
      activeCampaignIds.add(id);
    }
  }

  for (const campaign of extractDashboardCampaigns(dashboardData)) {
    const id = asNonEmptyString(campaign.id);
    if (!id) {
      continue;
    }
    if (Array.isArray(campaign.timeBasedDrops)) {
      expandedIds.add(id);
    }
    if (normalizeCampaignStatus(campaign.status, "EXPIRED") === "ACTIVE") {
      activeCampaignIds.add(id);
    }
  }

  const unexpandedActiveIds = Array.from(activeCampaignIds).filter(
    (id) => !expandedIds.has(id)
  );

  const unexpandedFailedIds = new Set<string>();
  const detailsResponses: GqlResponseEnvelope[] = [];
  let missingViewerLogin = false;

  if (unexpandedActiveIds.length > 0 && !viewerLogin) {
    missingViewerLogin = true;
    for (const id of unexpandedActiveIds) {
      unexpandedFailedIds.add(id);
    }
  } else if (unexpandedActiveIds.length > 0) {
    const chunks: string[][] = [];
    for (let i = 0; i < unexpandedActiveIds.length; i += DETAILS_BATCH_SIZE) {
      chunks.push(unexpandedActiveIds.slice(i, i + DETAILS_BATCH_SIZE));
    }

    if (chunks.length === 1) {
      const result = await fetchStage2Chunk(
        chunks[0],
        viewerLogin,
        token,
        fetchImpl,
        options
      );
      for (const id of result.failedIds) {
        unexpandedFailedIds.add(id);
      }
      detailsResponses.push(...result.responses);
    } else {
      const chunkResults: Array<Stage2ChunkResult | undefined> = new Array(
        chunks.length
      );
      let nextChunkIdx = 0;
      let loggedOutError: TwitchGqlError | null = null;

      const workerCount = Math.min(MAX_STAGE2_CONCURRENCY, chunks.length);
      const workers = Array.from({ length: workerCount }, async () => {
        while (loggedOutError === null) {
          const idx = nextChunkIdx;
          nextChunkIdx += 1;
          if (idx >= chunks.length) {
            break;
          }
          try {
            const res = await fetchStage2Chunk(
              chunks[idx],
              viewerLogin,
              token,
              fetchImpl,
              options
            );
            chunkResults[idx] = res;
          } catch (err) {
            if (err instanceof TwitchGqlError && err.authState === "logged_out") {
              loggedOutError = err;
              break;
            }
            throw err;
          }
        }
      });

      await Promise.all(workers);
      if (loggedOutError !== null) {
        throw loggedOutError;
      }

      for (const res of chunkResults) {
        if (!res) {
          continue;
        }
        for (const id of res.failedIds) {
          unexpandedFailedIds.add(id);
        }
        detailsResponses.push(...res.responses);
      }
    }
  }

  const campaigns = parseGqlResponses(
    dashboardEnvelope,
    inventoryEnvelope,
    detailsResponses
  );

  for (const campaign of campaigns) {
    if (
      unexpandedFailedIds.has(campaign.id) &&
      campaign.watchDrops.length === 0
    ) {
      campaign.detailsUnavailable = true;
    }
  }

  const partialFailure = unexpandedFailedIds.size > 0;
  let warningMessage: string | undefined;
  if (partialFailure) {
    warningMessage = missingViewerLogin
      ? "Viewer login unavailable; some campaign drop details could not be loaded."
      : "Some campaign drop details could not be loaded.";
  }

  return {
    campaigns,
    partialFailure,
    ...(warningMessage ? { warningMessage } : {})
  };
}

/**
 * Fetches active Twitch Drops campaigns and user inventory via a 2-stage
 * batched GraphQL flow without opening a browser tab.
 */
export async function fetchActiveCampaignsAndInventory(
  authToken: string,
  fetchImpl: typeof fetch = fetch,
  options: GqlFetchOptions = {}
): Promise<CampaignSnapshot[]> {
  const result = await fetchCampaignsWithDiagnostics(
    authToken,
    fetchImpl,
    options
  );
  return result.campaigns;
}
