export {};

type LegacySettings = {
  enableFiltering: boolean;
  enableNotifications: boolean;
};

const DEFAULT_SETTINGS: LegacySettings = {
  enableFiltering: true,
  enableNotifications: false
};

const form = document.getElementById("settings-form") as HTMLFormElement | null;
const enableFilteringInput = document.getElementById(
  "enable-filtering"
) as HTMLInputElement | null;
const enableNotificationsInput = document.getElementById(
  "enable-notifications"
) as HTMLInputElement | null;
const resetBtn = document.getElementById("reset-btn") as HTMLButtonElement | null;
const statusMessage = document.getElementById("status-message") as HTMLSpanElement | null;

let clearTimer: ReturnType<typeof setTimeout> | null = null;

function showStatus(text: string): void {
  if (!statusMessage) {
    return;
  }
  statusMessage.textContent = text;
  if (clearTimer) {
    clearTimeout(clearTimer);
  }
  clearTimer = setTimeout(() => {
    if (statusMessage) {
      statusMessage.textContent = "";
    }
  }, 2500);
}

function applySettingsToForm(settings: LegacySettings): void {
  if (enableFilteringInput) {
    enableFilteringInput.checked = Boolean(settings.enableFiltering);
  }
  if (enableNotificationsInput) {
    enableNotificationsInput.checked = Boolean(settings.enableNotifications);
  }
}

async function loadSettings(): Promise<void> {
  const stored = (await chrome.storage.sync.get(
    DEFAULT_SETTINGS
  )) as Partial<LegacySettings>;
  applySettingsToForm({ ...DEFAULT_SETTINGS, ...stored });
}

form?.addEventListener("submit", async (event) => {
  event.preventDefault();
  const nextSettings: LegacySettings = {
    enableFiltering: Boolean(enableFilteringInput?.checked),
    enableNotifications: Boolean(enableNotificationsInput?.checked)
  };
  await chrome.storage.sync.set(nextSettings);
  showStatus("Settings saved.");
});

resetBtn?.addEventListener("click", async () => {
  await chrome.storage.sync.set(DEFAULT_SETTINGS);
  applySettingsToForm(DEFAULT_SETTINGS);
  showStatus("Defaults restored.");
});

void loadSettings();
