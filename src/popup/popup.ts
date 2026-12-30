import {
  ENDING_SOON_MS,
  evaluateAllCampaigns,
  getActiveFollowedCampaigns
} from "../shared/campaignEvaluator";
import type {
  PageStatusResponse,
  RefreshCampaignsResponse
} from "../shared/messages";
import {
  formatEndDate,
  formatEndDateFull,
  formatRelativeTime,
  formatTimeRemaining,
  matchGamePreference
} from "../shared/normalize";
import {
  getCampaignCache,
  getGamePreferences,
  getSettings,
  onStorageChanged
} from "../shared/storage";
import type {
  CampaignCache,
  EvaluatedCampaign,
  GamePreference
} from "../shared/types";

const TWITCH_ORIGIN = "https://www.twitch.tv/";
const TWITCH_LOGIN_URL = "https://www.twitch.tv/login";
export const TIMESTAMP_REFRESH_INTERVAL_MS = 30_000;

type TabState = "not_twitch" | "needs_reload" | "other_twitch" | "campaigns";

const refreshBtn = document.getElementById(
  "refresh-btn"
) as HTMLButtonElement | null;
const refreshIcon = document.getElementById(
  "refresh-icon"
) as SVGElement | null;
const settingsBtn = document.getElementById(
  "settings-btn"
) as HTMLButtonElement | null;
const openCampaignsBtn = document.getElementById(
  "open-campaigns-btn"
) as HTMLButtonElement | null;
const toggleHiddenBtn = document.getElementById(
  "toggle-hidden-btn"
) as HTMLButtonElement | null;
const toggleFollowedBtn = document.getElementById(
  "toggle-followed-btn"
) as HTMLButtonElement | null;
const pageControlsHint = document.getElementById(
  "page-controls-hint"
) as HTMLParagraphElement | null;
const statusDot = document.getElementById(
  "status-dot"
) as HTMLSpanElement | null;
const statusText = document.getElementById(
  "status-text"
) as HTMLSpanElement | null;
const lastUpdatedEl = document.getElementById(
  "last-updated"
) as HTMLSpanElement | null;
const authBanner = document.getElementById(
  "auth-banner"
) as HTMLDivElement | null;
const activeCountBadge = document.getElementById(
  "active-count-badge"
) as HTMLSpanElement | null;
const campaignsList = document.getElementById(
  "campaigns-list"
) as HTMLDivElement | null;
const campaignsEmpty = document.getElementById(
  "campaigns-empty"
) as HTMLDivElement | null;
const filteringBadge = document.getElementById(
  "filtering-badge"
) as HTMLSpanElement | null;
const notificationsBadge = document.getElementById(
  "notifications-badge"
) as HTMLSpanElement | null;

let activeTabId: number | null = null;
let pageStatus: PageStatusResponse | null = null;
let tabState: TabState = "not_twitch";
let isRefreshing = false;
let isTogglingPageControl = false;
let transientErrorMessage: string | null = null;

function setBadge(el: HTMLElement | null, enabled: boolean): void {
  if (!el) {
    return;
  }
  el.textContent = enabled ? "On" : "Off";
  el.classList.toggle("on", enabled);
}

function setStatus(text: string, stateClass: "" | "active" | "warning"): void {
  if (statusText) {
    statusText.textContent = text;
  }
  if (statusDot) {
    statusDot.className = "status-dot";
    if (stateClass) {
      statusDot.classList.add(stateClass);
    }
  }
}

