// The ledger: saved sales and purchases -> matched rows -> rows with prices in
// the display currency. No table code here. The steps are separate so that each
// change redoes only what it has to:
//   matching          when the data or a manual link changes (cached)
//   period + edits    getFilteredTransactions()
//   prices            loadLedger()
//   filter, sort      filterRows(), sortRows() on the priced rows
import { matchLedger } from "../processor.js";
import { getBulkRatesMap, getLatestRate, getRateFromMap } from "../currency.js";
import { marketLabel } from "../markets.js";
import { applyPriceRules, editOf } from "../price_rules.js";

const DAY_MS = 86400000;
const overrides = () => (window.txOverrides ||= { buy: {}, sell: {}, match: {} });

// ---------------------------------------------------------------------------
// Matching
// ---------------------------------------------------------------------------

// Call after sales, purchases or manual links change.
export function invalidateLedger(state) {
  state.ledger = null;
}

// Tx ids shared by several items (a Skinport or C5Game order can hold more than
// one). Those items need the asset id in their key as well.
function repeatedIds(list) {
  const seen = new Set();
  const repeated = new Set();
  for (const t of list) {
    const id = String(t.tx_id);
    if (seen.has(id)) repeated.add(id);
    seen.add(id);
  }
  return repeated;
}

const itemKey = (txId, assetId, repeated) =>
  assetId && repeated.has(String(txId)) ? `${txId}~${assetId}` : txId;

// A trade with the float, pattern and phase the user typed for it. They count for
// the matching as well. The saved trade itself stays as the market reported it.
function withDetails(t) {
  const edit = editOf(t);
  if (edit?.float === undefined && edit?.pattern === undefined && edit?.phase === undefined) return t;
  return {
    ...t,
    float_val: edit.float ?? t.float_val,
    pattern: edit.pattern ?? t.pattern,
    phase: edit.phase ?? t.phase,
  };
}

function getLedger(state) {
  if (state.ledger) return state.ledger;

  const repeatedSales = repeatedIds(state.allSales);
  const repeatedBuys = repeatedIds(state.allBuys);
  const links = overrides().match || {};
  const linkFor = (sale) =>
    links[itemKey(sale.tx_id, sale.asset_id, repeatedSales)] || links[sale.tx_id] || null;

  const sales = state.allSales.map(withDetails);
  const buys = state.allBuys.map(withDetails);
  const { matches, usedBuys } = matchLedger(sales, buys, linkFor);
  const unsold = buys.filter((b) => !usedBuys.has(b));
  const saleKey = (sale) => String(itemKey(sale.tx_id, sale.asset_id, repeatedSales));
  const matchedSales = new Set();
  for (const m of matches) {
    const sale = { tx_id: m.sell_tx_id, asset_id: m.sell_asset_id };
    if (m.buy_tx_id || linkFor(sale)) matchedSales.add(saleKey(sale));
  }
  state.ledger = {
    sales, buys, matches, usedBuys, unsold, repeatedSales, repeatedBuys, linkFor, saleKey, matchedSales,
  };
  return state.ledger;
}

// All sales and purchases, with the details the user typed.
export const detailedSales = (state) => getLedger(state).sales;
export const detailedBuys = (state) => getLedger(state).buys;

// Whether a purchase from detailedBuys() already belongs to a sale, or a sale
// has its purchase, also one typed by hand (shown in the manual match list).
export const isBuyUsed = (state, buy) => getLedger(state).usedBuys.has(buy);
export function isSaleMatched(state, sale) {
  const { matchedSales, saleKey } = getLedger(state);
  const key = saleKey(sale);
  return matchedSales.has(key) || overrides().buy?.[`b-for-${key}`]?.price !== undefined;
}

// ---------------------------------------------------------------------------
// Period and user edits
// ---------------------------------------------------------------------------

export function readPeriod() {
  const startVal = document.getElementById("report-start-month")?.value;
  const endVal = document.getElementById("report-end-month")?.value;
  if (!startVal || !endVal) return null;
  const [sy, sm] = startVal.split("-").map(Number);
  const [ey, em] = endVal.split("-").map(Number);
  const startDate = new Date(sy, sm - 1, 1);
  const endDate = new Date(ey, em, 0, 23, 59, 59);
  return startDate > endDate ? null : { startVal, endVal, startDate, endDate };
}

