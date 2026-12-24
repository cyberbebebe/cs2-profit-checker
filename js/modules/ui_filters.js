// Search box, view tabs and the Filters menu.
import { marketLabel, marketOf } from "../markets.js";
import settings, { saveSettings } from "../settings.js";
import { parseNumberFilter, VIEW_TESTS } from "./ledger.js";
import { $, el, marketIcon } from "./ui_shell.js";

const SEARCH_DELAY_MS = 120;
let notify = () => {};

const MARKET_FILTERS = { buySource: "buy", sellSource: "sell" }; // row field -> id prefix
const chosen = { buySource: new Set(), sellSource: new Set() };

const numberInputs = () => [...document.querySelectorAll("#filter-menu [data-number]")];
const typeInputs = () => [...document.querySelectorAll("#filter-menu [data-type]")];

// The current choice, in the shape filterRows() takes.
export function filters() {
  return {
    search: $("table-search").value.trim(),
    ...chosen,
    types: typeInputs().filter((i) => i.checked).map((i) => i.dataset.type),
    numbers: Object.fromEntries(numberInputs().map((i) => [i.dataset.number, i.value])),
  };
}

export function onFiltersChange(callback) {
  notify = callback;
}

// Markets that appear in the period, also ones the user typed, plus the chosen
// ones.
export function setMarketOptions(rows) {
  for (const [field, side] of Object.entries(MARKET_FILTERS)) {
    const sources = new Set(rows.map((r) => r[field]).filter((s) => s && s !== "Unsold"));
    for (const source of chosen[field]) sources.add(source);
    const options = [...sources]
      .sort((a, b) => marketLabel(a).localeCompare(marketLabel(b)))
      .map((source) => {
        const input = el("input");
        input.type = "checkbox";
        input.value = source;
        const market = marketOf(source);
        return el("label", "check", input, ...(market ? [marketIcon(market)] : []), marketLabel(source));
      });
    const any = el("button", "link", "Any market");
    any.type = "button";
    $(`${side}-source-list`).replaceChildren(any, ...options);
  }
  showMarkets();
}

// The ticks, and the choice as text on the button.
function showMarkets() {
  for (const [field, side] of Object.entries(MARKET_FILTERS)) {
    const names = [...chosen[field]].map(marketLabel);
    const button = $(`filter-${side}-source`);
    button.firstElementChild.textContent =
      names.length === 0 ? "Any market" : names.length === 1 ? names[0] : `${names.length} markets`;
    button.title = names.join(", ");
    for (const input of $(`${side}-source-list`).querySelectorAll("input")) {
      input.checked = chosen[field].has(input.value);
    }
  }
}

function clearMarkets() {
  for (const field of Object.keys(MARKET_FILTERS)) chosen[field].clear();
}

// How many of the filtered rows each view tab holds.
export function setViewCounts(rows) {
  for (const tab of document.querySelectorAll("#view-tabs [data-view]")) {
    const n = rows.filter(VIEW_TESTS[tab.dataset.view]).length;
    tab.querySelector(".tab-count").textContent = n.toLocaleString("en-US");
  }
}

// Marks what is active: the number on the Filters button, unreadable inputs,
// and the Clear button.
function showState() {
  showMarkets();
  const f = filters();
  let active = f.types.length + (f.buySource.size ? 1 : 0) + (f.sellSource.size ? 1 : 0);
  for (const input of numberInputs()) {
    const test = parseNumberFilter(input.value);
    input.classList.toggle("invalid", test === undefined);
    if (test) active++;
  }
  $("filter-count").textContent = active || "";
  $("btn-clear-filters").hidden = active === 0 && !f.search;
  for (const tab of document.querySelectorAll("#view-tabs [data-view]")) {
    tab.setAttribute("aria-pressed", String(tab.dataset.view === settings.view));
  }
}

export function initFilters() {
  const changed = () => {
    showState();
    notify();
  };
  let timer;
  const changedSoon = () => {
    clearTimeout(timer);
    timer = setTimeout(changed, SEARCH_DELAY_MS);
  };

  const search = $("table-search");
  search.addEventListener("input", changedSoon);
  for (const input of numberInputs()) input.addEventListener("input", changedSoon);
  for (const input of typeInputs()) input.addEventListener("change", changed);
  for (const [field, side] of Object.entries(MARKET_FILTERS)) {
    const list = $(`${side}-source-list`);
    list.addEventListener("change", (e) => {
      if (e.target.checked) chosen[field].add(e.target.value);
      else chosen[field].delete(e.target.value);
      changed();
    });
    list.addEventListener("click", (e) => {
      if (!e.target.closest("button")) return; // "Any market"
      chosen[field].clear();
      list.hidePopover();
      changed();
    });
    // Escape closes only this list, not the Filters menu around it.
    list.parentNode.addEventListener("keydown", (e) => {
      if (e.key !== "Escape" || !list.matches(":popover-open")) return;
      e.stopPropagation();
      list.hidePopover();
    });
  }

  $("view-tabs").addEventListener("click", (e) => {
    const tab = e.target.closest("[data-view]");
    if (!tab) return;
    saveSettings({ view: tab.dataset.view });
    changed();
  });

  $("btn-clear-filters").addEventListener("click", () => {
    search.value = "";
    clearMarkets();
    for (const input of numberInputs()) input.value = "";
    for (const input of typeInputs()) input.checked = false;
    changed();
  });

  // "/" jumps to the search, Escape clears it.
  document.addEventListener("keydown", (e) => {
    if (e.key === "/" && !e.target.closest("input, select, textarea, dialog")) {
      e.preventDefault();
      search.focus();
    }
  });
  search.addEventListener("keydown", (e) => {
    if (e.key !== "Escape") return;
    search.value = "";
    search.blur();
    changed();
  });
  showState();
}