function renderPageControls(): void {
  if (!toggleHiddenBtn || !toggleFollowedBtn || !pageControlsHint) {
    return;
  }

  const onCampaigns =
    tabState === "campaigns" && activeTabId !== null && pageStatus !== null;

  const canToggleHidden =
    onCampaigns &&
    pageStatus !== null &&
    (pageStatus.tempShowHidden || pageStatus.hiddenCount > 0);
  const canToggleFollowed =
    onCampaigns &&
    pageStatus !== null &&
    (pageStatus.tempOnlyFollowed || pageStatus.nonFollowedCount > 0);

  if (canToggleHidden && pageStatus) {
    toggleHiddenBtn.disabled = isTogglingPageControl;
    toggleHiddenBtn.classList.toggle("is-active", pageStatus.tempShowHidden);
    toggleHiddenBtn.setAttribute(
      "aria-pressed",
      pageStatus.tempShowHidden ? "true" : "false"
    );
    toggleHiddenBtn.textContent = pageStatus.tempShowHidden
      ? `Re-hide ignored (${pageStatus.hiddenCount})`
      : `Temporarily show hidden (${pageStatus.hiddenCount})`;
  } else {
    toggleHiddenBtn.disabled = true;
    toggleHiddenBtn.classList.remove("is-active");
    toggleHiddenBtn.setAttribute("aria-pressed", "false");
    toggleHiddenBtn.textContent =
      onCampaigns && pageStatus
        ? `Temporarily show hidden (${pageStatus.hiddenCount})`
        : "Temporarily show hidden (0)";
  }

  toggleFollowedBtn.title =
    "Hide ignored and neutral rows until the page is refreshed";
  if (canToggleFollowed && pageStatus) {
    toggleFollowedBtn.disabled = isTogglingPageControl;
    toggleFollowedBtn.classList.toggle("is-active", pageStatus.tempOnlyFollowed);
    toggleFollowedBtn.setAttribute(
      "aria-pressed",
      pageStatus.tempOnlyFollowed ? "true" : "false"
    );
    toggleFollowedBtn.textContent = pageStatus.tempOnlyFollowed
      ? "Show all games"
      : "Temporarily only show followed";
  } else {
    toggleFollowedBtn.disabled = true;
    toggleFollowedBtn.classList.remove("is-active");
    toggleFollowedBtn.setAttribute("aria-pressed", "false");
    toggleFollowedBtn.textContent = "Temporarily only show followed";
  }

  let hintText = "";
  if (tabState === "not_twitch" || tabState === "other_twitch") {
    hintText = "Open /drops/campaigns to use temporary view controls.";
  } else if (tabState === "needs_reload") {
    hintText = "Reload the Twitch tab to activate controls.";
  } else if (onCampaigns && pageStatus?.tempOnlyFollowed) {
    hintText = "Showing followed games only until page refresh.";
  } else if (onCampaigns && pageStatus?.tempShowHidden) {
    hintText = "Showing hidden ignored games until page refresh.";
  } else if (onCampaigns && !canToggleHidden && !canToggleFollowed) {
    hintText = "No campaign rows detected on this page.";
  }

  pageControlsHint.textContent = hintText;
  pageControlsHint.hidden = hintText.length === 0;
}

function renderBanner(cache: CampaignCache | null): void {
  if (!authBanner) {
    return;
  }

  authBanner.className = "banner";

  if (transientErrorMessage) {
    authBanner.classList.add("error");
    authBanner.replaceChildren(document.createTextNode(transientErrorMessage));
    authBanner.hidden = false;
    return;
  }

  if (cache?.authState === "logged_out") {
    authBanner.classList.add("warning");
    const prefix = document.createTextNode(
      "Log in to Twitch to refresh Drops progress. "
    );
    const loginLink = document.createElement("a");
    loginLink.className = "banner-link";
    loginLink.href = TWITCH_LOGIN_URL;
    loginLink.target = "_blank";
    loginLink.rel = "noopener noreferrer";
    loginLink.textContent = "Log in";
    authBanner.replaceChildren(prefix, loginLink);
    authBanner.hidden = false;
    return;
  }

  if (cache?.authState === "error") {
    authBanner.classList.add("error");
    const message =
      cache.errorMessage?.trim() ||
      "Failed to refresh Twitch Drops campaigns.";
    authBanner.replaceChildren(document.createTextNode(message));
    authBanner.hidden = false;
    return;
  }

  if (cache?.authState === "authenticated" && cache.partialFailure) {
    authBanner.classList.add("warning");
    const message =
      cache.warningMessage?.trim() ||
      "Some campaign drop details could not be loaded.";
    authBanner.textContent = message;
    authBanner.hidden = false;
    return;
  }

  authBanner.replaceChildren();
  authBanner.hidden = true;
}

function buildWatchUrl(
  item: EvaluatedCampaign,
  matchedPref: GamePreference | undefined
): string {
  const slug = (item.campaign.gameSlug || matchedPref?.slug || "").trim();
  if (slug) {
    return `https://www.twitch.tv/directory/category/${encodeURIComponent(slug)}?filter=drops`;
  }
  return `https://www.twitch.tv/search?term=${encodeURIComponent(item.campaign.gameName)}`;
}

