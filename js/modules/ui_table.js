// The ledger table. Only the rows on screen exist in the page (about 25 of
// them, whatever the history's size); scrolling reuses their elements. All the
// data work is in ledger.js.
import { MARKETS, marketLabel, marketOf } from "../markets.js";
import { getItemImageUrl, loadItemImages } from "../item_images.js";
import { dayAndTime, duration, money, percent, toneOf } from "../format.js";
import settings, { saveSettings } from "../settings.js";
import { computeStats, filterRows, loadLedger, sortRows, VIEW_TESTS } from "./ledger.js";
import { filters, onFiltersChange, setMarketOptions, setViewCounts } from "./ui_filters.js";
import { missingDetails, openDetails } from "./ui_details.js";
import { needsSale, openMatchDialog } from "./ui_match.js";
import { renderStats } from "./ui_stats.js";
import { $, el, icon, toast } from "./ui_shell.js";

// `width` is a CSS grid track. Number columns keep their width whatever else is
// shown; the item and the two trades share the rest.
export const COLUMNS = [
  { field: "name", label: "Item", width: "minmax(228px, 2.4fr)", fixed: true },
  { field: "buyDate", label: "Bought", width: "minmax(154px, 1fr)" },
  { field: "buyPrice", label: "Buy price", width: "minmax(96px, 6.2vw)", number: true },
  { field: "sellDate", label: "Sold", width: "minmax(154px, 1fr)" },
  { field: "sellPrice", label: "Sell income", width: "minmax(100px, 6.2vw)", number: true },
  { field: "profit", label: "Profit", width: "minmax(88px, 6.2vw)", number: true },
  { field: "profitPct", label: "Profit %", width: "minmax(76px, 5.2vw)", number: true },
  { field: "heldDays", label: "Held", width: "minmax(54px, 3.9vw)", number: true, hint: "Time from purchase to sale" },
  { field: "pctPerDay", label: "Profit/Day", width: "minmax(84px, 5.4vw)", number: true, hint: "Profit % per day held. Less than a day counts as one day." },
];

const ROW_HEIGHT = { normal: 68, compact: 44 };
const OVERSCAN = 6; // extra rows drawn above and below the visible ones
const DASH = "—";

let app; // the shared state from dashboard.js
let ledger = null; // { rows, period, typedPrice } of the selected period
let matching = []; // rows that pass the search and filters, in any view
let shown = []; // those of the selected view, sorted
let loadId = 0; // drops the result of an outdated load

const live = new Map(); // row index -> row element on screen
const spare = []; // row elements to reuse
const scroller = () => $("table-scroll");
const rowHeight = () => (settings.compact ? ROW_HEIGHT.compact : ROW_HEIGHT.normal);

// ---------------------------------------------------------------------------
// Data -> screen
// ---------------------------------------------------------------------------

// After the data, the period, the currency or a manual link changed.
export async function reloadTable({ keepScroll = false } = {}) {
  const id = ++loadId;
  const result = await loadLedger(app, settings.currency);
  if (id !== loadId) return; // a newer load is on its way
  ledger = result;
  setMarketOptions(ledger?.rows || []);
  applyFilters({ keepScroll });
}

// After the filters or the sort order changed.
function applyFilters({ keepScroll = false } = {}) {
  matching = filterRows(ledger?.rows || [], filters());
  const inView = matching.filter(VIEW_TESTS[settings.view] || VIEW_TESTS.all);
  shown = sortRows(inView, settings.sortField, settings.sortAscending);
  if (!keepScroll) scroller().scrollTop = 0;
  updateSummary();
  redraw();
}

function updateSummary() {
  renderStats(ledger ? computeStats(shown, ledger.period) : null);
  setViewCounts(matching);
  const total = ledger?.rows.length || 0;
  const n = (x) => x.toLocaleString("en-US");
  $("row-count").textContent =
    matching.length < total ? `${n(matching.length)} of ${n(total)} match` : "";

  const empty = shown.length === 0;
  $("table-empty").hidden = !empty;
  if (!empty) return;
  $("table-empty-text").textContent = !app.dataFetched
    ? "No saved trades yet. Turn on your markets on the left and press Sync, or load a session file."
    : total === 0
      ? "No trades in this period. Pick a longer one at the top."
      : "No rows match the search and filters.";
}

