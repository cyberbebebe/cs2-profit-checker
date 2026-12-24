// The window behind the gear of a market: its sale fee or bonus for periods of
// time. Also the help beside a price in the item details.
import {
  applyPriceRules, dealTime, editOf, findProblem, hasOverlap, hasRule, marketRules, needsGross,
  ruledPrice, rulesFor, setRules, splitPeriods, valueAt,
} from "../price_rules.js";
import { $, el, icon, toast } from "./ui_shell.js";

let app; // the shared state from dashboard.js
let onChange; // called after new rules were applied to the trades
let source; // the market in the window
let draft; // { usual, periods }: its rules as they stand in the window

const amount = (n, currency) =>
  `${n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })} ${currency}`;
const signed = (n, currency) => (n < 0 ? "−" : "+") + amount(Math.abs(n), currency);
const count = (n, one, many) => `${n.toLocaleString("en-US")} ${n === 1 ? one : many}`;

// ---------------------------------------------------------------------------
// The window
// ---------------------------------------------------------------------------

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const copy = (rules) => structuredClone(rules);

// `from` ("YYYY-MM-DDTHH:MM") starts a new period at that moment.
export function openRules(market, from) {
  source = market;
  draft = copy(rulesFor(source));
  if (from) draft.periods = splitPeriods(draft, from);
  const { title, about, label } = marketRules(source);
  $("rules-title").textContent = title;
  $("rules-about").replaceChildren(...about.map((line) => el("p", "", line)));
  $("rules-value-label").textContent = label;
  renderPeriods();
  $("rules-dialog").showModal();
  if (from) $("rules-periods").querySelector(`[data-from="${from}"] .rules-value input`)?.select();
}

// A percentage field and what it does to the market's price. `target[key]` is
// NaN while the field can't be read, which findProblem reports.
function valueField(target, key) {
  const input = el("input", "input");
  input.type = "number";
  input.min = "0";
  input.step = "any";
  input.value = Number.isNaN(target[key]) ? "" : target[key];
  input.setAttribute("aria-label", `${marketRules(source).label}, percent`);
  const effect = el("span", "muted");
  const showEffect = () => {
    const factor = marketRules(source).multiplier(target[key]);
    effect.textContent = Number.isFinite(factor) ? `× ${parseFloat(factor.toFixed(4))}` : "";
  };
  input.addEventListener("input", () => {
    target[key] = parseFloat(input.value);
    showEffect();
    renderResult();
  });
  showEffect();
  return el("div", "rules-value", input, el("span", "", "%"), effect);
}

// A day, plus a time when the period starts or ends at a certain deal.
function dateField(period, key, label) {
  const [dayText, timeText] = (period[key] || "").split("T");
  const date = el("input", "input");
  date.type = "date";
  date.value = dayText;
  date.setAttribute("aria-label", label);
  const time = el("input", "input");
  time.type = "time";
  time.value = timeText || "";
  time.hidden = !timeText;
  time.setAttribute("aria-label", `${label}, time`);
  const read = () => {
    period[key] = date.value && time.value ? `${date.value}T${time.value}` : date.value;
    renderResult();
  };
  date.addEventListener("input", read);
  time.addEventListener("input", read);
  return el("div", "rules-date", date, time);
}

function renderPeriods() {
  $("rules-usual").replaceChildren(valueField(draft, "usual"));
  $("rules-periods").replaceChildren(...draft.periods.map((period) => {
    const remove = el("button", "btn square", icon("close"));
    remove.type = "button";
    remove.title = "Remove this period";
    remove.setAttribute("aria-label", remove.title);
    remove.addEventListener("click", () => {
      draft.periods = draft.periods.filter((p) => p !== period);
      renderPeriods();
    });
    const row = el("div", "rules-row",
      dateField(period, "from", "From"),
      dateField(period, "to", "To"),
      valueField(period, "value"),
      remove,
    );
    row.dataset.from = period.from;
    return row;
  }));
  $("rules-head").hidden = draft.periods.length === 0;
  $("rules-usual-label").textContent = draft.periods.length === 0 ? "All days" : "All other days";
  renderResult();
}

// What saving would change, or what is wrong with the periods.
function renderResult() {
  const problem = findProblem(source, draft);
  $("rules-save").disabled = problem !== "";
  $("rules-reset").hidden = same(draft, marketRules(source).defaults);
  $("rules-result").classList.toggle("loss", problem !== "");
  $("rules-result").replaceChildren(
    ...(problem ? [problem] : describeChange()).map((line) => el("p", "", line)),
  );
}