// Keys under which this row's edits are saved. `legacy*` are the keys older
// versions used: they are still read, so edits in old session files apply.
// (Rows without a tx id used to be keyed by their position in the table, which
// changed with the period.)
function assignKeys(m, idx, ledger) {
  const name = encodeURIComponent(m.item_name);
  m.legacyBuyKey = m.buy_tx_id || `b-${name}-${idx}`;
  m.legacySellKey = m.sell_tx_id || `s-${name}-${idx}`;
  const buyKey = m.buy_tx_id && itemKey(m.buy_tx_id, m.buy_asset_id, ledger.repeatedBuys);
  const sellKey = m.sell_tx_id && itemKey(m.sell_tx_id, m.sell_asset_id, ledger.repeatedSales);
  m.buyKey = String(buyKey || `b-for-${sellKey}`);
  m.sellKey = String(sellKey || `s-for-${buyKey}`);
}

function applyEdits(m) {
  const saved = overrides();
  const buy = saved.buy?.[m.buyKey] || saved.buy?.[m.legacyBuyKey];
  if (buy) {
    if (buy.price !== undefined) {
      m.buy_price = buy.original?.price ?? buy.price;
      m.buy_currency = buy.original?.currency || "USD";
    }
    if (buy.date) m.buy_created_at = new Date(buy.date);
    if (buy.source) m.buy_source = buy.source;
  }
  const sell = saved.sell?.[m.sellKey] || saved.sell?.[m.legacySellKey];
  if (sell) {
    if (sell.price !== undefined) {
      m.sell_price = sell.original?.price ?? sell.price;
      m.sell_currency = sell.original?.currency || "USD";
    }
    if (sell.date) m.sell_created_at = new Date(sell.date);
    if (sell.source) m.sell_source = sell.source;
  }
}

// The purchase itself is used when it is in the data, so its price follows the
// fees and bonuses. The copy saved with the link is for when it isn't.
function applyLink(m, link) {
  m.linked = true;
  if (m.buy_tx_id) return;
  m.buy_tx_id = link.buy_tx_id || "";
  m.buy_asset_id = link.buy_asset_id || m.buy_asset_id;
  m.buy_source = link.buy_source;
  m.buy_price = link.buy_price;
  m.buy_currency = link.buy_currency || "USD";
  m.buy_created_at = link.buy_created_at ? new Date(link.buy_created_at) : null;
  if (!(m.float_val > 0) && link.float_val) m.float_val = link.float_val;
  if ((m.pattern === -1 || m.pattern === undefined) && link.pattern !== undefined) {
    m.pattern = link.pattern;
  }
}

// Sales of the selected period with their purchases and the user's edits, plus
// the period's unsold purchases on request. Used by the table and the reports.
export function getFilteredTransactions(state, { includeUnsold } = {}) {
  const period = readPeriod();
  if (!state.dataFetched || !period) return null;
  const { startDate, endDate } = period;
  const withUnsold =
    includeUnsold ?? document.getElementById("include-buys-checkbox")?.checked === true;

  const ledger = getLedger(state);
  const inPeriod = (d) => d && d >= startDate && d <= endDate;

  const filtered = ledger.matches
    .filter((m) => inPeriod(m.sell_created_at))
    .map((m) => ({ ...m }));

  if (withUnsold) {
    for (const b of ledger.unsold) {
      if (!inPeriod(b.created_at)) continue;
      filtered.push({
        item_name: b.item_name,
        float_val: b.float_val,
        pattern: b.pattern,
        phase: b.phase,
        buy_source: b.source,
        buy_price: b.price,
        buy_created_at: b.created_at,
        buy_currency: b.currency,
        buy_tx_id: b.tx_id,
        buy_asset_id: b.asset_id,

        sell_source: "Unsold",
        sell_price: 0,
        sell_created_at: null,
        sell_currency: "USD",
        profit: 0,
      });
    }
  }

  filtered.forEach((m, idx) => {
    if (m.sell_tx_id) {
      const link = ledger.linkFor({ tx_id: m.sell_tx_id, asset_id: m.sell_asset_id });
      if (link) applyLink(m, link);
    }
    assignKeys(m, idx, ledger);
    applyEdits(m);
  });

  return { filtered, ...period };
}

