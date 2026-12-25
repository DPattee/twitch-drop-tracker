export {};

const DEFAULT_SETTINGS = {
  enableFiltering: true,
  enableNotifications: false
};

chrome.runtime.onInstalled.addListener(async () => {
  const existing = await chrome.storage.sync.get(DEFAULT_SETTINGS);
  await chrome.storage.sync.set({
    ...DEFAULT_SETTINGS,
    ...existing
  });
});

chrome.runtime.onMessage.addListener(
  (message: { type?: string }, _sender, sendResponse) => {
    if (message?.type === "OPEN_SETTINGS") {
      chrome.runtime.openOptionsPage();
      sendResponse({ ok: true });
      return false;
    }
    return false;
  }
);
