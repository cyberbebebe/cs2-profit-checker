import { matchInventory } from "../processor.js";
import { formatDate } from "../utils.js";
import { getBulkRatesMap, getRateFromMap } from "../currency.js";

// Builds the two Excel reports. Nothing here touches the page: ui_reports.js
// reads the form, calls these functions and saves the workbook they return.
//
// A sheet is written from plain row objects { "Column title": value }. Where a
// cell needs a formula or a number format, its value is a SheetJS cell instead:
// { t: "n", v: value, f: formula, z: format }.

const DAY_MS = 86400000;

// --- SheetJS helpers ---------------------------------------------------------

let xlsxPromise = null;

// The library is large, so it is loaded on the first export, not at startup.
export function loadXlsx() {
  if (window.XLSX?.utils) return Promise.resolve();
  xlsxPromise ||= new Promise((resolve, reject) => {
    const script = document.createElement("script");
    script.src = new URL("../../lib/xlsx.mini.min.js", import.meta.url).href;
    script.onload = resolve;
    script.onerror = () => {
      xlsxPromise = null;
      reject(new Error("Could not load the XLSX library"));
    };
    document.head.appendChild(script);
  });
  return xlsxPromise;
}

export function saveWorkbook(wb, filename) {
  XLSX.writeFile(wb, filename, { compression: true });
}

// "dense" keeps cells in arrays instead of one big { A1: ..., A2: ... } object.
function sheetFromRows(rows, autofilter) {
  const ws = XLSX.utils.json_to_sheet(rows, { dense: true });
  ws["!autofilter"] = { ref: autofilter };
  ws["!cols"] = columnWidths(rows);
  return ws;
}

// Puts values (or cells) under each other, starting at `origin` ("P1").
function putColumn(ws, origin, values) {
  XLSX.utils.sheet_add_aoa(ws, values.map((v) => [v]), { origin });
}

// Widths that fit the titles and the first 500 rows.
function columnWidths(rows) {
  const sample = rows.slice(0, 500);
  return Object.keys(rows[0]).map((title) => {
    let width = title.length + 1;
    for (const row of sample) {
      const length = textLength(row[title]?.v ?? row[title]);
      if (length > width) width = length + 1;
    }
    return { wch: Math.min(width, 50) };
  });
}

function textLength(value) {
  if (typeof value === "number") return String(value).length;
  if (typeof value !== "string") return 0;
  if (value.includes("-") && value.includes(":")) return 16; // a date
  return Math.min(value.length, 40);
}

// --- Shared values -----------------------------------------------------------

const round2 = (n) => parseFloat(n.toFixed(2));
const isoDay = (ms) => new Date(ms).toISOString().slice(0, 10);
const sumOf = (rows, title) => rows.reduce((sum, row) => sum + (row[title]?.v ?? row[title]), 0);

// Saved sessions can hold an empty pattern, which loads as NaN and would show
// as #NUM! in Excel.
const hasPattern = (p) => p !== -1 && p !== null && !Number.isNaN(p);

// --- Profit report -----------------------------------------------------------

export async function buildProfitWorkbook(trades, endDate) {
  const toUsd = await usdConverter(trades, endDate);
  const rows = trades.map((trade, i) => profitRow(trade, toUsd, i + 2)); // row 1 = titles

  const ws = sheetFromRows(rows, "A1:N1");
  putColumn(ws, "P1", [
    "TOTAL PROFIT",
    undefined,
    { t: "n", v: sumOf(rows, "Profit ($)"), f: `SUM(K2:K${rows.length + 1})` },
  ]);

  const cols = ws["!cols"];
  const narrow = (col, min, divisor) => {
    cols[col].wch = Math.max(min, cols[col].wch / divisor);
  };
  narrow(5, 5, 2); // F: Buy Price
  narrow(8, 5, 2); // I: Sell Income
  narrow(10, 4, 2); // K: Profit $
  narrow(11, 4, 3); // L: Profit %
  cols[15] = { wch: 15 }; // P: total

  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, "Profit Report");
  return wb;
}

async function usdConverter(trades, endDate) {
  let oldest = Infinity;
  for (const trade of trades) {
    for (const date of [trade.buy_created_at, trade.sell_created_at]) {
      const ms = date instanceof Date ? date.getTime() : NaN;
      if (ms > 0 && ms < oldest) oldest = ms;
    }
  }
  const start = Number.isFinite(oldest) ? isoDay(oldest - 8 * DAY_MS) : "2014-01-01";
  const rates = await getBulkRatesMap(["CNY", "EUR"], "USD", start, isoDay(endDate));

  return (price, currency, date) => {
    if (!currency || currency === "USD") return price;
    return price * getRateFromMap(date || new Date(), rates[currency]);
  };
}

