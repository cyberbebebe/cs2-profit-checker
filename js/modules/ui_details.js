// The window where an item is edited: its float, pattern and phase, and the
// market, price and date of both sides. Every value in the table opens it. What is typed here is kept apart from
// the markets' own data, so a sync doesn't overwrite it.
import { getItemImageUrl } from "../item_images.js";
import { marketLabel, sourceFromText } from "../markets.js";
import { applyPriceRules, needsGross } from "../price_rules.js";
import { normalizePhase } from "../fetchers/base.js";
import { toLocalInput } from "../format.js";
import settings from "../settings.js";
import {
  clearEdits, hasEdits, invalidateLedger, isMatched, parsePrice, saveDetails, saveEdit, tradeOf,
} from "./ledger.js";
import { needsSale, openMatchDialog } from "./ui_match.js";
import { priceHelp } from "./ui_rules.js";
import { $, toast } from "./ui_shell.js";

const SIDES = ["buy", "sell"];
const TRADE_FIELDS = ["source", "date", "price"]; // the date decides the rate of the price
let current = null; // { state, row, typedPrice, onChange }
let before = {}; // the text of every field when the window opened

const input = (name) => $(`details-${name}`);
const names = () => ["float", "pattern", "phase", ...SIDES.flatMap((s) => TRADE_FIELDS.map((f) => `${s}-${f}`))];
const text = (name) => input(name).value.trim();
const changed = (name) => text(name) !== before[name];

const isDoppler = (name) => name.includes("Doppler");
const hasExterior = (name) => /\((Factory New|Minimal Wear|Field-Tested|Well-Worn|Battle-Scarred)\)$/.test(name);

// What a skin should have and doesn't: "float", "float and phase" or "". Cases,
// stickers and the like have none of it.
export const missingDetails = (row) => (!hasExterior(row.name) ? "" : [
  !row.float && "float",
  isDoppler(row.name) && !row.phase && "phase",
].filter(Boolean).join(" and "));

// `typedPrice` comes with the ledger; `onChange` runs after everything is saved.
// `focus` is the name of the first field to type in.
export function openDetails(state, row, { typedPrice, onChange, focus = "float" }) {
  current = { state, row, typedPrice, onChange };
  $("details-name").textContent = row.name;
  const photo = getItemImageUrl(row.name, row.phase);
  $("details-photo").hidden = !photo;
  if (photo) $("details-photo").src = photo;

  const priceText = (price) => (price > 0 ? price.toFixed(2) : "");
  const marketText = (source) => (source && source !== "Unsold" ? marketLabel(source) : "");
  const dateText = (date) => (date ? toLocalInput(date) : "");
  before = {
    float: row.float ? row.float.toFixed(8) : "",
    pattern: row.pattern !== null ? String(row.pattern) : "",
    phase: row.phase,
    "buy-source": marketText(row.buySource),
    "buy-price": priceText(row.buyPrice),
    "buy-date": dateText(row.buyDate),
    "sell-source": marketText(row.sellSource),
    "sell-price": priceText(row.sellPrice),
    "sell-date": dateText(row.sellDate),
  };
  for (const name of names()) input(name).value = before[name];
  for (const side of SIDES) {
    $(`details-${side}-currency`).textContent = settings.currency;
    const help = priceHelp(tradeOf(state, row, side), leave);
    $(`details-${side}-help`).replaceChildren(...(help ? [help] : []));
  }
  // A saved sale can get another purchase; a purchase can get a sale if it has none.
  $("details-match-buy").hidden = needsSale(row);
  $("details-match-sell").hidden = !needsSale(row);
  $("details-reset").hidden = !hasEdits(row);
  showNote();
  $("details-dialog").showModal();
  input(focus).focus();
  input(focus).select();
}

// For another window that opens from this one: keeps what was typed.
function leave() {
  if (findProblem()) $("details-dialog").close();
  else save();
}

