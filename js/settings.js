// How the user left the dashboard: columns, view, currency, sort. Saved under
// one key in chrome.storage.local.
const KEY = "uiSettings";

const settings = {
  view: "sold", // all | sold | unsold | profit | loss
  currency: "USD",
  sortField: "sellDate",
  sortAscending: false,
  photos: true,
  compact: false,
  sidebar: true,
  hiddenColumns: [],
};

export default settings;

export async function loadSettings() {
  let stored = {};
  try {
    stored = await chrome.storage.local.get([KEY, "showDaysHeld", "showRoiDay", "showUnsold"]);
  } catch (e) {
    console.warn("[Settings] chrome.storage not available, using defaults:", e);
  }
  if (stored[KEY]) {
    Object.assign(settings, stored[KEY]);
  } else {
    // First run after the old dashboard: take over its three switches.
    if (stored.showDaysHeld === false) settings.hiddenColumns.push("heldDays");
    if (stored.showRoiDay === false) settings.hiddenColumns.push("pctPerDay");
    if (stored.showUnsold === true) settings.view = "all";
  }
}

export function saveSettings(changes) {
  Object.assign(settings, changes);
  try {
    chrome.storage.local.set({ [KEY]: settings });
  } catch (e) {
    console.warn("[Settings] Could not save:", e);
  }
}
