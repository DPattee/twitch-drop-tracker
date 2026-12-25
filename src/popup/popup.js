const DEFAULT_SETTINGS = {
  enableFiltering: true,
  enableNotifications: false
};

const TWITCH_ORIGIN = "https://www.twitch.tv/";
const DROPS_CAMPAIGNS_URL = "https://www.twitch.tv/drops/campaigns";

const settingsBtn = document.getElementById("settings-btn");
const openCampaignsBtn = document.getElementById("open-campaigns-btn");
const statusDot = document.getElementById("status-dot");
const statusText = document.getElementById("status-text");
const filteringBadge = document.getElementById("filtering-badge");
const notificationsBadge = document.getElementById("notifications-badge");

function setBadge(el, enabled) {
  el.textContent = enabled ? "On" : "Off";
  el.classList.toggle("on", Boolean(enabled));
}

function setStatus(text, stateClass) {
  statusText.textContent = text;
  statusDot.className = "status-dot";
  if (stateClass) {
    statusDot.classList.add(stateClass);
  }
}

async function loadSettingsSummary() {
  const settings = await chrome.storage.sync.get(DEFAULT_SETTINGS);
  setBadge(filteringBadge, settings.enableFiltering);
  setBadge(notificationsBadge, settings.enableNotifications);
}

async function checkActiveTabStatus() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });

  if (!tab?.url?.startsWith(TWITCH_ORIGIN)) {
    setStatus("Not on twitch.tv", "");
    return;
  }

  try {
    const response = await chrome.tabs.sendMessage(tab.id, {
      type: "GET_PAGE_STATUS"
    });
    if (response?.isDropsCampaignsPage) {
      setStatus("Active on Drops Campaigns", "active");
    } else {
      setStatus("Active on twitch.tv", "active");
    }
  } catch {
    setStatus("On Twitch — reload tab to activate", "warning");
  }
}

settingsBtn.addEventListener("click", () => {
  chrome.runtime.openOptionsPage();
});

openCampaignsBtn.addEventListener("click", () => {
  chrome.tabs.create({ url: DROPS_CAMPAIGNS_URL });
});

loadSettingsSummary();
checkActiveTabStatus();
