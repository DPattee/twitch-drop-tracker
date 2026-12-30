import {
  ENDING_SOON_MS,
  evaluateAllCampaigns,
  evaluateCampaign,
  getBadgeSummary,
  isCampaignActive
} from "../shared/campaignEvaluator";
import type { RuntimeRequest } from "../shared/messages";
import { matchGamePreference, normalizeGameKey } from "../shared/normalize";
import {
  GAMES_META_KEY,
  GAMES_SHARD_PREFIX,
  SETTINGS_KEY,
  getCampaignCache,
  getCampaignCacheKey,
  getGamePreferences,
  getNotifiedCampaignIds,
  getNotifiedCampaignsKey,
  getSettings,
  isIncognitoContext,
  markCampaignsNotified,
  migrateLegacySettings,
  onStorageChanged,
  patchExistingGamePreferences,
  saveCampaignCache,
  type GameMetadataPatch
} from "../shared/storage";
import {
  TwitchGqlError,
  fetchCampaignsWithDiagnostics,
  getTwitchAuthToken
} from "../shared/twitchGql";
import type {
  CampaignCache,
  CampaignSnapshot,
  EvaluatedCampaign,
  ExtensionSettings,
  GamePreference
} from "../shared/types";

const SCAN_ALARM_NAME = "tdt-periodic-scan";
export const BADGE_REFRESH_ALARM_NAME = "tdt-badge-refresh";
const DROPS_CAMPAIGNS_URL = "https://www.twitch.tv/drops/campaigns";
const DROPS_CAMPAIGNS_PATTERN = "https://www.twitch.tv/drops/campaigns*";
const BADGE_COLOR_EXPIRING = "#ffb300";
const BADGE_COLOR_DEFAULT = "#9147ff";
export const MAX_NOTIFICATIONS_PER_SCAN = 3;

let inFlightScan: Promise<CampaignCache> | null = null;
let scanGeneration = 0;
let badgeUpdateSeq = 0;
let latestInvalidation: { generation: number; cache: CampaignCache } | null =
  null;
const knownShards = new Map<string, GamePreference[]>();

const SELF_WRITE_TOKEN_TTL_MS = 10_000;
const MAX_PENDING_SELF_WRITE_TOKENS = 16;

interface SelfCacheWriteToken {
  key: string;
  authState: CampaignCache["authState"];
  fetchedAt: number;
  lastAttemptedAt?: number;
  lastErrorAt?: number;
  campaignCount: number;
  firstId?: string;
  lastId?: string;
  createdAt: number;
}

interface SelfBackfillWriteToken {
  ts: number;
  patchedKeys: Set<string>;
  createdAt: number;
}

const pendingSelfCacheWrites: SelfCacheWriteToken[] = [];
const pendingSelfBackfillTokens: SelfBackfillWriteToken[] = [];
let lastBackfillTs = 0;

function pruneExpiredTokens<T extends { createdAt: number }>(
  tokens: T[],
  nowMs: number
): void {
  for (let i = tokens.length - 1; i >= 0; i -= 1) {
    if (nowMs - tokens[i].createdAt > SELF_WRITE_TOKEN_TTL_MS) {
      tokens.splice(i, 1);
    }
  }
  while (tokens.length > MAX_PENDING_SELF_WRITE_TOKENS) {
    tokens.shift();
  }
}

async function saveCampaignCacheFromBackground(
  cache: CampaignCache
): Promise<void> {
  const nowMs = Date.now();
  pruneExpiredTokens(pendingSelfCacheWrites, nowMs);
  const token: SelfCacheWriteToken = {
    key: getCampaignCacheKey(),
    authState: cache.authState,
    fetchedAt: cache.fetchedAt,
    lastAttemptedAt: cache.lastAttemptedAt,
    lastErrorAt: cache.lastErrorAt,
    campaignCount: cache.campaigns.length,
    firstId: cache.campaigns[0]?.id,
    lastId: cache.campaigns[cache.campaigns.length - 1]?.id,
    createdAt: nowMs
  };
  pendingSelfCacheWrites.push(token);
  try {
    await saveCampaignCache(cache);
  } catch (err) {
    const idx = pendingSelfCacheWrites.indexOf(token);
    if (idx !== -1) {
      pendingSelfCacheWrites.splice(idx, 1);
    }
    throw err;
  }
}

