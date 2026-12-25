const DEFAULT_SETTINGS = {
  enableFiltering: true,
  enableNotifications: false
};

const form = document.getElementById("settings-form");
const enableFilteringInput = document.getElementById("enable-filtering");
const enableNotificationsInput = document.getElementById("enable-notifications");
const resetBtn = document.getElementById("reset-btn");
const statusMessage = document.getElementById("status-message");

let clearTimer = null;

function showStatus(text) {
  statusMessage.textContent = text;
  if (clearTimer) {
    clearTimeout(clearTimer);
  }
  clearTimer = setTimeout(() => {
    statusMessage.textContent = "";
  }, 2500);
}

function applySettingsToForm(settings) {
  enableFilteringInput.checked = Boolean(settings.enableFiltering);
  enableNotificationsInput.checked = Boolean(settings.enableNotifications);
}

async function loadSettings() {
  const stored = await chrome.storage.sync.get(DEFAULT_SETTINGS);
  applySettingsToForm({ ...DEFAULT_SETTINGS, ...stored });
}

form.addEventListener("submit", async (event) => {
  event.preventDefault();
  const nextSettings = {
    enableFiltering: enableFilteringInput.checked,
    enableNotifications: enableNotificationsInput.checked
  };
  await chrome.storage.sync.set(nextSettings);
  showStatus("Settings saved.");
});

resetBtn.addEventListener("click", async () => {
  await chrome.storage.sync.set(DEFAULT_SETTINGS);
  applySettingsToForm(DEFAULT_SETTINGS);
  showStatus("Defaults restored.");
});

loadSettings();
