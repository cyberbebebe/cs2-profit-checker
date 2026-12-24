// Sale fees and bonuses that a market doesn't report, set by the user for
// periods of time (the gear in the market list).
//
// A trade keeps two prices: `gross` is the market's own price and never changes,
// `price` is the real money. `price` is always worked out again from `gross`, so
// a fee or bonus can't be applied twice, whatever file the trade came from.
//
// What wins, first to last: a price typed in the table (see applyEdits in
// ledger.js), a multiplier typed for one deal ("x0.8"), a period, the usual
// value for all other days.

const KEY = "priceRules";

// Until April 22, 2024 cs.money's Trade prices included the top-up bonus: $10
// paid gave up to $13.50 of trade balance at a 35% bonus. That day the bonus was
// removed and prices and balances were lowered. Prices were raised by the highest
// bonus on offer, so these are the top rates (first top-up, Prime or card
// discount) from cs.money's own posts and user reports. The standard rate was
// usually 5 points lower. "Estimate" marks what has no exact source. The promos
// lie inside the longer periods and win there, see periodAt.
const CSMONEY_PERIODS = [
  { from: "2017-09-23", to: "2018-02-28", value: 20 }, // estimate
  { from: "2017-10-28", to: "2017-10-28", value: 35 }, // promo
  { from: "2018-03-01", to: "2018-09-30", value: 35 },
  { from: "2018-10-01", to: "2021-12-31", value: 30 }, // end: estimate
  { from: "2019-10-21", to: "2019-10-27", value: 35 }, // promo
  { from: "2019-11-29", to: "2019-11-29", value: 40 }, // promo
  { from: "2019-12-30", to: "2020-01-10", value: 35 }, // promo
  { from: "2020-03-24", to: "2020-03-27", value: 40 }, // promo
  { from: "2020-04-12", to: "2020-04-12", value: 35 }, // promo
  { from: "2020-11-27", to: "2020-11-29", value: 40 }, // promo
  { from: "2021-06-15", to: "2021-06-22", value: 40 }, // promo
  { from: "2021-09-23", to: "2021-10-21", value: 45 }, // promo
  { from: "2021-11-26", to: "2021-11-28", value: 50 }, // promo
  { from: "2022-01-01", to: "2024-04-21", value: 35 }, // start: estimate
];

// `about` is one paragraph per entry.
// `value` is always a percentage typed by the user; `multiplier` turns it into
// what the market's price is multiplied by.
// `savedGross` finds the market's price of a trade saved before `gross` existed;
// undefined means it can't be known and has to be downloaded again.
const MARKET_RULES = {
  Youpin: {
    title: "Youpin sale fee",
    label: "Sale fee",
    about: [
      "Youpin doesn't show the fee in its sale history.",
      "1% is the normal fee; a paid plan lowers it to 0.5% or 0%.",
    ],
    sides: ["SELL"],
    max: 50,
    multiplier: (percent) => 1 - percent / 100,
    defaults: { usual: 1, periods: [] },
    savedGross: (t) => round2(t.price / 0.99), // every version before took 1%
  },
  SkinPlace: {
    title: "SkinPlace bonus",
    label: "Bonus",
    about: [
      "The loyalty or promo code bonus added to your sales.",
      "I recommend 1.5% for all days if you sold a lot with different promo codes or already have a high loyalty bonus.",
    ],
    sides: ["SELL"],
    max: 100,
    multiplier: (percent) => 1 + percent / 100,
    defaults: { usual: 0, periods: [] },
    savedGross: (t) => t.price,
  },
  CSMoneyBot: {
    title: "CSMoney Bot top-up bonus",
    label: "Top-up bonus",
    about: [
      "Before April 22, 2024, CSMoney's Trade prices were highly inflated compared to cash markets, by 20 to 45%, because of the constant deposit bonus and the discount for buying directly by card.",
      "These percentages should cancel out that difference, at least mostly.",
    ],
    sides: ["BUY", "SELL"],
    max: 200,
    multiplier: (percent) => 1 / (1 + percent / 100),
    defaults: { usual: 0, periods: CSMONEY_PERIODS },
    // Older versions saved trades of the bonus years with or without the bonus
    // taken off, and the saved price doesn't say which. (A day later than the
    // end of the bonus, to be safe in every time zone.)
    savedGross: (t) => (t.created_at < Date.UTC(2024, 3, 23) ? undefined : t.price),
  },
};