function consumeMatchingSelfCacheWrite(
  key: string,
  newValue: unknown
): boolean {
  if (!newValue || typeof newValue !== "object") {
    return false;
  }
  const candidate = newValue as Partial<CampaignCache>;
  const campaigns = Array.isArray(candidate.campaigns)
    ? candidate.campaigns
    : null;
  if (!campaigns) {
    return false;
  }

  const nowMs = Date.now();
  pruneExpiredTokens(pendingSelfCacheWrites, nowMs);

  const matchIdx = pendingSelfCacheWrites.findIndex(
    (token) =>
      token.key === key &&
      token.authState === candidate.authState &&
      token.fetchedAt === candidate.fetchedAt &&
      token.lastAttemptedAt === candidate.lastAttemptedAt &&
      token.lastErrorAt === candidate.lastErrorAt &&
      token.campaignCount === campaigns.length &&
      token.firstId === campaigns[0]?.id &&
      token.lastId === campaigns[campaigns.length - 1]?.id
  );
  if (matchIdx === -1) {
    return false;
  }
  pendingSelfCacheWrites.splice(matchIdx, 1);
  return true;
}

function consumeMatchingSelfBackfill(
  newUnion: Record<string, GamePreference>
): boolean {
  if (pendingSelfBackfillTokens.length === 0) {
    return false;
  }
  const nowMs = Date.now();
  pruneExpiredTokens(pendingSelfBackfillTokens, nowMs);
  if (pendingSelfBackfillTokens.length === 0) {
    return false;
  }

  const entries = Object.values(newUnion);
  if (entries.length === 0) {
    return false;
  }

  const matchIdx = pendingSelfBackfillTokens.findIndex((token) =>
    entries.some(
      (entry) =>
        entry.updatedAt === token.ts && token.patchedKeys.has(entry.key)
    )
  );
  if (matchIdx === -1) {
    return false;
  }
  pendingSelfBackfillTokens.splice(matchIdx, 1);
  return true;
}

function isEmptyTailShardRemovalOnly(
  changes: Record<string, chrome.storage.StorageChange>,
  changedShardKeys: string[]
): boolean {
  if (GAMES_META_KEY in changes || changedShardKeys.length === 0) {
    return false;
  }
  return changedShardKeys.every((shardKey) => {
    const change = changes[shardKey];
    return (
      Array.isArray(change?.oldValue) &&
      change.oldValue.length === 0 &&
      change.newValue === undefined
    );
  });
}

export async function configureAlarm(scanIntervalMinutes: number): Promise<void> {
  if (!Number.isFinite(scanIntervalMinutes) || scanIntervalMinutes <= 0) {
    await chrome.alarms.clear(SCAN_ALARM_NAME);
    return;
  }

  const existing =
    typeof chrome.alarms.get === "function"
      ? await chrome.alarms.get(SCAN_ALARM_NAME)
      : undefined;
  if (existing && existing.periodInMinutes === scanIntervalMinutes) {
    return;
  }

  await chrome.alarms.create(SCAN_ALARM_NAME, {
    periodInMinutes: scanIntervalMinutes
  });
}

export function computeNextBadgeTransitionMs(
  campaigns: CampaignSnapshot[],
  prefs: Record<string, GamePreference>,
  nowMs: number = Date.now()
): number | null {
  let earliestMs: number | null = null;

  const consider = (ts: number): void => {
    if (earliestMs === null || ts < earliestMs) {
      earliestMs = ts;
    }
  };

  for (const campaign of campaigns) {
    if (!isCampaignActive(campaign, nowMs)) {
      continue;
    }

    const evaluated = evaluateCampaign(campaign, prefs, nowMs);
    if (evaluated.preference !== "followed") {
      continue;
    }

    const endAtMs = Date.parse(campaign.endAt);
    if (!Number.isFinite(endAtMs) || endAtMs <= nowMs) {
      continue;
    }

    consider(endAtMs);

    if (evaluated.hasUncollected) {
      const expiringAtMs = endAtMs - ENDING_SOON_MS;
      if (expiringAtMs > nowMs) {
        consider(expiringAtMs);
      }
    }
  }

  return earliestMs !== null ? earliestMs + 50 : null;
}

async function scheduleNextBadgeRefreshAlarm(
  campaigns: CampaignSnapshot[],
  prefs: Record<string, GamePreference>,
  nowMs: number = Date.now()
): Promise<void> {
  const nextWhen = computeNextBadgeTransitionMs(campaigns, prefs, nowMs);
  if (nextWhen === null) {
    await chrome.alarms.clear(BADGE_REFRESH_ALARM_NAME);
    return;
  }

  const existing =
    typeof chrome.alarms.get === "function"
      ? await chrome.alarms.get(BADGE_REFRESH_ALARM_NAME)
      : undefined;
  if (
    existing &&
    typeof existing.scheduledTime === "number" &&
    Math.abs(existing.scheduledTime - nextWhen) <= 1000
  ) {
    return;
  }

  await chrome.alarms.create(BADGE_REFRESH_ALARM_NAME, { when: nextWhen });
}

