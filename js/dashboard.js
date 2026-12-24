import { DMarketFetcher } from "./fetchers/dmarket.js";
import { DMarketP2PFetcher } from "./fetchers/dmarket_p2p.js";
import { CSFloatFetcher } from "./fetchers/csfloat.js";
import { BuffMarketFetcher } from "./fetchers/buffmarket.js";
import { CSMoneyFetcher } from "./fetchers/csmoney.js";
import { CSMoneyBotFetcher } from "./fetchers/csmoneybot.js";
import { YoupinFetcher } from "./fetchers/youpin.js";
import { SkinportFetcher } from "./fetchers/skinport.js";
import { Buff163Fetcher } from "./fetchers/buff163.js";
import { C5GameFetcher } from "./fetchers/c5game.js";
import { SteamFetcher } from "./fetchers/steam.js";
import { SkinSwapFetcher } from "./fetchers/skinswap.js";
import { SkinsFetcher } from "./fetchers/skins.js";
import { SkinPlaceFetcher } from "./fetchers/skinplace.js";
import { AvanMarketFetcher } from "./fetchers/avan.js";
import { AimMarketFetcher } from "./fetchers/aim.js";
import { Transaction } from "./fetchers/base.js";
import { downloadJSON, serializeTransaction } from "./utils.js";

import { getAvailableCurrencies } from "./currency.js";
import { timeAgo } from "./format.js";
import {
  applyPriceRules, exportPriceRules, importPriceRules, loadPriceRules, needsGross,
} from "./price_rules.js";
import settings, { loadSettings, saveSettings } from "./settings.js";
import { invalidateLedger } from "./modules/ledger.js";
import { initFetch } from "./modules/ui_fetch.js";
import { initFilters } from "./modules/ui_filters.js";
import { initMatchDialog } from "./modules/ui_match.js";
import { initPeriod, showDataPeriod } from "./modules/ui_period.js";
import { initReports } from "./modules/ui_reports.js";
import { initDetails } from "./modules/ui_details.js";
import { initRules } from "./modules/ui_rules.js";
import { $, initMenus, toast } from "./modules/ui_shell.js";
import { initSidebar, updateMarketCounts } from "./modules/ui_sidebar.js";
import { initStats } from "./modules/ui_stats.js";
import { initTable, reloadTable } from "./modules/ui_table.js";
import { initWallet } from "./modules/ui_wallet.js";

const state = {
  allSales: [],
  allBuys: [],
  inventory: [],
  savedAt: null,
  dataFetched: false,
  fetchers: [
    new DMarketFetcher(),
    new DMarketP2PFetcher(),
    new CSFloatFetcher(),
    new BuffMarketFetcher(),
    new CSMoneyFetcher(),
    new CSMoneyBotFetcher(),
    new SkinportFetcher(),
    new Buff163Fetcher(),
    new SteamFetcher(),
    new YoupinFetcher(),
    new C5GameFetcher(),
    new SkinSwapFetcher(),
    new SkinsFetcher(),
    new SkinPlaceFetcher(),
    new AvanMarketFetcher(),
    new AimMarketFetcher(),
  ],
};

// Edits made in the table: { buy, sell, match }. Older data has no `match`.
function setOverrides(saved) {
  window.txOverrides = { buy: {}, sell: {}, match: {}, ...saved };
}

// Take over a saved dataset (chrome.storage or a session file). Transactions
// are rebuilt, which turns their dates back into Dates and phases into English.
// The user's edits and price rules have to be set before: prices follow them.
function setDataset({ sales, buys, inventory, savedAt }) {
  // Old CSMoney Bot history can hold skins without a name; they carry no data.
  const rebuild = (list) =>
    (Array.isArray(list) ? list : [])
      .map((o) => new Transaction(o))
      .filter((t) => String(t.item_name || "").trim());
  state.allSales = rebuild(sales);
  state.allBuys = rebuild(buys);
  state.inventory = Array.isArray(inventory) ? inventory : [];
  state.savedAt = savedAt || null;
  state.dataFetched = state.allSales.length > 0 || state.allBuys.length > 0;
  applyPriceRules(state);
  invalidateLedger(state);
}

// CSMoney Bot trades from an older version, see needsGross.
function announceMissingPrices() {
  const n = [...state.allSales, ...state.allBuys].filter(needsGross).length;
  if (n === 0) return;
  toast(
    `${n} old CSMoney Bot ${n === 1 ? "trade needs" : "trades need"} the original price. ` +
      "Turn CSMoney Bot on and press Sync once.",
  );
}