function saveOverrides() {
  try {
    chrome.storage.local.set({ txOverrides: overrides() });
  } catch (e) {
    console.warn("[Ledger] Could not save the edit:", e);
  }
}

// Whether both sides of a row are saved trades.
export function isMatched(state, row) {
  const side = row.raw.sell_tx_id ? "sell" : "buy";
  const [txId, assetId] = [row.raw[`${side}_tx_id`], row.raw[`${side}_asset_id`]];
  return getLedger(state).matches.some((m) =>
    m[`${side}_tx_id`] === txId && m[`${side}_asset_id`] === assetId &&
    !!m.buy_tx_id && !!m.sell_tx_id);
}

// The saved sale or purchase behind a row, or undefined for a side typed by hand.
export function tradeOf(state, row, side) {
  const list = side === "buy" ? state.allBuys : state.allSales;
  const txId = row.raw[`${side}_tx_id`];
  const assetId = row.raw[`${side}_asset_id`];
  if (!txId) return undefined;
  return list.find((t) => t.tx_id === txId && (!assetId || t.asset_id === assetId));
}

// Save one edited field of a row. `side` is "buy" or "sell", `field` is price
// (in USD), factor (multiplies the market's price, see price_rules.js), date
// (ISO string) or source. A price and a factor replace each other. A price typed
// in the deal's own currency also has `original` { price, currency }, which is
// used instead of the USD one.
export function saveEdit(row, side, field, value, original) {
  const bucket = (overrides()[side] ||= {});
  const [key, legacyKey] = editKeys(row, side);
  bucket[key] = { ...(bucket[key] || bucket[legacyKey]), [field]: value };
  if (field === "price") {
    bucket[key].original = original;
    delete bucket[key].factor;
  } else if (field === "factor") {
    delete bucket[key].price;
    delete bucket[key].original;
  }
  saveOverrides();
  applyEdits(row.raw);
}

// Saves the float, pattern or phase of an item; undefined goes back to what the
// market reported. Both sides get it, so that they still match each other.
export function saveDetails(row, details) {
  for (const side of ["buy", "sell"]) {
    if (!row.raw[`${side}_tx_id`]) continue;
    const bucket = (overrides()[side] ||= {});
    const [key, legacyKey] = editKeys(row, side);
    bucket[key] = { ...(bucket[key] || bucket[legacyKey]), ...details };
  }
  saveOverrides();
}

const editKeys = (row, side) => (side === "buy"
  ? [row.raw.buyKey, row.raw.legacyBuyKey]
  : [row.raw.sellKey, row.raw.legacySellKey]);

const editsOf = (row) => ["buy", "sell"].flatMap((side) =>
  editKeys(row, side).map((key) => ({ bucket: overrides()[side] || {}, key })));

export const hasEdits = (row) => editsOf(row).some(({ bucket, key }) =>
  Object.values(bucket[key] || {}).some((v) => v !== undefined));

// Removes everything typed for a row. A link to another trade stays.
export function clearEdits(state, row) {
  for (const { bucket, key } of editsOf(row)) delete bucket[key];
  saveOverrides();
  applyPriceRules(state); // a multiplier may have been among it
  invalidateLedger(state);
}

// Links a purchase to a sale by hand. The copy of the purchase is for when a
// session file or a sync no longer has it.
export function saveLink(state, sale, buy) {
  (overrides().match ||= {})[getLedger(state).saleKey(sale)] = {
    buy_tx_id: buy.tx_id || "",
    buy_asset_id: buy.asset_id || "",
    buy_source: buy.source || "N/A",
    buy_price: buy.price || 0,
    buy_currency: buy.currency || "USD",
    buy_created_at: buy.created_at ? buy.created_at.toISOString() : null,
    float_val: buy.float_val || 0,
    pattern: buy.pattern ?? -1,
  };
  saveOverrides();
  invalidateLedger(state);
}