async function updateBadgeFromState(
  campaigns?: CampaignSnapshot[],
  prefs?: Record<string, GamePreference>
): Promise<void> {
  const seq = ++badgeUpdateSeq;
  const [resolvedCampaigns, resolvedPrefs] = await Promise.all([
    campaigns !== undefined
      ? Promise.resolve(campaigns)
      : getCampaignCache().then((cache) => cache?.campaigns ?? []),
    prefs !== undefined ? Promise.resolve(prefs) : getGamePreferences()
  ]);

  if (seq !== badgeUpdateSeq) {
    return;
  }

  const nowMs = Date.now();
  const evaluated = evaluateAllCampaigns(resolvedCampaigns, resolvedPrefs, nowMs);
  const summary = getBadgeSummary(evaluated);

  await Promise.all([
    chrome.action.setBadgeText({
      text: summary.count === 0 ? "" : String(summary.count)
    }),
    chrome.action.setBadgeBackgroundColor({
      color: summary.hasExpiring ? BADGE_COLOR_EXPIRING : BADGE_COLOR_DEFAULT
    }),
    scheduleNextBadgeRefreshAlarm(resolvedCampaigns, resolvedPrefs, nowMs)
  ]);
}

async function backfillGameMetadata(
  campaigns: CampaignSnapshot[],
  prefs: Record<string, GamePreference>
): Promise<Record<string, GamePreference>> {
  const pendingPatches = new Map<string, GameMetadataPatch>();

  for (const campaign of campaigns) {
    const matched = matchGamePreference(
      { id: campaign.gameId, name: campaign.gameName },
      prefs
    );
    if (!matched) {
      continue;
    }

    const normalizedCampaignKey = normalizeGameKey(campaign.gameName);
    const isRenamed = Boolean(
      matched.twitchGameId &&
        campaign.gameId &&
        matched.twitchGameId === campaign.gameId &&
        normalizedCampaignKey &&
        normalizedCampaignKey !== matched.key
    );

    const existingPatch = pendingPatches.get(matched.key);
    const hasGameId = Boolean(matched.twitchGameId || existingPatch?.twitchGameId);
    const hasSlug = Boolean(matched.slug || existingPatch?.slug);
    const needsGameId = Boolean(!hasGameId && campaign.gameId);
    const needsSlug = Boolean((!hasSlug || isRenamed) && campaign.gameSlug);

    if (!isRenamed && !needsGameId && !needsSlug) {
      continue;
    }

    pendingPatches.set(matched.key, {
      key: isRenamed
        ? normalizedCampaignKey
        : existingPatch?.key ?? matched.key,
      ...(isRenamed
        ? { displayName: campaign.gameName }
        : existingPatch?.displayName
          ? { displayName: existingPatch.displayName }
          : {}),
      ...(existingPatch?.twitchGameId
        ? { twitchGameId: existingPatch.twitchGameId }
        : needsGameId || isRenamed
          ? { twitchGameId: campaign.gameId }
          : {}),
      ...(needsSlug
        ? { slug: campaign.gameSlug }
        : existingPatch?.slug
          ? { slug: existingPatch.slug }
          : {}),
      updatedAt: Date.now()
    });
  }

  if (pendingPatches.size === 0) {
    return prefs;
  }

  const nowMs = Date.now();
  const backfillTs = nowMs > lastBackfillTs ? nowMs : lastBackfillTs + 1;
  lastBackfillTs = backfillTs;

  const patchesToApply = Array.from(pendingPatches.values()).map((patch) => ({
    ...patch,
    updatedAt: backfillTs
  }));

  const patchedKeys = new Set<string>();
  for (const [matchedKey, patch] of pendingPatches.entries()) {
    patchedKeys.add(matchedKey);
    patchedKeys.add(patch.key);
  }

  pruneExpiredTokens(pendingSelfBackfillTokens, nowMs);
  const backfillToken: SelfBackfillWriteToken = {
    ts: backfillTs,
    patchedKeys,
    createdAt: nowMs
  };
  pendingSelfBackfillTokens.push(backfillToken);

  try {
    return await patchExistingGamePreferences(patchesToApply);
  } catch (err) {
    const idx = pendingSelfBackfillTokens.indexOf(backfillToken);
    if (idx !== -1) {
      pendingSelfBackfillTokens.splice(idx, 1);
    }
    throw err;
  }
}

