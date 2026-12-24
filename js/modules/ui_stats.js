// The cards above the table.
import { day, money, percent, toneOf } from "../format.js";
import { $, el } from "./ui_shell.js";

const NONE = "—";

function card(id, value, tone, ...details) {
  const node = $(id);
  const main = node.querySelector(".stat-value");
  main.textContent = value;
  main.className = `stat-value ${tone}`;
  node.querySelector(".stat-details").replaceChildren(...details);
}
const plain = (text) => el("span", "", text);
const toned = (value, text) => el("span", toneOf(value), text);
const extra = (text) => el("span", "extra", text); // left out in narrow windows

// 0.4 -> "9 hours", 8.31 -> "8.3 days", 28.8 -> "29 days"
function spelledDuration(days) {
  const hours = Math.max(1, Math.floor(days * 24));
  if (days < 1) return `${hours} ${hours === 1 ? "hour" : "hours"}`;
  return `${days < 10 ? days.toFixed(1) : Math.round(days)} days`;
}

export function renderStats(s) {
  renderCurve(s?.curve || []);
  if (!s || s.pairs === 0) {
    const rows = s?.rows || 0;
    card("stat-net", NONE, "", plain(rows ? `${rows} rows, no matched sales` : "No trades"));
    for (const id of ["stat-avg", "stat-best", "stat-worst", "stat-wins", "stat-pace"]) card(id, NONE, "");
    return;
  }
  const n = (x) => x.toLocaleString("en-US");
  const signedMoney = (v, digits) => money(v, { signed: true, digits });
  const signedPercent = (v) => percent(v, { signed: true });

  card("stat-net", signedMoney(s.profit), toneOf(s.profit),
    plain(`${n(s.pairs)} of ${n(s.sold)} sales matched`));
  const unmatched = s.sold - s.pairs;
  $("stat-net").querySelector(".stat-details").title = unmatched
    ? `${n(unmatched)} sales have no purchase, so their profit is unknown and not counted`
    : "Every sale has its purchase";
  card("stat-avg", signedMoney(s.avg), toneOf(s.avg),
    toned(s.avgPct, signedPercent(s.avgPct)),
    ...(s.avgHeldDays !== null ? [el("span", "", spelledDuration(s.avgHeldDays), extra(" to sell"))] : []));
  card("stat-best", signedMoney(s.best.profit), toneOf(s.best.profit),
    plain("Highest %"), toned(s.bestPct.profitPct, signedPercent(s.bestPct.profitPct)));
  card("stat-worst", signedMoney(s.worst.profit), toneOf(s.worst.profit),
    plain("Lowest %"), toned(s.worstPct.profitPct, signedPercent(s.worstPct.profitPct)));
  // Cents only for small amounts, so that both fit.
  const short = (v) => (v ? signedMoney(v, Math.abs(v) < 10 ? 2 : 0) : NONE);
  const average = (v, pct) => (v
    ? [toned(v, short(v)), el("small", `${toneOf(pct)} extra`, percent(pct, { signed: true, digits: 1 }))]
    : [plain(NONE)]);
  card("stat-wins", "", "",
    el("span", "", `Profit in ${n(s.wins)} of ${n(s.pairs)}`, extra(" deals"),
      ` (${Math.round((s.wins / s.pairs) * 100)}%)`));
  $("stat-wins").querySelector(".stat-value").replaceChildren(
    ...average(s.avgWin, s.avgWinPct), plain(" / "), ...average(s.avgLoss, s.avgLossPct));
  $("stat-wins").title = [
    s.wins && `Average profit: ${signedMoney(s.avgWin)} (${signedPercent(s.avgWinPct)})`,
    s.losses && `Average loss: ${signedMoney(s.avgLoss)} (${signedPercent(s.avgLossPct)})`,
  ].filter(Boolean).join("\n");
  card("stat-pace", signedMoney(s.perDay), toneOf(s.perDay),
    el("span", "", toned(s.perWeek, signedMoney(s.perWeek, 0)), "/week"),
    el("span", "", toned(s.perMonth, signedMoney(s.perMonth, 0)), "/month"));
  $("stat-best").title = s.best.name;
  $("stat-worst").title = s.worst.name;
}

// Running profit over the period: a line, a zero line, and the value under the
// pointer.
const WIDTH = 120;
const HEIGHT = 40;
let points = [];

function renderCurve(curve) {
  const svg = $("stat-curve");
  svg.toggleAttribute("hidden", curve.length < 2);
  points = [];
  if (curve.length < 2) return;

  const start = curve[0].date.getTime();
  const span = curve.at(-1).date.getTime() - start || 1;
  let low = 0;
  let high = 0;
  for (const p of curve) {
    low = Math.min(low, p.total);
    high = Math.max(high, p.total);
  }
  const y = (v) => HEIGHT - 3 - ((v - low) / (high - low || 1)) * (HEIGHT - 6);
  points = curve.map((p) => ({ ...p, x: ((p.date.getTime() - start) / span) * WIDTH, y: y(p.total) }));

  svg.querySelector(".curve-line").setAttribute(
    "points", points.map((p) => `${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(" "));
  const zero = svg.querySelector(".curve-zero");
  zero.setAttribute("y1", y(0));
  zero.setAttribute("y2", y(0));
}

export function initStats() {
  const svg = $("stat-curve");
  const dot = svg.querySelector(".curve-dot");
  const tip = $("curve-tip");
  svg.addEventListener("pointermove", (e) => {
    if (points.length === 0) return;
    const box = svg.getBoundingClientRect();
    const x = ((e.clientX - box.left) / box.width) * WIDTH;
    const p = points.reduce((a, b) => (Math.abs(b.x - x) < Math.abs(a.x - x) ? b : a));
    dot.setAttribute("cx", p.x);
    dot.setAttribute("cy", p.y);
    dot.style.display = "block";
    tip.hidden = false;
    tip.textContent = `${day(p.date)}: ${money(p.total, { signed: true })}`;
  });
  svg.addEventListener("pointerleave", () => {
    dot.style.display = "none";
    tip.hidden = true;
  });
}
