// Dialog that links a sale and a purchase by hand. It lists purchases for a sale,
// or sales for a purchase that has no saved sale.
import { getItemImageUrl } from "../item_images.js";
import { marketLabel, marketOf } from "../markets.js";
import { day, dayAndTime } from "../format.js";
import {
  detailedBuys, detailedSales, isBuyUsed, isSaleMatched, removeLink, saveLink, tradeOf,
} from "./ledger.js";
import { $, el, marketIcon, toast } from "./ui_shell.js";

const MAX_SHOWN = 300;
const MODES = {
  purchase: {
    title: "Match a purchase to this sale",
    many: "purchases",
    trades: detailedBuys,
    isTaken: isBuyUsed,
    takenText: "Matched to a sale",
  },
  sale: {
    title: "Match a sale to this purchase",
    many: "sales",
    trades: detailedSales,
    isTaken: isSaleMatched,
    takenText: "Has a purchase",
  },
};
let current = null; // { state, row, onChange, mode }
let listed = [];

// Rows of a saved purchase without a saved sale, also when the user typed one.
export const needsSale = (row) => !!row.raw.buy_tx_id && !row.raw.sell_tx_id;

// The market's icon, its tag when another market has the same one, and its name
// on hover.
function marketMark(market) {
  if (!market) return [];
  const mark = el("span", "mm-market", marketIcon(market));
  mark.title = mark.firstChild.alt = market.label;
  if (market.tag) mark.append(el("span", "chip", market.tag));
  return [mark];
}

function buildRow(t, index, taken) {
  const market = marketOf(t.source);
  // The icon says which market it is; one we don't know is named instead.
  const details = [dayAndTime(t.created_at)];
  if (!market) details.unshift(marketLabel(t.source));
  if (t.phase) details.push(t.phase);
  if (t.float_val > 0) details.push(t.float_val.toFixed(8));
  if (t.pattern > -1) details.push(`#${t.pattern}`);
  const photo = el("img", "photo");
  photo.alt = "";
  const src = getItemImageUrl(t.item_name, t.phase);
  if (src) photo.src = src;

  const button = el("button", taken ? "mm-row used" : "mm-row",
    photo,
    el("span", "mm-text",
      el("span", "mm-name", t.item_name),
      el("span", "mm-details", ...marketMark(market), el("span", "mm-facts", details.filter(Boolean).join(" · "))),
    ),
    el("span", "mm-price", `${(t.price || 0).toFixed(2)} ${t.currency || "USD"}`),
  );
  button.type = "button";
  button.dataset.index = index;
  if (taken) button.querySelector(".mm-details").append(el("span", "chip", current.mode.takenText));
  return button;
}

// Free trades first, then those already matched; the newest first in both.
function renderList() {
  const { state, row, mode } = current;
  const showAll = $("mm-show-all").checked;
  const words = $("mm-search").value.toLowerCase().split(/\s+/).filter(Boolean);
  const found = mode.trades(state)
    .filter((t) => showAll || t.item_name === row.name)
    .filter((t) => {
      if (words.length === 0) return true;
      const text = `${t.item_name} ${t.phase} ${t.float_val} ${marketLabel(t.source)}`.toLowerCase();
      return words.every((w) => text.includes(w));
    })
    .map((t) => ({ t, taken: mode.isTaken(state, t) }))
    .sort((a, b) => a.taken - b.taken || b.t.created_at - a.t.created_at);
  const visible = found.slice(0, MAX_SHOWN);
  listed = visible.map(({ t }) => t);

  $("mm-list").replaceChildren(...visible.map(({ t, taken }, i) => buildRow(t, i, taken)));
  const note = found.length === 0
    ? showAll ? `No ${mode.many} found.` : `No saved ${mode.many} of this item. Try “All items”.`
    : found.length > MAX_SHOWN && `The first ${MAX_SHOWN} of ${found.length}. Search to narrow the list.`;
  if (note) $("mm-list").append(el("p", "mm-empty", note));
}

export function openMatchDialog(state, row, onChange) {
  const mode = needsSale(row) ? MODES.sale : MODES.purchase;
  current = { state, row, onChange, mode };
  $("mm-title").textContent = mode.title;
  $("mm-item-name").textContent = [row.name, row.phase, row.float?.toFixed(8)].filter(Boolean).join(" · ");
  $("mm-search").placeholder = `Search ${mode.many}`;
  $("mm-search").setAttribute("aria-label", $("mm-search").placeholder);
  $("mm-show-all").checked = false;
  $("mm-search").value = "";
  $("mm-clear").hidden = !row.linked;
  renderList();
  $("match-dialog").showModal();
  $("mm-list").scrollTop = 0;
}

export function initMatchDialog() {
  const dialog = $("match-dialog");
  const finish = () => {
    dialog.close();
    current.onChange();
  };
  $("mm-show-all").addEventListener("change", renderList);
  $("mm-search").addEventListener("input", renderList);
  $("mm-close").addEventListener("click", () => dialog.close());
  dialog.addEventListener("click", (e) => {
    if (e.target === dialog) dialog.close(); // the backdrop
  });
  $("mm-clear").addEventListener("click", () => {
    removeLink(current.state, current.row);
    finish();
  });
  $("mm-list").addEventListener("click", (e) => {
    const chosen = listed[e.target.closest(".mm-row")?.dataset.index];
    if (!chosen) return;
    const { state, row, mode } = current;
    if (mode === MODES.purchase) {
      saveLink(state, { tx_id: row.raw.sell_tx_id, asset_id: row.raw.sell_asset_id }, chosen);
    } else {
      saveLink(state, chosen, tradeOf(state, row, "buy"));
      // The deal now belongs to the day of the sale, which may be in another period.
      toast(`Matched to the sale of ${day(chosen.created_at)}.`);
    }
    finish();
  });
}