async function notifyNewActiveCampaigns(
  evaluated: EvaluatedCampaign[],
  settings: ExtensionSettings,
  allCampaigns?: CampaignSnapshot[]
): Promise<void> {
  if (!settings.enableNotifications) {
    return;
  }

  const nowMs = Date.now();
  const campaignSource = allCampaigns ?? evaluated.map((item) => item.campaign);
  const activeIds = campaignSource
    .filter((campaign) => isCampaignActive(campaign, nowMs))
    .map((campaign) => campaign.id);

  const notified = await getNotifiedCampaignIds(nowMs, activeIds);
  const newlyDiscovered = evaluated.filter(
    (item) =>
      item.preference === "followed" &&
      item.isActive &&
      item.hasUncollected &&
      !(item.campaign.id in notified)
  );

  if (newlyDiscovered.length === 0) {
    return;
  }

  const notifiedIds: string[] = [];

  if (newlyDiscovered.length <= MAX_NOTIFICATIONS_PER_SCAN) {
    for (const item of newlyDiscovered) {
      const remaining = item.totalWatchDrops - item.collectedWatchDrops;
      const dropLabel = remaining === 1 ? "drop" : "drops";
      const message = item.campaign.name
        ? `${item.campaign.name} — ${remaining} watch ${dropLabel} available`
        : `${remaining} watch ${dropLabel} available`;

      try {
        await chrome.notifications.create(item.campaign.id, {
          type: "basic",
          iconUrl: "icons/icon128.png",
          title: `Active Twitch Drop: ${item.campaign.gameName}`,
          message
        });
        notifiedIds.push(item.campaign.id);
      } catch {
        // Ignore notification delivery errors without marking unshown IDs as notified.
      }
    }
  } else {
    const individualLimit = Math.max(0, MAX_NOTIFICATIONS_PER_SCAN - 1);
    const individualItems = newlyDiscovered.slice(0, individualLimit);
    const remainingItems = newlyDiscovered.slice(individualLimit);

    for (const item of individualItems) {
      const remaining = item.totalWatchDrops - item.collectedWatchDrops;
      const dropLabel = remaining === 1 ? "drop" : "drops";
      const message = item.campaign.name
        ? `${item.campaign.name} — ${remaining} watch ${dropLabel} available`
        : `${remaining} watch ${dropLabel} available`;

      try {
        await chrome.notifications.create(item.campaign.id, {
          type: "basic",
          iconUrl: "icons/icon128.png",
          title: `Active Twitch Drop: ${item.campaign.gameName}`,
          message
        });
        notifiedIds.push(item.campaign.id);
      } catch {
        // Ignore notification delivery errors without marking unshown IDs as notified.
      }
    }

    const gameNames = Array.from(
      new Set(
        remainingItems
          .map((item) => item.campaign.gameName)
          .filter((name) => Boolean(name))
      )
    );
    const summaryMessage =
      gameNames.length > 0
        ? gameNames.join(", ")
        : "Open Drops Campaigns to view all active drops.";

    try {
      await chrome.notifications.create(`tdt-batch-${nowMs}`, {
        type: "basic",
        iconUrl: "icons/icon128.png",
        title: `${remainingItems.length} more active Twitch Drops`,
        message: summaryMessage
      });
      for (const item of remainingItems) {
        notifiedIds.push(item.campaign.id);
      }
    } catch {
      // Ignore notification delivery errors without marking unshown IDs as notified.
    }
  }

  if (notifiedIds.length > 0) {
    await markCampaignsNotified(notifiedIds, nowMs, activeIds);
  }
}

async function sendTabMessageSafe(
  tabId: number,
  message: RuntimeRequest
): Promise<void> {
  try {
    await chrome.tabs.sendMessage(tabId, message);
  } catch {
    // Ignore missing-receiver errors (e.g., tab still loading or no content script).
  }
}

async function notifyOpenCampaignsTabs(fetchedAt: number): Promise<void> {
  const tabs = await chrome.tabs.query({ url: DROPS_CAMPAIGNS_PATTERN });
  await Promise.all(
    tabs
      .filter((tab): tab is chrome.tabs.Tab & { id: number } => tab.id !== undefined)
      .map((tab) =>
        sendTabMessageSafe(tab.id, {
          type: "CAMPAIGN_DATA_UPDATED",
          fetchedAt
        })
      )
  );
}

