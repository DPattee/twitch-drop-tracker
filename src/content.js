(() => {
  const DEFAULT_SETTINGS = {
    enableFiltering: true,
    enableNotifications: false
  };

  let currentSettings = { ...DEFAULT_SETTINGS };
  let lastUrl = window.location.href;

  const isDropsCampaignsPage = () =>
    window.location.pathname.startsWith("/drops/campaigns");

  const logActiveRoute = () => {
    console.log(
      `[Twitch Drop Tracker] Active on ${window.location.pathname}${
        isDropsCampaignsPage() ? " (Drops Campaigns)" : ""
      }`
    );
  };

  const handleRouteChange = () => {
    if (window.location.href === lastUrl) {
      return;
    }
    lastUrl = window.location.href;
    logActiveRoute();
  };

  chrome.storage.sync.get(DEFAULT_SETTINGS, (stored) => {
    currentSettings = { ...DEFAULT_SETTINGS, ...stored };
    logActiveRoute();
  });

  chrome.storage.onChanged.addListener((changes, areaName) => {
    if (areaName !== "sync") {
      return;
    }
    for (const [key, change] of Object.entries(changes)) {
      if (key in DEFAULT_SETTINGS) {
        currentSettings[key] = change.newValue;
      }
    }
    console.log("[Twitch Drop Tracker] Settings updated:", currentSettings);
  });

  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (message?.type === "GET_PAGE_STATUS") {
      sendResponse({
        ok: true,
        url: window.location.href,
        pathname: window.location.pathname,
        isDropsCampaignsPage: isDropsCampaignsPage(),
        settings: currentSettings
      });
      return false;
    }
    return false;
  });

  // Track Twitch SPA navigations without overriding page globals.
  window.addEventListener("popstate", handleRouteChange);
  const observer = new MutationObserver(() => {
    handleRouteChange();
  });
  observer.observe(document.documentElement, {
    childList: true,
    subtree: true
  });
})();