// Why the text of a price can't be saved, or "".
function priceProblem(side, price) {
  const read = parsePrice(price);
  if (!read) return "Type a price such as 12.50, or x0.8 to multiply the market's price.";
  if (read.price !== undefined) return "";
  const trade = tradeOf(current.state, current.row, side);
  if (!trade) return "There is no market price to multiply here. Type a price instead.";
  return needsGross(trade)
    ? "The original price of this trade is not saved yet. Sync once, then try again."
    : "";
}

// The first thing that can't be saved, or "".
function findProblem() {
  if (changed("float") && text("float") && !/^\d*[.,]?\d+$/.test(text("float"))) {
    return "The float is a number, such as 0.07123456.";
  }
  if (changed("pattern") && text("pattern") && !/^\d{1,9}$/.test(text("pattern"))) {
    return "The pattern is a whole number, such as 661.";
  }
  for (const side of SIDES) {
    const price = text(`${side}-price`);
    const problem = changed(`${side}-price`) && price && priceProblem(side, price);
    if (problem) return problem;
  }
  return "";
}

function showNote() {
  const problem = findProblem();
  const noDate = SIDES.find((s) => text(`${s}-price`) && !text(`${s}-date`));
  $("details-note").textContent = problem ||
    (noDate && `Without the ${noDate === "buy" ? "purchase" : "sale"} date, "Held" and "Profit/Day" stay empty.`) ||
    "An emptied field goes back to what the market reported.";
  $("details-note").classList.toggle("loss", problem !== "");
  $("details-save").disabled = problem !== "";
}

// Saves one field of a side; an empty text goes back to the market's own value.
function saveTradeField(side, field) {
  const { row, typedPrice } = current;
  const value = text(`${side}-${field}`);
  if (value === "") {
    saveEdit(row, side, field, undefined);
  } else if (field === "source") {
    saveEdit(row, side, field, sourceFromText(value));
  } else if (field === "date") {
    saveEdit(row, side, field, new Date(value).toISOString());
  } else {
    const { price, factor } = parsePrice(value);
    if (factor !== undefined) {
      saveEdit(row, side, "factor", factor);
    } else {
      // Saved in US dollars, whatever currency is on screen.
      const { usd, original } = typedPrice(row, side, price);
      saveEdit(row, side, field, usd, original);
    }
  }
}

// "ruby" -> "Ruby", "p2" -> "Phase 2"; any other text stays as typed.
function readPhase() {
  const typed = normalizePhase(text("phase"));
  const known = [...$("phase-names").options].find((o) => o.value.toLowerCase() === typed.toLowerCase());
  return known ? known.value : typed;
}

function save() {
  const { state, row, onChange } = current;
  $("details-dialog").close();
  if (!names().some(changed)) return;

  const wasMatched = isMatched(state, row);
  for (const side of SIDES) {
    for (const field of TRADE_FIELDS) {
      if (changed(`${side}-${field}`)) saveTradeField(side, field);
    }
  }
  const details = {};
  if (changed("float")) details.float = Number(text("float").replace(",", ".")) || undefined;
  if (changed("pattern")) details.pattern = text("pattern") ? Number(text("pattern")) : undefined;
  if (changed("phase")) details.phase = readPhase() || undefined;
  if (Object.keys(details).length > 0) saveDetails(row, details);
  applyPriceRules(state); // a multiplier was typed or removed
  invalidateLedger(state);

  toast(!wasMatched && isMatched(state, row)
    ? `Saved. The float matched it to a saved ${needsSale(row) ? "sale" : "purchase"}.`
    : "Item details saved.");
  onChange();
}

export function initDetails() {
  const dialog = $("details-dialog");
  dialog.addEventListener("pointerdown", (e) => {
    if (e.target === dialog) dialog.close(); // the backdrop
  });
  $("details-close").addEventListener("click", () => dialog.close());
  $("details-form").addEventListener("input", showNote);
  $("details-form").addEventListener("submit", (e) => {
    e.preventDefault();
    if (!findProblem()) save();
  });
  for (const side of SIDES) {
    $(`details-match-${side}`).addEventListener("click", () => {
      dialog.close();
      openMatchDialog(current.state, current.row, current.onChange);
    });
  }
  $("details-reset").addEventListener("click", () => {
    clearEdits(current.state, current.row);
    dialog.close();
    current.onChange();
  });
}