const round2 = (n) => Math.round((n + Number.EPSILON) * 100) / 100;

// The user's own rules: { Youpin: { usual, periods: [{ from, to, value }] } }.
// Only changed markets are saved; the others follow the defaults above.
// `from` and `to` are local "YYYY-MM-DD" or "YYYY-MM-DDTHH:MM", both included.
// An empty `from` means since the first trade, an empty `to` until today.
// Periods may overlap: the shorter one wins (see periodAt).
let custom = {};

export const marketRules = (source) => MARKET_RULES[source];
export const rulesFor = (source) => custom[source] || MARKET_RULES[source].defaults;

export async function loadPriceRules() {
  try {
    custom = readRules((await chrome.storage.local.get(KEY))[KEY]);
  } catch (e) {
    console.warn("[Fees] chrome.storage not available, using defaults:", e);
  }
}

export const exportPriceRules = () => custom;

// Rules of a session file. A file saved before they existed has none, and then
// the current ones stay.
export function importPriceRules(saved) {
  if (!saved) return;
  custom = readRules(saved);
  store();
}

// `rules` null goes back to the defaults.
export function setRules(source, rules) {
  if (rules) custom[source] = rules;
  else delete custom[source];
  store();
}

function store() {
  try {
    chrome.storage.local.set({ [KEY]: custom });
  } catch (e) {
    console.warn("[Fees] Could not save:", e);
  }
}

// Session files can be edited or come from someone else: keep only rules that
// pass the same checks as the ones typed in the window.
function readRules(saved) {
  const out = {};
  for (const source of Object.keys(MARKET_RULES)) {
    const rules = saved?.[source];
    if (!Array.isArray(rules?.periods)) continue;
    const text = (v) => String(v ?? "");
    const clean = {
      usual: rules.usual,
      periods: rules.periods.map((p) => ({ from: text(p?.from), to: text(p?.to), value: p?.value })),
    };
    if (!findProblem(source, clean)) out[source] = clean;
  }
  return out;
}

// ---------------------------------------------------------------------------
// Dates
// ---------------------------------------------------------------------------

const hasTime = (text) => text.includes("T");

// Local time of "2024-04-22" (midnight) or "2024-04-22T10:30".
function localTime(text) {
  return new Date(hasTime(text) ? text : `${text}T00:00`).getTime();
}

// First moment after a period that ends on this day or minute.
function endTime(text) {
  const d = new Date(localTime(text));
  if (hasTime(text)) d.setMinutes(d.getMinutes() + 1);
  else d.setDate(d.getDate() + 1);
  return d.getTime();
}

const startOf = (p) => (p.from ? localTime(p.from) : -Infinity);
const endOf = (p) => (p.to ? endTime(p.to) : Infinity);

// The moment that decides a trade's period. Youpin saves the end of the trade
// protection as the date and the real one in `deal_at`.
export const dealTime = (t) => (t.deal_at || t.created_at).getTime();

// The last day (or minute) before `text`.
function justBefore(text) {
  const d = new Date(localTime(text));
  if (hasTime(text)) d.setMinutes(d.getMinutes() - 1);
  else d.setDate(d.getDate() - 1);
  const two = (n) => String(n).padStart(2, "0");
  const day = `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}`;
  return hasTime(text) ? `${day}T${two(d.getHours())}:${two(d.getMinutes())}` : day;
}

// The periods with a new one that starts at `from`: it cuts the period in force
// there, or runs until the next one. It gets the value that is in force there.
export function splitPeriods(rules, from) {
  const start = localTime(from);
  if (rules.periods.some((p) => startOf(p) === start)) return rules.periods;
  const value = valueAt(rules, start);
  const inside = periodAt(rules.periods, start);
  const next = rules.periods
    .filter((p) => startOf(p) > start)
    .sort((a, b) => startOf(a) - startOf(b))[0];
  const added = { from, to: inside ? inside.to : next ? justBefore(next.from) : "", value };
  return [
    ...rules.periods.map((p) => (p === inside ? { ...p, to: justBefore(from) } : p)),
    added,
  ].sort((a, b) => startOf(a) - startOf(b));
}

