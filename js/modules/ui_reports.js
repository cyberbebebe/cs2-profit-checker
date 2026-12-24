import { matchTransactions } from "../processor.js";
import { log, downloadJSON } from "../utils.js";
import { getAvailableCurrencies } from "../currency.js";
import { getFilteredTransactions } from "./ledger.js";
import {
  loadXlsx,
  saveWorkbook,
  buildProfitWorkbook,
  buildAccountingWorkbook,
} from "./xlsx_reports.js";

const TOP_CURRENCIES = ["USD", "EUR", "BGN"];

export function initReports(state) {
  initCurrencyDropdown();

  onExportClick("btn-profit-xlsx", "⏳ Calculating...", () => exportProfit(state));
  onExportClick("btn-tax-xlsx", "⏳ Generating...", (setLabel) => exportAccounting(state, setLabel));

  onClick("btn-profit-json", () => {
    if (!state.dataFetched) return;
    downloadJSON(matchTransactions(state.allSales, state.allBuys), "profit_dump.json");
  });
  onClick("btn-tax-json", () => {
    if (!state.dataFetched) return;
    const dump = { meta: { date: new Date() }, sales: state.allSales, buys: state.allBuys };
    downloadJSON(dump, "accounting_data.json");
  });
}

async function exportProfit(state) {
  if (!state.dataFetched) return alert("Please fetch data first!");
  const period = getFilteredTransactions(state);
  if (!period) return alert("Invalid dates or data not fetched.");
  if (period.filtered.length === 0) return alert("No sales found for this period!");

  await loadXlsx();
  const wb = await buildProfitWorkbook(period.filtered, period.endDate);
  saveWorkbook(wb, `Profit_Report_${period.startVal}_to_${period.endVal}.xlsx`);
}

async function exportAccounting(state, setLabel) {
  if (!state.dataFetched) return;
  const startVal = document.getElementById("report-start-month").value;
  const endVal = document.getElementById("report-end-month").value;
  const currency = document.getElementById("currency-select").value;
  if (!startVal || !endVal) return alert("Please select both Start and End months.");

  const [startYear, startMonth] = startVal.split("-").map(Number);
  const [endYear, endMonth] = endVal.split("-").map(Number);
  const startDate = new Date(startYear, startMonth - 1, 1);
  const endDate = new Date(endYear, endMonth, 0, 23, 59, 59); // last day of the month
  if (startDate > endDate) return alert("Start month cannot be later than End month.");

  await loadXlsx();
  const stock = await collectStock(state, setLabel);
  setLabel("⏳ Generating...");
  const wb = await buildAccountingWorkbook({
    buys: state.allBuys,
    sales: state.allSales,
    stock,
    currency,
    startDate,
    endDate,
  });
  saveWorkbook(wb, `Accounting_Report_${currency}_${startVal}_to_${endVal}.xlsx`);
  log("Accounting Report Generated.");
}

// Steam inventory (saved at sync) plus the stock held on DMarket (listed for
// sale or in the DMarket inventory), fetched fresh for the report.
async function collectStock(state, setLabel) {
  const items = [...(state.inventory || [])];
  const dmarket = (state.fetchers || []).find((f) => f.name === "DMarket");
  const enabled = localStorage.getItem("enable_DMarket") !== "false";
  if (typeof dmarket?.getStock !== "function" || !enabled) return { items, note: "" };

  try {
    setLabel("⏳ DMarket stock...");
    const held = await dmarket.getStock((msg) => setLabel(`⏳ ${msg}`));
    const known = new Set(items.map((item) => item.asset_id));
    items.push(...held.filter((item) => !known.has(item.asset_id)));
    log(`DMarket stock: ${held.length} items (on sale + inventory).`);
    return { items, note: "" };
  } catch (e) {
    const note = `DMarket stock could not be loaded (${e.message}); it is not included.`;
    log(note);
    return { items, note };
  }
}

// --- Buttons and the currency list -------------------------------------------

function onClick(id, handler) {
  document.getElementById(id)?.addEventListener("click", handler);
}

// Disables the button and shows a progress label on it while `task` runs. The
// button's own content (icon and text) is put back afterwards.
function onExportClick(id, busyLabel, task) {
  onClick(id, async () => {
    const btn = document.getElementById(id);
    const content = [...btn.childNodes];
    const setLabel = (text) => (btn.textContent = text);
    btn.disabled = true;
    setLabel(busyLabel);
    try {
      await new Promise((resolve) => setTimeout(resolve)); // let the label show
      await task(setLabel);
    } catch (e) {
      console.error(e);
      alert("Error: " + e.message);
    } finally {
      btn.replaceChildren(...content);
      btn.disabled = false;
    }
  });
}

async function initCurrencyDropdown() {
  const select = document.getElementById("currency-select");
  if (!select) return;

  const names = await getAvailableCurrencies();
  const others = Object.keys(names).filter((code) => !TOP_CURRENCIES.includes(code));
  const chosen = select.value;
  select.replaceChildren(
    ...[...TOP_CURRENCIES, ...others.sort()].map((code) => {
      const option = document.createElement("option");
      option.value = code;
      option.textContent = `${code} - ${names[code]}`;
      return option;
    }),
  );
  if (names[chosen]) select.value = chosen; // keep a choice made while loading
}