export async function focusOrOpenCampaigns(
  gameKey?: string,
  campaignId?: string
): Promise<void> {
  const tabs = await chrome.tabs.query({ url: DROPS_CAMPAIGNS_PATTERN });
  const existing = tabs.find(
    (tab): tab is chrome.tabs.Tab & { id: number } => tab.id !== undefined
  );

  if (existing) {
    if (existing.windowId !== undefined) {
      await chrome.windows.update(existing.windowId, { focused: true });
    }
    await chrome.tabs.update(existing.id, { active: true });
    if (gameKey) {
      await sendTabMessageSafe(existing.id, {
        type: "SCROLL_TO_GAME",
        gameKey,
        ...(campaignId ? { campaignId } : {})
      });
    }
    return;
  }

  let targetUrl = DROPS_CAMPAIGNS_URL;
  if (gameKey) {
    targetUrl += `#tdt-game=${encodeURIComponent(gameKey)}`;
    if (campaignId) {
      targetUrl += `&tdt-campaign=${encodeURIComponent(campaignId)}`;
    }
  }
  await chrome.tabs.create({ url: targetUrl });
}

async function restoreSupersededCache(fallback: CampaignCache): Promise<CampaignCache> {
  if (latestInvalidation && latestInvalidation.generation === scanGeneration) {
    await saveCampaignCacheFromBackground(latestInvalidation.cache);
    await updateBadgeFromState(latestInvalidation.cache.campaigns);
    return latestInvalidation.cache;
  }
  return (await getCampaignCache()) ?? fallback;
}

async function executeCampaignScan(_trigger: "manual" | "alarm"): Promise<CampaignCache> {
  const generation = scanGeneration;
  if (latestInvalidation && latestInvalidation.generation < generation) {
    latestInvalidation = null;
  }

  const token = await getTwitchAuthToken();
  if (generation !== scanGeneration) {
    return (
      (await getCampaignCache()) ?? {
        fetchedAt: 0,
        lastAttemptedAt: Date.now(),
        source: "gql",
        authState: "logged_out",
        campaigns: []
      }
    );
  }

  if (!token) {
    const now = Date.now();
    const cache: CampaignCache = {
      fetchedAt: now,
      lastAttemptedAt: now,
      source: "gql",
      authState: "logged_out",
      errorMessage: "Not logged in to Twitch.",
      campaigns: []
    };
    if (generation !== scanGeneration) {
      return (await getCampaignCache()) ?? cache;
    }
    await saveCampaignCacheFromBackground(cache);
    if (generation !== scanGeneration) {
      return restoreSupersededCache(cache);
    }
    await updateBadgeFromState([]);
    if (generation !== scanGeneration) {
      return restoreSupersededCache(cache);
    }
    await notifyOpenCampaignsTabs(cache.fetchedAt);
    return cache;
  }

  try {
    const result = await fetchCampaignsWithDiagnostics(token);
    const now = Date.now();
    const cache: CampaignCache = {
      fetchedAt: now,
      lastAttemptedAt: now,
      source: "gql",
      authState: "authenticated",
      ...(result.partialFailure
        ? {
            partialFailure: true,
            ...(result.warningMessage
              ? { warningMessage: result.warningMessage }
              : {})
          }
        : {}),
      campaigns: result.campaigns
    };
    if (generation !== scanGeneration) {
      return (await getCampaignCache()) ?? cache;
    }
    await saveCampaignCacheFromBackground(cache);
    if (generation !== scanGeneration) {
      return restoreSupersededCache(cache);
    }

    const [settings, initialPrefs] = await Promise.all([
      getSettings(),
      getGamePreferences()
    ]);
    if (generation !== scanGeneration) {
      return (await getCampaignCache()) ?? cache;
    }

    const prefs = await backfillGameMetadata(result.campaigns, initialPrefs);
    if (generation !== scanGeneration) {
      return (await getCampaignCache()) ?? cache;
    }

    const evaluated = evaluateAllCampaigns(result.campaigns, prefs);

    await updateBadgeFromState(result.campaigns, prefs);
    if (generation !== scanGeneration) {
      return (await getCampaignCache()) ?? cache;
    }

    await notifyNewActiveCampaigns(evaluated, settings, result.campaigns);
    if (generation !== scanGeneration) {
      return (await getCampaignCache()) ?? cache;
    }
    await notifyOpenCampaignsTabs(cache.fetchedAt);
    return cache;
  } catch (err) {
    if (err instanceof TwitchGqlError && err.authState === "logged_out") {
      const now = Date.now();
      const cache: CampaignCache = {
        fetchedAt: now,
        lastAttemptedAt: now,
        source: "gql",
        authState: "logged_out",
        errorMessage: err.message,
        campaigns: []
      };
      if (generation !== scanGeneration) {
        return (await getCampaignCache()) ?? cache;
      }
      await saveCampaignCacheFromBackground(cache);
      if (generation !== scanGeneration) {
        return restoreSupersededCache(cache);
      }
      await updateBadgeFromState([]);
      if (generation !== scanGeneration) {
        return restoreSupersededCache(cache);
      }
      await notifyOpenCampaignsTabs(cache.fetchedAt);
      return cache;
    }

    const previous = await getCampaignCache();
    const now = Date.now();
    const errorMessage =
      err instanceof Error
        ? err.message
        : "Failed to refresh Twitch Drops campaigns.";
    const cache: CampaignCache = {
      fetchedAt: previous?.fetchedAt ?? 0,
      lastAttemptedAt: now,
      lastErrorAt: now,
      source: "gql",
      authState: "error",
      errorMessage,
      campaigns: previous?.campaigns ?? []
    };
    if (generation !== scanGeneration) {
      return previous ?? cache;
    }
    await saveCampaignCacheFromBackground(cache);
    if (generation !== scanGeneration) {
      return restoreSupersededCache(cache);
    }
    await updateBadgeFromState(cache.campaigns);
    if (generation !== scanGeneration) {
      return restoreSupersededCache(cache);
    }
    await notifyOpenCampaignsTabs(cache.fetchedAt);
    return cache;
  }
}