function createPill(text: string, variantClass?: string): HTMLSpanElement {
  const pill = document.createElement("span");
  pill.className = variantClass ? `tdt-pill ${variantClass}` : "tdt-pill";
  pill.textContent = text;
  return pill;
}

export function createCampaignCard(
  item: EvaluatedCampaign,
  prefs: Record<string, GamePreference>
): HTMLDivElement {
  const matchedPref = matchGamePreference(
    { id: item.campaign.gameId, name: item.campaign.gameName },
    prefs
  );

  const card = document.createElement("div");
  card.className = "campaign-card";

  const detailsUnavailable = Boolean(item.campaign.detailsUnavailable);

  if (
    item.isActive &&
    !detailsUnavailable &&
    !item.allCollected &&
    Number.isFinite(Date.parse(item.campaign.endAt))
  ) {
    card.setAttribute("data-tdt-card-end-at", item.campaign.endAt);
    card.setAttribute("data-tdt-uncollected", item.hasUncollected ? "1" : "0");
  }

  if (!detailsUnavailable && item.shouldGlowExpiring) {
    card.classList.add("tdt-glow-expiring");
  }
  if (!detailsUnavailable && item.shouldDim) {
    card.classList.add("tdt-dimmed");
  }

  const trigger = document.createElement("button");
  trigger.type = "button";
  trigger.className = "campaign-card-trigger";

  const gameTitle = document.createElement("div");
  gameTitle.className = "campaign-game";
  if (!detailsUnavailable && item.shouldGlowFollowed) {
    gameTitle.classList.add("tdt-glow-followed");
  }
  gameTitle.textContent = item.campaign.gameName;
  trigger.appendChild(gameTitle);

  const campaignName = item.campaign.name.trim();
  if (
    campaignName.length > 0 &&
    campaignName.toLowerCase() !== item.campaign.gameName.trim().toLowerCase()
  ) {
    const subtitle = document.createElement("div");
    subtitle.className = "campaign-name";
    subtitle.textContent = campaignName;
    trigger.appendChild(subtitle);
  }

  const pillsRow = document.createElement("div");
  pillsRow.className = "campaign-pills";

  if (detailsUnavailable) {
    if (item.msRemaining > 0 && item.msRemaining <= ENDING_SOON_MS) {
      const endsPill = createPill(
        `Ends in ${formatTimeRemaining(item.msRemaining)}`
      );
      endsPill.setAttribute("data-tdt-end-at", item.campaign.endAt);
      pillsRow.appendChild(endsPill);
    }
    pillsRow.appendChild(createPill("Drop status unknown"));
  } else if (item.allCollected) {
    if (item.unclaimedEarnedWatchDrops > 0) {
      pillsRow.appendChild(createPill("Ready to claim", "tdt-pill-claim"));
    } else {
      pillsRow.appendChild(createPill("Collected", "tdt-pill-collected"));
    }
  } else {
    if (item.shouldGlowExpiring || item.isEndingSoon) {
      const urgentText =
        item.msRemaining <= 0
          ? "Ended"
          : `Ends in ${formatTimeRemaining(item.msRemaining)}`;
      const urgentPill = createPill(urgentText, "tdt-pill-urgent");
      urgentPill.setAttribute("data-tdt-end-at", item.campaign.endAt);
      pillsRow.appendChild(urgentPill);
    }

    if (item.unclaimedEarnedWatchDrops > 0) {
      pillsRow.appendChild(
        createPill(
          `${item.unclaimedEarnedWatchDrops} ready to claim`,
          "tdt-pill-claim"
        )
      );
    }

    if (item.totalWatchDrops > 0) {
      pillsRow.appendChild(
        createPill(`${item.collectedWatchDrops}/${item.totalWatchDrops} drops`)
      );
    } else if (item.campaign.ignoredSubDropCount > 0) {
      pillsRow.appendChild(createPill("Sub-only drops"));
    }
  }

  if (pillsRow.childElementCount > 0) {
    trigger.appendChild(pillsRow);
  }

  trigger.addEventListener("click", () => {
    void chrome.runtime.sendMessage({
      type: "FOCUS_OR_OPEN_CAMPAIGNS",
      gameKey: item.campaign.gameKey,
      campaignId: item.campaign.id
    });
  });

  const watchBtn = document.createElement("button");
  watchBtn.type = "button";
  watchBtn.className = "watch-btn";
  watchBtn.textContent = "Watch";
  watchBtn.title = `Watch Drops-enabled ${item.campaign.gameName} streams`;
  watchBtn.addEventListener("click", () => {
    void chrome.tabs.create({ url: buildWatchUrl(item, matchedPref) });
  });

  const aside = document.createElement("div");
  aside.className = "campaign-card-aside";

  const endDate = formatEndDate(item.campaign.endAt);
  if (endDate) {
    const endDateEl = document.createElement("span");
    endDateEl.className = "campaign-end-date";
    if (
      !detailsUnavailable &&
      !item.allCollected &&
      (item.shouldGlowExpiring || item.isEndingSoon)
    ) {
      endDateEl.classList.add("is-urgent");
    }
    endDateEl.textContent = `Ends ${endDate}`;
    const fullEndDate = formatEndDateFull(item.campaign.endAt);
    endDateEl.title = fullEndDate ? `Ends ${fullEndDate}` : `Ends ${endDate}`;
    aside.appendChild(endDateEl);
  }

  aside.appendChild(watchBtn);

  card.append(trigger, aside);
  return card;
}