export function removeLink(state, row) {
  const links = overrides().match || {};
  delete links[row.raw.sellKey];
  delete links[row.raw.legacySellKey];
  saveOverrides();
  invalidateLedger(state);
}

// ---------------------------------------------------------------------------
// Prices
// ---------------------------------------------------------------------------

const time = (d) => (d instanceof Date && !isNaN(d) ? d.getTime() : 0);

// Matched and priced rows for the table. Resolves to null when there is no data
// for the period, else to { rows, period, typedPrice }.
//
// Every deal is worked out in US dollars, each side at the rate of its own day.
// Another display currency shows that dollar result at the latest rate, so a
// gain stays a gain and the percentages don't change. Only a deal made entirely
// in the display currency skips the dollars and shows its real amounts.
export async function loadLedger(state, currency) {
  const data = getFilteredTransactions(state, { includeUnsold: true });
  if (!data || data.filtered.length === 0) return null;
  const { filtered, ...period } = data;

  // Rates from the oldest trade shown, minus a week: a weekend or holiday uses
  // the last rate before it.
  const used = new Set(["USD"]);
  let oldest = Infinity;
  let newest = period.endDate.getTime();
  for (const m of filtered) {
    used.add(m.buy_currency || "USD").add(m.sell_currency || "USD");
    for (const t of [time(m.buy_created_at), time(m.sell_created_at)]) {
      if (t > 0 && t < oldest) oldest = t;
      if (t > newest) newest = t;
    }
  }
  const isoDay = (ms) => new Date(ms).toISOString().slice(0, 10);
  const maps = await getBulkRatesMap(
    [...used],
    "USD",
    isoDay(Math.min(oldest, newest) - 8 * DAY_MS),
    isoDay(newest),
  );

  // Rates are 0 when there is none.
  const usdRateOn = (from, date) =>
    !from || from === "USD" ? 1 : getRateFromMap(date, maps[from]) || 0;
  const displayRate = await getLatestRate("USD", currency);

  const price = (m) => priceRow(m, currency, usdRateOn, displayRate);
  return {
    rows: filtered.map(price),
    period,
    // After an edit: refresh the same row object, so it keeps its place.
    // A price typed on screen -> { usd, original } for saveEdit().
    typedPrice: (row, side, value) => {
      if (currency === "USD") return { usd: value };
      if (!row.ownCurrency) return { usd: displayRate > 0 ? value / displayRate : 0 };
      const { buy_created_at: bought, sell_created_at: sold } = row.raw; // with a date just typed
      const date = side === "buy" ? bought || sold : sold || bought;
      return {
        usd: value * usdRateOn(currency, date || new Date()),
        original: { price: value, currency },
      };
    },
  };
}

function priceRow(m, currency, usdRateOn, displayRate) {
  const buyDate = m.buy_created_at || null;
  const sellDate = m.sell_created_at || null;
  const currencies = [];
  if (m.buy_price > 0) currencies.push(m.buy_currency || "USD");
  if (m.sell_price > 0) currencies.push(m.sell_currency || "USD");
  const ownCurrency = currencies.length > 0 && currencies.every((c) => c === currency);

  // A side without a date (typed in by hand) uses the other side's date.
  const rate = (from, date) => (ownCurrency ? 1 : usdRateOn(from, date || new Date()) * displayRate);
  const buyRate = m.buy_price > 0 ? rate(m.buy_currency, buyDate || sellDate) : 1;
  const sellRate = m.sell_price > 0 ? rate(m.sell_currency, sellDate || buyDate) : 1;
  const buyPrice = m.buy_price * buyRate || 0;
  const sellPrice = m.sell_price * sellRate || 0;

  // Profit needs both sides; without one of them it is unknown, not zero.
  const paired = buyPrice > 0 && sellPrice > 0;
  const profit = paired ? sellPrice - buyPrice : null;
  const profitPct = paired ? (profit / buyPrice) * 100 : null;

  let heldDays = null;
  if (buyDate && sellDate && sellDate >= buyDate) heldDays = (sellDate - buyDate) / DAY_MS;

  const name = m.item_name || "Unknown item";
  return {
    raw: m,
    name,
    phase: m.phase || "",
    float: m.float_val > 0 ? m.float_val : null,
    pattern: Number.isFinite(m.pattern) && m.pattern !== -1 ? m.pattern : null,
    linked: m.linked === true,
    unsold: m.sell_source === "Unsold" && !(sellPrice > 0),
    buySource: m.buy_source && m.buy_source !== "N/A" ? m.buy_source : "",
    sellSource: m.sell_source && m.sell_source !== "N/A" ? m.sell_source : "",
    buyDate,
    sellDate,
    buyPrice,
    sellPrice,
    buyRateMissing: buyRate === 0,
    sellRateMissing: sellRate === 0,
    ownCurrency,
    paired,
    profit,
    profitPct,
    heldDays,
    // Less than a day counts as one day, so it never exceeds the profit itself.
    pctPerDay: paired && heldDays !== null ? profitPct / Math.max(1, heldDays) : null,
    searchText: null, // built on the first search
  };
}