// ---------------------------------------------------------------------------
// Rows on screen
// ---------------------------------------------------------------------------

function createRow() {
  const row = el("div", "row");
  row.setAttribute("role", "row");
  const cells = {};
  for (const c of COLUMNS) {
    cells[c.field] = el("div", c.number ? "cell number" : "cell");
    cells[c.field].dataset.col = c.field;
    cells[c.field].setAttribute("role", "cell");
    row.append(cells[c.field]);
  }

  const photo = el("img", "photo");
  photo.alt = "";
  photo.decoding = "async";
  photo.addEventListener("error", () => photo.removeAttribute("src"));
  const name = el("span", "item-name");
  const float = editButton("float", "float");
  const pattern = editButton("pattern", "chip");
  const phase = editButton("phase", "chip phase");
  const linked = el("span", "chip linked", "Linked");
  linked.title = "You matched this purchase by hand";
  const copy = actionButton("copy", "name-button", "Copy the item name", icon("copy"));
  const pen = actionButton("edit", "name-button", "Edit the item details", icon("pen"));
  const addDetails = actionButton("edit", "add", "Type the details this market doesn't report", icon("plus"), el("span"));
  cells.name.append(
    photo,
    el("div", "item-text", el("div", "item-title", name, copy, pen), el("div", "item-meta", float, pattern, phase, linked, addDetails)),
  );

  const trade = (cell, side) => {
    const logo = el("img", "market-icon");
    logo.alt = "";
    const market = editButton(`${side}-source`, "edit trade-market");
    const date = editButton(`${side}-date`, "edit trade-date");
    date.append(el("span"), el("span", "time")); // the time is hidden in narrow windows
    cell.classList.add("trade");
    cell.append(logo, market, date);
    return { logo, market, date };
  };
  const buy = trade(cells.buyDate, "buy");
  const sell = trade(cells.sellDate, "sell");
  // Every row has one of the two link buttons: a purchase without a saved sale
  // can get one, and a sale can get a purchase, or another one.
  const linkBuy = actionButton("link", "link-side", "Match a purchase to this sale", icon("link"));
  const linkSell = actionButton("link", "link-side", "Match a sale to this purchase", icon("link"));
  // In place of an empty side.
  const addBuy = actionButton("edit", "add", "No purchase found. Match a saved one or type it.", icon("plus"), "Add purchase");
  const addSell = actionButton("edit", "add", "Not sold yet. Match a saved sale or type one.", icon("plus"), "Add sale");
  addBuy.dataset.field = "buy-source";
  addSell.dataset.field = "sell-source";
  cells.buyDate.append(addBuy, linkBuy);
  cells.sellDate.append(addSell, linkSell);

  const buyPrice = editButton("buy-price", "edit price");
  const sellPrice = editButton("sell-price", "edit price");
  cells.buyPrice.append(buyPrice);
  cells.sellPrice.append(sellPrice);

  row.parts = {
    cells, photo, name, phase, float, pattern, linked, addDetails, buy, sell, linkBuy, linkSell, addBuy, addSell, buyPrice, sellPrice,
  };
  return row;
}

function actionButton(action, className, title, ...content) {
  const button = el("button", className, ...content);
  button.type = "button";
  button.dataset.action = action;
  button.title = title;
  button.setAttribute("aria-label", button.textContent || title);
  return button;
}

// A value that opens the item details at its field.
function editButton(field, className) {
  const button = el("button", className);
  button.type = "button";
  button.dataset.action = "edit";
  button.dataset.field = field;
  button.title = "Click to edit";
  return button;
}

// Text of an optional chip; an empty one takes no space (see :empty in the CSS).
const setText = (node, text) => {
  if (node.textContent !== text) node.textContent = text;
};

function fillTrade(part, source, date, emptyText) {
  const market = marketOf(source);
  part.logo.hidden = !market;
  if (market && part.logo.getAttribute("src") !== market.icon) part.logo.src = market.icon;
  setText(part.market, source ? marketLabel(source) : emptyText);
  part.market.classList.toggle("muted", !source || source === "Unsold");
  const [dayText, timeText = ""] = date ? dayAndTime(date).split(" ") : [];
  setText(part.date.firstChild, dayText || (source && source !== "Unsold" ? "No date" : ""));
  setText(part.date.lastChild, timeText && ` ${timeText}`);
  part.date.hidden = part.date.textContent === "";
}