function profitRow(trade, toUsd, rowNumber) {
  const bought = trade.buy_created_at;
  const sold = trade.sell_created_at;
  const buyPrice = toUsd(trade.buy_price, trade.buy_currency, bought);
  const sellPrice = toUsd(trade.sell_price, trade.sell_currency, sold);

  const hasBoth = buyPrice > 0 && sellPrice > 0;
  const profit = hasBoth ? sellPrice - buyPrice : 0;
  const profitRatio = hasBoth ? profit / buyPrice : 0;

  const held = bought && sold ? (new Date(sold) - new Date(bought)) / DAY_MS : NaN;
  const R = rowNumber;

  return {
    Item: trade.item_name,
    Float: trade.float_val ? trade.float_val.toFixed(8) : "-",
    Pattern: Number.isNaN(trade.pattern) ? -1 : trade.pattern,
    Phase: trade.phase,
    "Buy Source": trade.buy_source,
    "Buy Price ($)": round2(buyPrice),
    "Buy Date": formatDate(bought),

    "Sell Source": trade.sell_source,
    "Sell Income ($)": round2(sellPrice),
    "Sell Date": formatDate(sold),
    "Profit ($)": { t: "n", v: round2(profit), f: `IF(OR(F${R}=0, I${R}=0), 0, I${R}-F${R})` },
    "Profit %": { t: "n", v: profitRatio, f: `IFERROR(K${R}/F${R}, 0)`, z: "0.00%" },
    "Days Held": held >= 0 ? { t: "n", v: round2(held), z: "0.00" } : "",
    "Profit/Day": held >= 0 && hasBoth ? { t: "n", v: profitRatio / Math.max(1, held), z: "0.00%" } : "",
  };
}

// --- Accounting report -------------------------------------------------------

// `stock` is { items, note }: what is held now, and a note when a part of it
// could not be loaded.
export async function buildAccountingWorkbook({ buys, sales, stock, currency, startDate, endDate }) {
  const convert = await targetConverter(buys, sales, currency, startDate);
  const inPeriod = (tx) => tx.created_at >= startDate && tx.created_at <= endDate;

  const wb = XLSX.utils.book_new();
  const addSheet = (ws, name) => XLSX.utils.book_append_sheet(wb, ws, name);
  addSheet(transactionsSheet(buys.filter(inPeriod), "Buy", "Price", "SPENT", currency, convert), "Buys");
  addSheet(transactionsSheet(sales.filter(inPeriod), "Sell", "Income", "INCOME", currency, convert), "Sales");
  addSheet(stockSheet(stock, buys, currency, convert), "Stocktaking");
  return wb;
}

// Returns convert(price, currency, date) -> { original, rate, value }, the three
// money cells of a row in the report currency.
async function targetConverter(buys, sales, target, startDate) {
  let oldest = startDate.getTime();
  const used = new Set();
  for (const tx of [...buys, ...sales]) used.add(tx.currency || "USD");
  for (const buy of buys) if (buy.created_at < oldest) oldest = buy.created_at.getTime();
  const rates = await getBulkRatesMap([...used], target, isoDay(oldest - 8 * DAY_MS), isoDay(Date.now()));

  return (price, currency = "USD", date = null) => {
    const original = `${price} ${currency}`;
    if (currency === target) return { original, rate: "-", value: round2(price) };

    // A copy: the date belongs to the saved transaction.
    const rateDate = date ? new Date(date) : new Date();
    // Polish tax rules use the rate of the day before.
    if (target === "PLN") rateDate.setDate(rateDate.getDate() - 1);

    const rate = getRateFromMap(rateDate, rates[currency]);
    if (!(rate > 0)) return { original, rate: "-", value: round2(price) };
    return { original, rate: rate.toFixed(4), value: round2(price * rate) };
  };
}

// The Buys and Sales sheets differ only in their titles.
function transactionsSheet(transactions, side, money, totalLabel, currency, convert) {
  const valueTitle = `${money} (${currency})`;
  const rows = transactions.map((tx) => {
    const { original, rate, value } = convert(tx.price, tx.currency || "USD", tx.created_at);
    return {
      "Item Name": tx.item_name,
      Float: tx.float_val ? tx.float_val.toFixed(8) : "-",
      Pattern: hasPattern(tx.pattern) ? tx.pattern : "-",
      Phase: tx.phase || "",
      [`${side} Date`]: formatDate(tx.created_at),
      [`${side} Source`]: tx.source,
      "Tx ID": tx.tx_id,
      [`${money} (Orig)`]: original,
      "Exch. Rate": rate,
      [valueTitle]: value,
    };
  });
  const total = round2(sumOf(rows, valueTitle));
  rows.push({}, { "Item Name": `TOTAL ${totalLabel}:`, [valueTitle]: total });
  return sheetFromRows(rows, "A1:J1");
}

function stockSheet({ items, note }, buys, currency, convert) {
  if (items.length === 0) {
    const lines = ["Stocktaking", "No inventory data found."];
    if (note) lines.push(note);
    return XLSX.utils.aoa_to_sheet(lines.map((line) => [line]));
  }

  const valueTitle = `Valuation (${currency})`;
  // matchInventory keeps the order, so `items[i]` is the same item.
  const rows = matchInventory(items, buys).map((item, i) => {
    const cost = convert(item.buy_price || 0, item.buy_currency || "USD", item.buy_date);
    const listed = items[i].list_price;
    return {
      "Item Name": item.item_name,
      Float: item.float_val ? parseFloat(item.float_val).toFixed(9) : "-",
      Pattern: hasPattern(item.pattern) ? item.pattern : "-",
      "Current Location": item.source,

      "Buy Source": item.buy_source,
      "Buy Date": formatDate(item.buy_date),

      "Cost Basis (Orig)": cost.original,
      "Exch. Rate": cost.rate,
      [valueTitle]: cost.value,
      "Listed Price (USD)": typeof listed === "number" ? listed : "-",
    };
  });

  const ws = sheetFromRows(rows, "A1:J1");
  const lastRow = rows.length + 1;
  putColumn(ws, "K1", [
    "TOTAL INVENTORY VALUE",
    { t: "n", v: sumOf(rows, valueTitle), f: `SUM(I2:I${lastRow})` },
  ]);
  ws["!cols"][10] = { wch: 25 };
  if (note) putColumn(ws, `A${lastRow + 2}`, [note]);
  return ws;
}