// ---------------------------------------------------------------------------
// Filter and sort
// ---------------------------------------------------------------------------

// ">5", "<=10", "=7", "5-20", "-20--5", or a bare number (a minimum).
// Returns a test, null for an empty input, or undefined when it can't be read.
export function parseNumberFilter(text) {
  const s = String(text || "").replace(/[\s,$%]/g, "");
  if (!s) return null;
  const range = s.match(/^(-?\d*\.?\d+)-(-?\d*\.?\d+)$/);
  if (range) {
    const [lo, hi] = [parseFloat(range[1]), parseFloat(range[2])].sort((a, b) => a - b);
    return (v) => v !== null && v >= lo && v <= hi;
  }
  const single = s.match(/^(>=|<=|>|<|=)?(-?\d*\.?\d+)$/);
  if (!single) return undefined;
  const n = parseFloat(single[2]);
  switch (single[1]) {
    case ">": return (v) => v !== null && v > n;
    case "<": return (v) => v !== null && v < n;
    case "<=": return (v) => v !== null && v <= n;
    // Values are shown with two decimals, so "=" compares them that way.
    case "=": return (v) => v !== null && Math.abs(v - n) < 0.005;
    default: return (v) => v !== null && v >= n;
  }
}

// "12.50" or "12,50" -> { price }, "x0.8" -> { factor }, anything else -> null.
export function parsePrice(text) {
  const plain = text.replace(/\s/g, "");
  const s = /^[^.,]*,\d{1,2}$/.test(plain) ? plain.replace(",", ".") : plain.replace(/,/g, "");
  const [, times, number] = s.match(/^([x×*])?(\d+\.?\d*|\.\d+)$/i) || [];
  if (number === undefined) return null;
  return times ? { factor: parseFloat(number) } : { price: parseFloat(number) };
}

const isGloves = (name) => name.startsWith("★") && /Gloves|Hand Wraps/.test(name);
const TYPE_TESTS = {
  stattrak: (name) => name.includes("StatTrak"),
  knives: (name) => name.startsWith("★") && !isGloves(name),
  gloves: isGloves,
};
export const VIEW_TESTS = {
  all: () => true,
  sold: (r) => !r.unsold,
  unsold: (r) => r.unsold,
  profit: (r) => r.profit > 0,
  loss: (r) => r.profit < 0,
};

function searchText(row) {
  row.searchText ??= [
    row.name,
    row.phase,
    row.float ? row.float.toFixed(8) : "",
    row.pattern !== null ? `#${row.pattern}` : "",
    marketLabel(row.buySource),
    marketLabel(row.sellSource),
  ].join(" ").toLowerCase();
  return row.searchText;
}