// `original` is what was really paid or received, for the hint of a converted price.
function fillPrice(button, price, rateMissing, original) {
  setText(button, rateMissing ? "No rate" : price > 0 ? money(price) : DASH);
  const hints = [];
  const shownAsIs = original.currency === settings.currency && Math.abs(original.price - price) < 0.005;
  if (original.price > 0 && !shownAsIs) {
    hints.push(`${original.label} ${twoDecimals(original.price)} ${original.currency}`);
  }
  hints.push(rateMissing ? "No exchange rate for this price" : "Click to edit");
  button.title = hints.join("\n");
}

const twoDecimals = (n) =>
  n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });

function fillRow(row, r) {
  const p = row.parts;
  row.data = r;

  const src = settings.photos ? getItemImageUrl(r.name, r.phase) : null;
  if (!src) p.photo.removeAttribute("src");
  else if (p.photo.getAttribute("src") !== src) p.photo.src = src;

  setText(p.name, r.name);
  p.name.title = r.name;
  setText(p.phase, r.phase);
  p.phase.dataset.phase = r.phase;
  setText(p.float, r.float ? r.float.toFixed(8) : "");
  setText(p.pattern, r.pattern !== null ? `#${r.pattern}` : "");
  p.linked.hidden = !r.linked;
  const missing = missingDetails(r);
  p.addDetails.hidden = !missing;
  setText(p.addDetails.lastChild, `Add ${missing}`);
  p.addDetails.setAttribute("aria-label", p.addDetails.lastChild.textContent);
  p.linked.parentNode.hidden = !r.phase && !r.float && r.pattern === null && !r.linked && !missing;

  fillTrade(p.buy, r.buySource, r.buyDate, "No market");
  fillTrade(p.sell, r.sellSource, r.sellDate, "No market");
  const noBuy = !r.buySource && !r.buyDate && !(r.buyPrice > 0);
  p.addBuy.hidden = !noBuy;
  p.buy.market.hidden = noBuy;
  p.addSell.hidden = !r.unsold;
  p.sell.market.hidden = r.unsold;
  if (r.unsold) p.sell.date.hidden = true;
  p.linkBuy.hidden = needsSale(r);
  p.linkSell.hidden = !needsSale(r);
  row.classList.toggle("unsold", r.unsold);
  fillPrice(p.buyPrice, r.buyPrice, r.buyRateMissing,
    { label: "Paid", price: r.raw.buy_price, currency: r.raw.buy_currency || "USD" });
  fillPrice(p.sellPrice, r.sellPrice, r.sellRateMissing,
    { label: "Received", price: r.raw.sell_price, currency: r.raw.sell_currency || "USD" });

  const tone = toneOf(r.profit);
  const number = (field, text, toned) => {
    setText(p.cells[field], text);
    p.cells[field].className = `cell number ${toned ? tone : ""}`;
  };
  number("profit", r.paired ? money(r.profit, { signed: true }) : DASH, true);
  number("profitPct", r.paired ? percent(r.profitPct, { signed: true }) : DASH, true);
  number("heldDays", r.heldDays !== null ? duration(r.heldDays) : DASH, false);
  number("pctPerDay", r.pctPerDay !== null ? percent(r.pctPerDay, { signed: true }) : DASH, true);
}

function recycle(index) {
  const row = live.get(index);
  live.delete(index);
  row.remove();
  spare.push(row);
}

// Draw the rows in view: recycle those scrolled away, fill in the new ones.
function drawVisible() {
  const height = rowHeight();
  const { scrollTop, clientHeight } = scroller();
  const first = Math.max(0, Math.floor(scrollTop / height) - OVERSCAN);
  const last = Math.min(shown.length, Math.ceil((scrollTop + clientHeight) / height) + OVERSCAN);

  for (const index of [...live.keys()]) {
    if (index < first || index >= last) recycle(index);
  }
  const added = document.createDocumentFragment();
  for (let index = first; index < last; index++) {
    if (live.has(index)) continue;
    const row = spare.pop() || createRow();
    fillRow(row, shown[index]);
    row.style.transform = `translateY(${index * height}px)`;
    row.classList.toggle("odd", index % 2 === 1);
    row.setAttribute("aria-rowindex", index + 2); // the header is row 1
    live.set(index, row);
    added.append(row);
  }
  $("table-rows").append(added);
}

