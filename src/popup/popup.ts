export {};

type LegacySettings = {
  enableFiltering: boolean;
  enableNotifications: boolean;
};

const DEFAULT_SETTINGS: LegacySettings = {
  enableFiltering: true,
  enableNotifications: false
};

const TWITCH_ORIGIN = "https://www.twitch.tv/";
const DROPS_CAMPAIGNS_URL = "https://www.twitch.tv/drops/campaigns";

const settingsBtn = document.getElementById("settings-btn") as HTMLButtonElement | null;
const openCampaignsBtn = document.getElementById(
  "open-campaigns-btn"
) as HTMLButtonElement | null;
const statusDot = document.getElementById("status-dot") as HTMLSpanElement | null;
const statusText = document.getElementById("status-text") as HTMLSpanElement | null;
const filteringBadge = document.getElementById("filtering-badge") as HTMLSpanElement | null;
const notificationsBadge = document.getElementById(
  "notifications-badge"
) as HTMLSpanElement | null;

function setBadge(el: HTMLElement | null, enabled: boolean): void {
  if (!el) {
    return;
  }
  el.textContent = enabled ? "On" : "Off";
  el.classList.toggle("on", Boolean(enabled));
}

function setStatus(text: string, stateClass: string): void {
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

async function loadSettingsSummary(): Promise<void> {
  const settings = (await chrome.storage.sync.get(
    DEFAULT_SETTINGS
  )) as Partial<LegacySettings>;
  setBadge(filteringBadge, Boolean(settings.enableFiltering));
  setBadge(notificationsBadge, Boolean(settings.enableNotifications));
}

async function checkActiveTabStatus(): Promise<void> {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });

  if (!tab?.url?.startsWith(TWITCH_ORIGIN) || tab.id === undefined) {
    setStatus("Not on twitch.tv", "");
    return;
  }

  try {
    const response = (await chrome.tabs.sendMessage(tab.id, {
      type: "GET_PAGE_STATUS"
    })) as { isDropsCampaignsPage?: boolean } | undefined;
    if (response?.isDropsCampaignsPage) {
      setStatus("Active on Drops Campaigns", "active");
    } else {
      setStatus("Active on twitch.tv", "active");
    }
  } catch {
    setStatus("On Twitch — reload tab to activate", "warning");
  }
}

settingsBtn?.addEventListener("click", () => {
  chrome.runtime.openOptionsPage();
});

openCampaignsBtn?.addEventListener("click", () => {
  void chrome.tabs.create({ url: DROPS_CAMPAIGNS_URL });
});

void loadSettingsSummary();
void checkActiveTabStatus();