export function runCampaignScan(
  trigger: "manual" | "alarm"
): Promise<CampaignCache> {
  if (inFlightScan) {
    return inFlightScan;
  }

  inFlightScan = executeCampaignScan(trigger).finally(() => {
    inFlightScan = null;
  });
  return inFlightScan;
}

async function initializeServiceWorker(): Promise<void> {
  const settings = await migrateLegacySettings();
  await configureAlarm(settings.scanIntervalMinutes);
  await updateBadgeFromState();
}

export async function handleNotificationClick(
  notificationId: string
): Promise<void> {
  try {
    const cache = await getCampaignCache();
    const campaign = cache?.campaigns.find((item) => item.id === notificationId);
    if (campaign) {
      await focusOrOpenCampaigns(campaign.gameKey, campaign.id);
    } else {
      await focusOrOpenCampaigns();
    }
  } finally {
    try {
      await chrome.notifications.clear(notificationId);
    } catch {
      // Ignore notification clear errors.
    }
  }
}

function isTwitchAuthTokenCookie(cookie: chrome.cookies.Cookie): boolean {
  if (cookie.name !== "auth-token") {
    return false;
  }
  const domain = cookie.domain.replace(/^\./, "").toLowerCase();
  return domain === "twitch.tv" || domain.endsWith(".twitch.tv");
}

async function isCookieInCurrentStore(
  cookie: chrome.cookies.Cookie
): Promise<boolean> {
  if (!cookie.storeId) {
    return true;
  }

  if (typeof chrome.cookies?.getAllCookieStores === "function") {
    try {
      const stores = await chrome.cookies.getAllCookieStores();
      if (Array.isArray(stores) && stores.length > 0) {
        return stores.some((store) => store.id === cookie.storeId);
      }
    } catch {
      // Fall back to incognito/storeId heuristic below.
    }
  }

  return isIncognitoContext() ? cookie.storeId !== "0" : cookie.storeId === "0";
}

export async function handleAuthCookieChanged(
  changeInfo: chrome.cookies.CookieChangeInfo
): Promise<void> {
  if (!changeInfo?.cookie || !isTwitchAuthTokenCookie(changeInfo.cookie)) {
    return;
  }

  if (changeInfo.removed && changeInfo.cause === "overwrite") {
    return;
  }

  if (!(await isCookieInCurrentStore(changeInfo.cookie))) {
    return;
  }

  const myGeneration = ++scanGeneration;
  const now = Date.now();

  if (changeInfo.removed) {
    const loggedOutCache: CampaignCache = {
      fetchedAt: 0,
      lastAttemptedAt: now,
      source: "gql",
      authState: "logged_out",
      errorMessage: "Not logged in to Twitch.",
      campaigns: []
    };
    latestInvalidation = { generation: myGeneration, cache: loggedOutCache };
    await saveCampaignCacheFromBackground(loggedOutCache);
    if (myGeneration !== scanGeneration) {
      return;
    }
    await updateBadgeFromState([]);
    if (myGeneration !== scanGeneration) {
      return;
    }
    await notifyOpenCampaignsTabs(now);
    return;
  }

  const invalidatedCache: CampaignCache = {
    fetchedAt: 0,
    lastAttemptedAt: now,
    source: "gql",
    authState: "logged_out",
    campaigns: []
  };
  latestInvalidation = { generation: myGeneration, cache: invalidatedCache };
  await saveCampaignCacheFromBackground(invalidatedCache);
  if (myGeneration !== scanGeneration) {
    return;
  }
  await updateBadgeFromState([]);
  if (inFlightScan) {
    try {
      await inFlightScan;
    } catch {
      // Ignore superseded scan errors before refreshing for the new session.
    }
  }
  if (myGeneration !== scanGeneration) {
    return;
  }
  await runCampaignScan("manual");
}