// Everything on screen changed (new rows, order, columns or row height).
function redraw() {
  for (const index of [...live.keys()]) recycle(index);
  $("table-rows").style.height = `${shown.length * rowHeight()}px`;
  $("ledger-table").setAttribute("aria-rowcount", shown.length + 1);
  drawVisible();
}

// ---------------------------------------------------------------------------
// Header: sorting and columns
// ---------------------------------------------------------------------------

function renderHeader() {
  $("table-head").replaceChildren(...COLUMNS.map((c) => {
    const button = el("button", c.number ? "cell number" : "cell", el("span", "", c.label));
    button.type = "button";
    button.dataset.col = c.field;
    button.setAttribute("role", "columnheader");
    if (c.hint) button.title = c.hint;
    if (settings.sortField === c.field) {
      button.classList.add("sorted");
      button.setAttribute("aria-sort", settings.sortAscending ? "ascending" : "descending");
      const arrow = icon(settings.sortAscending ? "up" : "down");
      if (c.number) button.prepend(arrow);
      else button.append(arrow);
    }
    button.addEventListener("click", () => {
      const same = settings.sortField === c.field;
      saveSettings({
        sortField: c.field,
        // Names start A to Z; dates and numbers start with the largest.
        sortAscending: same ? !settings.sortAscending : c.field === "name",
      });
      renderHeader();
      applyFilters();
    });
    return button;
  }));
}

// Hidden columns, compact rows and photos are CSS on the table, not row markup.
function applyLayout() {
  const table = $("ledger-table");
  const visible = COLUMNS.filter((c) => !settings.hiddenColumns.includes(c.field));
  table.style.setProperty("--columns", visible.map((c) => c.width).join(" "));
  table.style.setProperty("--row-height", `${rowHeight()}px`);
  for (const c of COLUMNS) table.classList.toggle(`hide-${c.field}`, !visible.includes(c));
  table.classList.toggle("compact", settings.compact);
  table.classList.toggle("no-photos", !settings.photos);
}

function initViewMenu() {
  const option = (label, checked, onChange) => {
    const input = el("input");
    input.type = "checkbox";
    input.checked = checked;
    input.addEventListener("change", () => {
      onChange(input.checked);
      applyLayout();
      redraw();
    });
    return el("label", "check", input, label);
  };
  $("view-menu").append(
    option("Item photos", settings.photos, (on) => saveSettings({ photos: on })),
    option("Compact rows", settings.compact, (on) => saveSettings({ compact: on })),
    el("h4", "", "Columns"),
    ...COLUMNS.filter((c) => !c.fixed).map((c) =>
      option(c.label, !settings.hiddenColumns.includes(c.field), (on) =>
        saveSettings({
          hiddenColumns: on
            ? settings.hiddenColumns.filter((f) => f !== c.field)
            : [...settings.hiddenColumns, c.field],
        }),
      ),
    ),
  );
}

// ---------------------------------------------------------------------------

export function initTable(state) {
  app = state;
  applyLayout();
  renderHeader();
  initViewMenu();
  onFiltersChange(() => applyFilters());

  const names = el("datalist");
  names.id = "market-names";
  for (const m of MARKETS) names.append(new Option(m.label));
  document.body.append(names);

  scroller().addEventListener("scroll", drawVisible, { passive: true });
  new ResizeObserver(drawVisible).observe(scroller());

  $("table-rows").addEventListener("click", (e) => {
    const button = e.target.closest("button");
    if (!button) return;
    const r = button.closest(".row").data;
    const onChange = () => reloadTable({ keepScroll: true });
    if (button.dataset.action === "link") {
      openMatchDialog(state, r, onChange);
    } else if (button.dataset.action === "edit") {
      const { typedPrice } = ledger;
      openDetails(state, r, { typedPrice, onChange, focus: button.dataset.field });
    } else {
      navigator.clipboard.writeText(r.name).then(
        () => toast("Item name copied"),
        () => toast("The browser did not allow copying."),
      );
    }
  });

  // Photo addresses come from a local file; rows drawn before it is read are
  // filled in again.
  loadItemImages()
    .then(redraw)
    .catch((e) => console.warn("[Photos] Not available:", e));
}