function describeChange() {
  const sums = { BUY: 0, SELL: 0 };
  let changed = 0;
  let byHand = 0;
  let missing = 0;
  let applied = 0;
  let currency = "USD";
  for (const t of [...app.allSales, ...app.allBuys]) {
    if (t.source !== source || !hasRule(t)) continue;
    if (needsGross(t)) {
      missing++;
      continue;
    }
    const edit = editOf(t);
    if (edit?.price !== undefined || edit?.factor !== undefined) {
      byHand++;
      continue;
    }
    applied++;
    const difference = ruledPrice(t, draft) - t.price;
    if (Math.abs(difference) < 0.005) continue;
    changed++;
    sums[t.type] += difference;
    currency = t.currency;
  }

  const lines = [];
  if (hasOverlap(draft.periods)) lines.push("Where periods overlap, the shorter one is used.");
  if (same(draft, rulesFor(source))) {
    lines.push(applied === 0
      ? "Applies to new trades after a sync."
      : `Already saved and in use for ${count(applied, "skin", "skins")}.`);
  } else if (changed === 0) {
    lines.push("Saving this changes no prices.");
  } else {
    const totals = [];
    if (sums.SELL) totals.push(`sell income ${signed(sums.SELL, currency)}`);
    if (sums.BUY) totals.push(`purchases ${signed(sums.BUY, currency)}`);
    lines.push(`${count(changed, "saved skin changes", "saved skins change")}: ${totals.join(", ")}.`);
  }
  if (byHand > 0) {
    lines.push(`${count(byHand, "skin", "skins")} with a price you typed will stay as they are.`);
  }
  if (missing > 0) {
    lines.push(
      `${count(missing, "old skin", "old skins")} will follow after the next sync, ` +
        "which downloads their original prices.",
    );
  }
  return lines;
}

function save() {
  draft.periods.sort((a, b) => a.from.localeCompare(b.from));
  setRules(source, same(draft, marketRules(source).defaults) ? null : draft);
  applyPriceRules(app);
  onChange();
  $("rules-dialog").close();
  toast(`${marketRules(source).title} saved.`);
}

const two = (n) => String(n).padStart(2, "0");
const localDay = (d) => `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}`;
const localMinute = (d) => `${localDay(d)}T${two(d.getHours())}:${two(d.getMinutes())}`;

export function initRules(state, changed) {
  app = state;
  onChange = changed;
  const dialog = $("rules-dialog");
  $("rules-close").addEventListener("click", () => dialog.close());
  dialog.addEventListener("pointerdown", (e) => {
    if (e.target === dialog) dialog.close(); // the backdrop
  });
  $("rules-add").addEventListener("click", () => {
    draft.periods = splitPeriods(draft, localDay(new Date()));
    renderPeriods();
    $("rules-periods").lastElementChild.querySelector("input").focus();
  });
  $("rules-reset").addEventListener("click", () => {
    draft = copy(marketRules(source).defaults);
    renderPeriods();
  });
  $("rules-save").addEventListener("click", save);
}

// ---------------------------------------------------------------------------
// Help beside an edited price
// ---------------------------------------------------------------------------

// Shown for trades of the markets above: the market's own price, what was done
// to it, and a way to change the fee or bonus from this deal on. Null for other
// trades. `leave` closes the window it is shown in.
export function priceHelp(trade, leave) {
  if (!trade || !hasRule(trade)) return null;
  if (needsGross(trade)) {
    return el("div", "price-help",
      el("p", "", "This trade comes from an older version. Sync once to get its original price."));
  }
  const { label } = marketRules(trade.source);
  const factor = editOf(trade)?.factor;
  const applied = factor === undefined
    ? `${label} ${valueAt(rulesFor(trade.source), dealTime(trade))}%`
    : `× ${factor}, typed for this deal`;
  const change = el("button", "link", `Change the ${label.toLowerCase()} from this deal on`);
  change.type = "button";
  change.addEventListener("click", () => {
    leave();
    openRules(trade.source, localMinute(new Date(dealTime(trade))));
  });
  return el("div", "price-help",
    el("p", "", el("strong", "", amount(trade.gross, trade.currency)), ` on ${trade.source}`),
    el("p", "", applied),
    el("p", "muted", "Type a price, or x0.8 to multiply the market's price for this deal only."),
    change,
  );
}