function getEmptyStateMessage(
  prefs: Record<string, GamePreference>,
  cache: CampaignCache | null
): string {
  const hasFollowedGame = Object.values(prefs).some(
    (pref) => pref.status === "followed"
  );
  if (!hasFollowedGame) {
    return "No followed games yet. Visit Drops Campaigns or open Settings to follow games.";
  }
  if (!cache) {
    return "No campaign data yet. Click Refresh to scan Twitch Drops.";
  }
  if (cache.authState === "logged_out") {
    return "Log in to Twitch to see active campaigns for followed games.";
  }
  if (cache.authState === "error") {
    return "Unable to load active Drops campaigns. Try Refresh again.";
  }
  return "No active Drops campaigns for your followed games right now.";
}

function renderCampaigns(
  prefs: Record<string, GamePreference>,
  cache: CampaignCache | null
): void {
  if (!campaignsList || !campaignsEmpty || !activeCountBadge) {
    return;
  }

  const evaluated = evaluateAllCampaigns(cache?.campaigns ?? [], prefs);
  const activeFollowed = getActiveFollowedCampaigns(evaluated);

  activeCountBadge.textContent = String(activeFollowed.length);
  activeCountBadge.classList.toggle("on", activeFollowed.length > 0);

  if (activeFollowed.length === 0) {
    campaignsList.replaceChildren();
    campaignsList.hidden = true;
    campaignsEmpty.textContent = getEmptyStateMessage(prefs, cache);
    campaignsEmpty.hidden = false;
    return;
  }

  const fragment = document.createDocumentFragment();
  for (const item of activeFollowed) {
    fragment.appendChild(createCampaignCard(item, prefs));
  }

  campaignsEmpty.hidden = true;
  campaignsList.hidden = false;
  campaignsList.replaceChildren(fragment);
}