const serializeDataset = () => ({
  sales: state.allSales.map(serializeTransaction),
  buys: state.allBuys.map(serializeTransaction),
  inventory: state.inventory,
  savedAt: state.savedAt || Date.now(),
});

function showSavedAt() {
  if ($("btn-fetch-all").disabled) return; // a sync is showing its progress there
  $("sync-status").textContent = state.savedAt ? `Saved ${timeAgo(state.savedAt)}` : "";
  $("sync-status").title = state.savedAt ? new Date(state.savedAt).toLocaleString() : "";
}

// After a sync or after loading data.
function showDataset() {
  showDataPeriod(state);
  updateMarketCounts(state);
  showSavedAt();
  reloadTable();
}

function saveSession() {
  if (!state.dataFetched) {
    toast("There is no data to save yet. Sync your markets first.");
    return;
  }
  const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, "-");
  downloadJSON(
    {
      app: "CS2ProfitChecker",
      version: 1,
      ...serializeDataset(),
      txOverrides: window.txOverrides,
      priceRules: exportPriceRules(),
    },
    `cs2profit_session_${stamp}.json`,
  );
}

async function loadSession(file) {
  try {
    const data = JSON.parse(await file.text());
    if (!data?.sales?.length && !data?.buys?.length) {
      toast("This file has no sales or purchases. Is it a session file?");
      return;
    }
    if (data.txOverrides) setOverrides(data.txOverrides);
    importPriceRules(data.priceRules);
    setDataset({ ...data, savedAt: data.savedAt || Date.now() });
    showDataset();
    toast(`Loaded ${state.allSales.length} sales and ${state.allBuys.length} purchases.`);
    announceMissingPrices();
    // Keep it for the next time the dashboard opens.
    await chrome.storage.local.set({
      fetchedData: serializeDataset(),
      txOverrides: window.txOverrides,
    });
  } catch (e) {
    console.error("[Session] Load failed:", e);
    toast(`Could not load this session file: ${e.message}`);
  }
}

async function initCurrency() {
  const select = $("display-currency");
  select.append(new Option(settings.currency, settings.currency)); // until the list is read
  select.addEventListener("change", () => {
    saveSettings({ currency: select.value });
    reloadTable({ keepScroll: true });
  });
  const names = await getAvailableCurrencies();
  const first = ["USD", "EUR", "CNY"];
  const codes = [...first, ...Object.keys(names).filter((c) => !first.includes(c)).sort()];
  select.replaceChildren(...codes.map((c) => {
    const option = new Option(c, c);
    option.title = names[c] || c;
    return option;
  }));
  select.value = settings.currency;
}

async function init() {
  setOverrides();
  await loadSettings();
  await loadPriceRules();
  let stored = {};
  try {
    stored = await chrome.storage.local.get([
      "dateStart", "dateEnd", "txOverrides", "fetchedData", "showUnsold",
    ]);
  } catch (e) {
    console.warn("chrome.storage not available, using defaults:", e);
  }
  if (stored.txOverrides) setOverrides(stored.txOverrides);
  if (stored.fetchedData) setDataset(stored.fetchedData);

  // The Profit report's "Include unsold items".
  const includeUnsold = $("include-buys-checkbox");
  includeUnsold.checked = stored.showUnsold === true;
  includeUnsold.addEventListener("change", () => {
    chrome.storage.local.set({ showUnsold: includeUnsold.checked });
  });

  initMenus();
  initPeriod(state, stored, () => reloadTable());
  initSidebar(state);
  initFetch(state, showDataset);
  initWallet(state);
  initReports(state);
  initFilters();
  initMatchDialog();
  initDetails();
  initRules(state, () => {
    invalidateLedger(state);
    reloadTable({ keepScroll: true });
  });
  initStats();
  initTable(state);
  initCurrency();

  $("btn-save-session").addEventListener("click", saveSession);
  const fileInput = $("input-load-session");
  $("btn-load-session").addEventListener("click", () => fileInput.click());
  fileInput.addEventListener("change", async () => {
    if (fileInput.files[0]) await loadSession(fileInput.files[0]);
    fileInput.value = ""; // lets the same file be picked again
  });

  if (state.dataFetched) showDataset();
  else reloadTable();
  announceMissingPrices();
  setInterval(showSavedAt, 60000);
}

init();