chrome.runtime.onInstalled.addListener(() => {
  void initializeServiceWorker().catch(() => {});
});

chrome.runtime.onStartup.addListener(() => {
  void initializeServiceWorker().catch(() => {});
});

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === SCAN_ALARM_NAME) {
    void runCampaignScan("alarm").catch(() => {});
  } else if (alarm.name === BADGE_REFRESH_ALARM_NAME) {
    void updateBadgeFromState().catch(() => {});
  }
});

chrome.notifications.onClicked.addListener((notificationId) => {
  void handleNotificationClick(notificationId).catch(() => {});
});

chrome.cookies.onChanged.addListener((changeInfo) => {
  void handleAuthCookieChanged(changeInfo).catch(() => {});
});

chrome.runtime.onMessage.addListener(
  (message: RuntimeRequest, _sender, sendResponse) => {
    if (!message || typeof message.type !== "string") {
      return false;
    }

    if (message.type === "REFRESH_CAMPAIGNS") {
      void runCampaignScan("manual")
        .then((cache) => {
          sendResponse({ ok: true, cache });
        })
        .catch((err) => {
          const now = Date.now();
          const fallbackCache: CampaignCache = {
            fetchedAt: 0,
            lastAttemptedAt: now,
            lastErrorAt: now,
            source: "gql",
            authState: "error",
            errorMessage:
              err instanceof Error ? err.message : "Failed to refresh campaigns.",
            campaigns: []
          };
          sendResponse({ ok: true, cache: fallbackCache });
        });
      return true;
    }

    if (message.type === "FOCUS_OR_OPEN_CAMPAIGNS") {
      void focusOrOpenCampaigns(message.gameKey, message.campaignId)
        .then(() => {
          sendResponse({ ok: true });
        })
        .catch(() => {
          sendResponse({ ok: true });
        });
      return true;
    }

    return false;
  }
);

async function seedActiveCachedCampaigns(): Promise<void> {
  const cache = await getCampaignCache();
  if (!cache || cache.campaigns.length === 0) {
    return;
  }

  const nowMs = Date.now();
  const activeIds = cache.campaigns
    .filter((campaign) => isCampaignActive(campaign, nowMs))
    .map((campaign) => campaign.id);

  if (activeIds.length === 0) {
    return;
  }

  await markCampaignsNotified(activeIds, nowMs, activeIds);
}

function addEntriesToUnion(
  union: Record<string, GamePreference>,
  entries: unknown
): void {
  if (!Array.isArray(entries)) {
    return;
  }
  for (const entry of entries) {
    if (
      entry &&
      typeof entry === "object" &&
      typeof (entry as GamePreference).key === "string" &&
      (entry as GamePreference).key.length > 0
    ) {
      const pref = entry as GamePreference;
      union[pref.key] = pref;
    }
  }
}

function collectShardUnion(
  changes: Record<string, chrome.storage.StorageChange>,
  shardKeys: string[],
  which: "oldValue" | "newValue"
): Record<string, GamePreference> {
  const union: Record<string, GamePreference> = {};
  for (const shardKey of shardKeys) {
    addEntriesToUnion(union, changes[shardKey]?.[which]);
  }
  return union;
}

function findNewlyFollowedPrefs(
  oldUnion: Record<string, GamePreference>,
  newUnion: Record<string, GamePreference>
): Record<string, GamePreference> {
  const oldEntries = Object.values(oldUnion);
  const newlyFollowed: Record<string, GamePreference> = {};

  for (const entry of Object.values(newUnion)) {
    if (entry.status !== "followed") {
      continue;
    }
    const previous =
      oldUnion[entry.key] ??
      (entry.twitchGameId
        ? oldEntries.find((old) => old.twitchGameId === entry.twitchGameId)
        : undefined);
    if (previous?.status !== "followed") {
      newlyFollowed[entry.key] = entry;
    }
  }

  return newlyFollowed;
}