// The view (All, Sold, ...) is applied separately, so its tabs can show counts.
// filters: { search, buySource: Set, sellSource: Set, types: [..], numbers: { field: text } }
// An empty set of markets means any market.
export function filterRows(rows, filters) {
  const tests = [];
  for (const field of ["buySource", "sellSource"]) {
    if (filters[field].size > 0) tests.push((r) => filters[field].has(r[field]));
  }
  for (const [field, text] of Object.entries(filters.numbers)) {
    const test = parseNumberFilter(text);
    if (test) tests.push((r) => test(r[field]));
  }
  const types = filters.types.map((t) => TYPE_TESTS[t]);
  // Knives and gloves are alternatives; StatTrak narrows whatever is chosen.
  if (filters.types.includes("stattrak")) tests.push((r) => TYPE_TESTS.stattrak(r.name));
  const kinds = types.filter((t) => t !== TYPE_TESTS.stattrak);
  if (kinds.length > 0) tests.push((r) => kinds.some((t) => t(r.name)));
  // Every typed word has to appear: "karambit fade 0.01".
  const words = filters.search.toLowerCase().split(/\s+/).filter(Boolean);
  if (words.length > 0) {
    tests.push((r) => {
      const text = searchText(r);
      return words.every((w) => text.includes(w));
    });
  }
  return rows.filter((r) => tests.every((t) => t(r)));
}

// Rows with no value for the column go last in either direction.
export function sortRows(rows, field, ascending) {
  const dir = ascending ? 1 : -1;
  if (field === "name") {
    const collator = new Intl.Collator("en");
    return rows.sort((a, b) => dir * collator.compare(a.name, b.name));
  }
  const value = (r) => {
    const v = r[field];
    if (v instanceof Date) return v.getTime();
    if ((field === "buyPrice" || field === "sellPrice") && !(v > 0)) return null;
    return v;
  };
  return rows.sort((a, b) => {
    const x = value(a);
    const y = value(b);
    if (x === null || y === null) return (x === null) - (y === null);
    return dir * (x - y);
  });
}

// ---------------------------------------------------------------------------
// Totals
// ---------------------------------------------------------------------------

export function computeStats(rows, period) {
  const s = {
    rows: rows.length, sold: 0, pairs: 0, profit: 0, spent: 0,
    wins: 0, losses: 0, won: 0, lost: 0,
    spentWon: 0, spentLost: 0,
    best: null, worst: null, bestPct: null, worstPct: null,
    avgHeldDays: null, curve: [],
  };
  let heldSum = 0;
  let heldCount = 0;
  const paired = [];
  for (const r of rows) {
    if (!r.unsold) s.sold++;
    if (!r.paired) continue;
    paired.push(r);
    s.profit += r.profit;
    s.spent += r.buyPrice;
    if (r.profit > 0) { s.wins++; s.won += r.profit; s.spentWon += r.buyPrice; }
    if (r.profit < 0) { s.losses++; s.lost += r.profit; s.spentLost += r.buyPrice; }
    if (!s.best || r.profit > s.best.profit) s.best = r;
    if (!s.worst || r.profit < s.worst.profit) s.worst = r;
    if (!s.bestPct || r.profitPct > s.bestPct.profitPct) s.bestPct = r;
    if (!s.worstPct || r.profitPct < s.worstPct.profitPct) s.worstPct = r;
    if (r.heldDays !== null) { heldSum += r.heldDays; heldCount++; }
  }
  s.pairs = paired.length;
  if (s.pairs === 0) return s;

  s.avg = s.profit / s.pairs;
  s.avgPct = (s.profit / s.spent) * 100;
  s.avgWin = s.wins ? s.won / s.wins : 0;
  s.avgLoss = s.losses ? s.lost / s.losses : 0;
  s.avgWinPct = s.wins ? (s.won / s.spentWon) * 100 : 0;
  s.avgLossPct = s.losses ? (s.lost / s.spentLost) * 100 : 0;
  if (heldCount > 0) s.avgHeldDays = heldSum / heldCount;

  // Pace over the selected period, counted up to today.
  const end = Math.min(period.endDate.getTime(), Date.now());
  const days = Math.max(1, (end - period.startDate.getTime()) / DAY_MS);
  s.perDay = s.profit / days;
  s.perWeek = s.profit / Math.max(1, days / 7);
  s.perMonth = s.profit / Math.max(1, days / 30);

  // Running total by sale date, for the small chart.
  let total = 0;
  s.curve = paired
    .filter((r) => r.sellDate)
    .sort((a, b) => a.sellDate - b.sellDate)
    .map((r) => ({ date: r.sellDate, total: (total += r.profit) }));
  return s;
}
