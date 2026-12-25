(() => {
  type LegacySettings = {
    enableFiltering: boolean;
    enableNotifications: boolean;
  };

  const DEFAULT_SETTINGS: LegacySettings = {
    enableFiltering: true,
    enableNotifications: false
  };

  let currentSettings: LegacySettings = { ...DEFAULT_SETTINGS };
  let lastUrl = window.location.href;

  const isDropsCampaignsPage = (): boolean =>
    window.location.pathname.startsWith("/drops/campaigns");

  const logActiveRoute = (): void => {
    console.log(
      `[Twitch Drop Tracker] Active on ${window.location.pathname}${
        isDropsCampaignsPage() ? " (Drops Campaigns)" : ""
      }`
    );
  };

  const handleRouteChange = (): void => {
    if (window.location.href === lastUrl) {
      return;
    }
    lastUrl = window.location.href;
    logActiveRoute();
  };

  chrome.storage.sync.get(DEFAULT_SETTINGS, (stored) => {
    currentSettings = {
      ...DEFAULT_SETTINGS,
      ...(stored as Partial<LegacySettings>)
    };
    logActiveRoute();
  });

  chrome.storage.onChanged.addListener((changes, areaName) => {
    if (areaName !== "sync") {
      return;
    }
    if ("enableFiltering" in changes) {
      currentSettings.enableFiltering = Boolean(changes.enableFiltering.newValue);
    }
    if ("enableNotifications" in changes) {
      currentSettings.enableNotifications = Boolean(changes.enableNotifications.newValue);
    }
    console.log("[Twitch Drop Tracker] Settings updated:", currentSettings);
  });

  chrome.runtime.onMessage.addListener(
    (message: { type?: string }, _sender, sendResponse) => {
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
    }
  );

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