export function refreshRelativeTimestamps(nowMs: number = Date.now()): void {
  if (lastUpdatedEl) {
    const rawFetchedAt = lastUpdatedEl.getAttribute("data-tdt-fetched-at");
    const fetchedAt = rawFetchedAt ? Number(rawFetchedAt) : 0;
    const nextLastUpdated =
      Number.isFinite(fetchedAt) && fetchedAt > 0
        ? `Last updated ${formatRelativeTime(fetchedAt, nowMs)}`
        : "Never scanned";
    if (lastUpdatedEl.textContent !== nextLastUpdated) {
      lastUpdatedEl.textContent = nextLastUpdated;
    }
  }

  if (campaignsList) {
    const timePills = campaignsList.querySelectorAll<HTMLElement>("[data-tdt-end-at]");
    for (const pill of timePills) {
      const endAt = pill.getAttribute("data-tdt-end-at");
      if (!endAt) {
        continue;
      }
      const parsedEnd = Date.parse(endAt);
      if (!Number.isFinite(parsedEnd)) {
        continue;
      }
      const remainingMs = parsedEnd - nowMs;
      const nextText =
        remainingMs <= 0
          ? "Ended"
          : `Ends in ${formatTimeRemaining(remainingMs)}`;
      if (pill.textContent !== nextText) {
        pill.textContent = nextText;
      }
    }

    const activeCards = campaignsList.querySelectorAll<HTMLElement>(
      ".campaign-card[data-tdt-card-end-at]"
    );
    for (const card of activeCards) {
      const endAt = card.getAttribute("data-tdt-card-end-at");
      if (!endAt) {
        continue;
      }
      const parsedEnd = Date.parse(endAt);
      if (!Number.isFinite(parsedEnd)) {
        continue;
      }
      const remainingMs = parsedEnd - nowMs;
      const isUncollected = card.getAttribute("data-tdt-uncollected") === "1";
      const endDateEl = card.querySelector<HTMLElement>(".campaign-end-date");
      const titleEl = card.querySelector<HTMLElement>(".campaign-game");

      if (remainingMs <= 0) {
        card.classList.remove("tdt-glow-expiring");
        titleEl?.classList.remove("tdt-glow-followed");
        endDateEl?.classList.remove("is-urgent");
      } else if (isUncollected && remainingMs <= ENDING_SOON_MS) {
        card.classList.add("tdt-glow-expiring");
        endDateEl?.classList.add("is-urgent");
        if (!card.querySelector(".tdt-pill-urgent[data-tdt-end-at]")) {
          const trigger = card.querySelector<HTMLElement>(".campaign-card-trigger");
          let pillsRow = trigger?.querySelector<HTMLElement>(".campaign-pills");
          if (!pillsRow && trigger) {
            pillsRow = document.createElement("div");
            pillsRow.className = "campaign-pills";
            trigger.appendChild(pillsRow);
          }
          if (pillsRow) {
            const urgentPill = createPill(
              `Ends in ${formatTimeRemaining(remainingMs)}`,
              "tdt-pill-urgent"
            );
            urgentPill.setAttribute("data-tdt-end-at", endAt);
            pillsRow.prepend(urgentPill);
          }
        }
      }
    }
  }
}

async function renderDataState(): Promise<void> {
  const [settings, prefs, cache] = await Promise.all([
    getSettings(),
    getGamePreferences(),
    getCampaignCache()
  ]);

  setBadge(filteringBadge, settings.enableFiltering);
  setBadge(notificationsBadge, settings.enableNotifications);

  if (lastUpdatedEl) {
    const nowMs = Date.now();
    if (cache && cache.fetchedAt > 0) {
      lastUpdatedEl.setAttribute("data-tdt-fetched-at", String(cache.fetchedAt));
    } else {
      lastUpdatedEl.removeAttribute("data-tdt-fetched-at");
    }
    const tooltipParts: string[] = [];
    if (cache?.lastAttemptedAt && cache.lastAttemptedAt > 0) {
      tooltipParts.push(
        `Last attempt: ${formatRelativeTime(cache.lastAttemptedAt, nowMs)}`
      );
    }
    if (cache?.lastErrorAt && cache.lastErrorAt > 0) {
      tooltipParts.push(
        `Last error: ${formatRelativeTime(cache.lastErrorAt, nowMs)}`
      );
    }
    if (tooltipParts.length > 0) {
      lastUpdatedEl.title = tooltipParts.join(" · ");
    } else {
      lastUpdatedEl.removeAttribute("title");
    }
    refreshRelativeTimestamps(nowMs);
  }

  renderBanner(cache);
  renderCampaigns(prefs, cache);
}

async function checkActiveTabStatus(): Promise<void> {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });

  if (!tab?.url?.startsWith(TWITCH_ORIGIN) || tab.id === undefined) {
    activeTabId = null;
    pageStatus = null;
    tabState = "not_twitch";
    setStatus("Not on twitch.tv", "");
    renderPageControls();
    return;
  }

  activeTabId = tab.id;

  try {
    const response = (await chrome.tabs.sendMessage(tab.id, {
      type: "GET_PAGE_STATUS"
    })) as PageStatusResponse | undefined;

    if (response?.ok && response.isDropsCampaignsPage) {
      pageStatus = response;
      tabState = "campaigns";
      setStatus("Active on Drops Campaigns", "active");
    } else if (response?.ok) {
      pageStatus = response;
      tabState = "other_twitch";
      setStatus("Active on twitch.tv", "active");
    } else {
      pageStatus = null;
      tabState = "needs_reload";
      setStatus("On Twitch — reload tab to activate", "warning");
    }
  } catch {
    pageStatus = null;
    tabState = "needs_reload";
    setStatus("On Twitch — reload tab to activate", "warning");
  }

  renderPageControls();
}