// ---------------------------------------------------------------------------
// Rules
// ---------------------------------------------------------------------------

// What is wrong with a market's rules, as a sentence for the user; "" when fine.
export function findProblem(source, { usual, periods }) {
  const { max, label } = MARKET_RULES[source];
  const valid = (v) => typeof v === "number" && v >= 0 && v <= max;
  if (!valid(usual) || !periods.every((p) => valid(p.value))) {
    return `${label} must be a number from 0 to ${max}.`;
  }
  for (const p of periods) {
    if (Number.isNaN(startOf(p)) || Number.isNaN(endOf(p))) return "One of the dates can't be read.";
    if (startOf(p) >= endOf(p)) return "A period ends before it starts.";
  }
  if (new Set(periods.map((p) => `${startOf(p)} ${endOf(p)}`)).size < periods.length) {
    return "Two periods have the same dates. Change or remove one of them.";
  }
  return "";
}

export function hasOverlap(periods) {
  const sorted = [...periods].sort((a, b) => startOf(a) - startOf(b));
  let end = -Infinity;
  return sorted.some((p) => {
    const overlaps = startOf(p) < end;
    end = Math.max(end, endOf(p));
    return overlaps;
  });
}

// Of two overlapping periods the shorter one wins, so a promo can lie inside a
// longer period. Of two equally long ones (or both without an end) it is the one
// that starts later, then the one that ends earlier.
function winsOver(a, b) {
  const [lengthA, lengthB] = [a, b].map((p) => endOf(p) - startOf(p));
  if (lengthA !== lengthB) return lengthA < lengthB;
  if (startOf(a) !== startOf(b)) return startOf(a) > startOf(b);
  return endOf(a) < endOf(b);
}

// The period in force at a moment; undefined on all other days.
function periodAt(periods, ms) {
  let found;
  for (const p of periods) {
    if (ms >= startOf(p) && ms < endOf(p) && (!found || winsOver(p, found))) found = p;
  }
  return found;
}

// The percentage in force at a moment.
export const valueAt = (rules, ms) => (periodAt(rules.periods, ms) || { value: rules.usual }).value;

export const hasRule = (t) => !!MARKET_RULES[t.source]?.sides.includes(t.type);

// Real money for a trade under `rules`, without a multiplier typed for the deal.
export function ruledPrice(t, rules = rulesFor(t.source)) {
  return round2(t.gross * MARKET_RULES[t.source].multiplier(valueAt(rules, dealTime(t))));
}

// ---------------------------------------------------------------------------
// Applying them
// ---------------------------------------------------------------------------

// The user's edit of one trade. Items that share a tx id have the asset id in
// their key (see itemKey in ledger.js).
export function editOf(t) {
  const edits = window.txOverrides?.[t.type === "BUY" ? "buy" : "sell"];
  return edits?.[`${t.tx_id}~${t.asset_id}`] || edits?.[t.tx_id];
}

// A trade whose market price has to be downloaded again. It keeps its saved
// price until then: no fee or bonus is applied to it.
export const needsGross = (t) => hasRule(t) && t.gross === undefined;

// Works out `price` of every trade again. Call after sales, purchases, rules or
// a deal's multiplier change, then invalidateLedger().
export function applyPriceRules(state) {
  for (const list of [state.allSales, state.allBuys]) {
    for (const t of list) {
      const ruled = hasRule(t);
      if (ruled && t.gross === undefined) t.gross = MARKET_RULES[t.source].savedGross(t);
      if (ruled && t.gross === undefined) continue;

      const factor = editOf(t)?.factor;
      if (factor !== undefined) {
        t.gross ??= t.price;
        t.price = round2(t.gross * factor);
      } else if (ruled) {
        t.price = ruledPrice(t);
      } else if (t.gross !== undefined) {
        t.price = t.gross;
      }
    }
  }
}