async function seedNewlyFollowedGames(
  oldUnion: Record<string, GamePreference>,
  newUnion: Record<string, GamePreference>,
  missingShardKeys: string[]
): Promise<void> {
  let newlyFollowed = findNewlyFollowedPrefs(oldUnion, newUnion);
  if (Object.keys(newlyFollowed).length === 0) {
    return;
  }

  if (missingShardKeys.length > 0) {
    const extraShards = await chrome.storage.sync.get(missingShardKeys);
    for (const shardKey of missingShardKeys) {
      const shardValue = extraShards[shardKey];
      addEntriesToUnion(oldUnion, shardValue);
      if (!knownShards.has(shardKey) && Array.isArray(shardValue)) {
        knownShards.set(shardKey, shardValue as GamePreference[]);
      }
    }
    newlyFollowed = findNewlyFollowedPrefs(oldUnion, newUnion);
    if (Object.keys(newlyFollowed).length === 0) {
      return;
    }
  }

  const cache = await getCampaignCache();
  if (!cache || cache.campaigns.length === 0) {
    return;
  }

  const nowMs = Date.now();
  const activeIds: string[] = [];
  const matchingActiveIds: string[] = [];
  for (const campaign of cache.campaigns) {
    if (!isCampaignActive(campaign, nowMs)) {
      continue;
    }
    activeIds.push(campaign.id);
    if (
      matchGamePreference(
        { id: campaign.gameId, name: campaign.gameName },
        newlyFollowed
      )
    ) {
      matchingActiveIds.push(campaign.id);
    }
  }

  if (matchingActiveIds.length > 0) {
    await markCampaignsNotified(matchingActiveIds, nowMs, activeIds);
  }
}

onStorageChanged((changes, areaName) => {
  if (areaName === "sync") {
    const hasSettingsChange = SETTINGS_KEY in changes;
    if (hasSettingsChange) {
      const settingsChange = changes[SETTINGS_KEY];
      const oldSettings = settingsChange.oldValue as
        | Partial<ExtensionSettings>
        | undefined;
      const newSettings = settingsChange.newValue as
        | Partial<ExtensionSettings>
        | undefined;

      void getSettings()
        .then((settings) => configureAlarm(settings.scanIntervalMinutes))
        .catch(() => {});

      if (
        oldSettings?.enableNotifications !== true &&
        newSettings?.enableNotifications === true
      ) {
        void seedActiveCachedCampaigns().catch(() => {});
      }
    }

    const changedShardKeys = Object.keys(changes).filter((key) =>
      key.startsWith(GAMES_SHARD_PREFIX)
    );
    const prefsChanged =
      GAMES_META_KEY in changes || changedShardKeys.length > 0;
    let suppressedSelfBackfill = false;

    if (changedShardKeys.length > 0) {
      const oldUnion = collectShardUnion(changes, changedShardKeys, "oldValue");
      for (const [shardKey, entries] of knownShards.entries()) {
        if (!(shardKey in changes)) {
          addEntriesToUnion(oldUnion, entries);
        }
      }

      const newUnion = collectShardUnion(changes, changedShardKeys, "newValue");

      const oldMeta = changes[GAMES_META_KEY]?.oldValue as
        | { shardCount?: unknown }
        | undefined;
      const newMeta = changes[GAMES_META_KEY]?.newValue as
        | { shardCount?: unknown }
        | undefined;
      const oldShardCount =
        typeof oldMeta?.shardCount === "number" && oldMeta.shardCount > 0
          ? oldMeta.shardCount
          : 0;
      const newShardCount =
        typeof newMeta?.shardCount === "number" && newMeta.shardCount > 0
          ? newMeta.shardCount
          : 0;
      const maxShardCount = Math.max(oldShardCount, newShardCount);

      const missingShardKeys: string[] = [];
      for (let i = 0; i < maxShardCount; i += 1) {
        const shardKey = `${GAMES_SHARD_PREFIX}${i}`;
        if (!(shardKey in changes) && !knownShards.has(shardKey)) {
          missingShardKeys.push(shardKey);
        }
      }

      for (const shardKey of changedShardKeys) {
        const nextVal = changes[shardKey]?.newValue;
        if (Array.isArray(nextVal)) {
          knownShards.set(shardKey, nextVal as GamePreference[]);
        } else {
          knownShards.delete(shardKey);
        }
      }

      if (!hasSettingsChange) {
        suppressedSelfBackfill =
          consumeMatchingSelfBackfill(newUnion) ||
          isEmptyTailShardRemovalOnly(changes, changedShardKeys);
      }

      void seedNewlyFollowedGames(oldUnion, newUnion, missingShardKeys).catch(
        () => {}
      );
    }
    if (prefsChanged && !suppressedSelfBackfill) {
      void updateBadgeFromState().catch(() => {});
    }
    return;
  }

  if (areaName === "local") {
    const cacheKey = getCampaignCacheKey();
    if (cacheKey in changes) {
      if (!consumeMatchingSelfCacheWrite(cacheKey, changes[cacheKey]?.newValue)) {
        void updateBadgeFromState().catch(() => {});
      }
    }
    if (getNotifiedCampaignsKey() in changes) {
      // Explicitly tracked via partitioned key; no badge update needed.
    }
  }
});