async function handleRefreshClick(): Promise<void> {
  if (isRefreshing || !refreshBtn) {
    return;
  }

  isRefreshing = true;
  transientErrorMessage = null;
  refreshBtn.disabled = true;
  refreshIcon?.classList.add("spinning");

  try {
    const response = (await chrome.runtime.sendMessage({
      type: "REFRESH_CAMPAIGNS"
    })) as RefreshCampaignsResponse | undefined;

    if (!response?.ok) {
      transientErrorMessage = "Failed to refresh Twitch Drops campaigns.";
    }
    await renderDataState();
  } catch (err) {
    transientErrorMessage =
      err instanceof Error
        ? err.message
        : "Failed to refresh Twitch Drops campaigns.";
    await renderDataState();
  } finally {
    isRefreshing = false;
    refreshBtn.disabled = false;
    refreshIcon?.classList.remove("spinning");
  }
}

async function sendTempFilterToggle(
  message:
    | { type: "SET_TEMP_SHOW_HIDDEN"; enabled: boolean }
    | { type: "SET_TEMP_ONLY_FOLLOWED"; enabled: boolean }
): Promise<void> {
  if (
    isTogglingPageControl ||
    tabState !== "campaigns" ||
    activeTabId === null ||
    !pageStatus
  ) {
    return;
  }

  isTogglingPageControl = true;
  renderPageControls();

  try {
    const response = (await chrome.tabs.sendMessage(
      activeTabId,
      message
    )) as PageStatusResponse | undefined;

    if (response?.ok) {
      pageStatus = response;
      tabState = response.isDropsCampaignsPage ? "campaigns" : "other_twitch";
    } else {
      pageStatus = null;
      tabState = "needs_reload";
      setStatus("On Twitch — reload tab to activate", "warning");
    }
  } catch {
    pageStatus = null;
    tabState = "needs_reload";
    setStatus("On Twitch — reload tab to activate", "warning");
  } finally {
    isTogglingPageControl = false;
    renderPageControls();
  }
}

refreshBtn?.addEventListener("click", () => {
  void handleRefreshClick();
});

settingsBtn?.addEventListener("click", () => {
  chrome.runtime.openOptionsPage();
});

toggleHiddenBtn?.addEventListener("click", () => {
  if (!pageStatus) {
    return;
  }
  void sendTempFilterToggle({
    type: "SET_TEMP_SHOW_HIDDEN",
    enabled: !pageStatus.tempShowHidden
  });
});

toggleFollowedBtn?.addEventListener("click", () => {
  if (!pageStatus) {
    return;
  }
  void sendTempFilterToggle({
    type: "SET_TEMP_ONLY_FOLLOWED",
    enabled: !pageStatus.tempOnlyFollowed
  });
});

openCampaignsBtn?.addEventListener("click", () => {
  void chrome.runtime.sendMessage({ type: "FOCUS_OR_OPEN_CAMPAIGNS" });
});

const unsubscribeStorage = onStorageChanged((_changes, areaName) => {
  if (areaName === "sync" || areaName === "local") {
    void renderDataState();
  }
});

let timestampRefreshTimer: ReturnType<typeof setInterval> | null =
  window.setInterval(() => {
    refreshRelativeTimestamps();
  }, TIMESTAMP_REFRESH_INTERVAL_MS);

function cleanupPopup(): void {
  unsubscribeStorage();
  if (timestampRefreshTimer !== null) {
    window.clearInterval(timestampRefreshTimer);
    timestampRefreshTimer = null;
  }
  window.removeEventListener("pagehide", cleanupPopup);
}

window.addEventListener("pagehide", cleanupPopup);

void renderDataState();
void checkActiveTabStatus();
