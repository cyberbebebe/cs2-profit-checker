// Item photos, looked up locally by market name and Doppler phase.
//
// Steam serves every item picture from /economy/image/<id>. The id is made by
// Steam and can't be worked out from the item's name, so data/*.json keeps the
// id for each item (built by tools/build_item_images.py). Only the pictures
// themselves come from the network, as plain <img> requests: no API key, no
// login and no extra host permission.

import { normalizePhase } from "./fetchers/base.js";

const IMAGE_BASE = "https://community.fastly.steamstatic.com/economy/image/";
const DATA_FILES = ["item_images.json", "sticker_images.json"];

const WEARS = ["Factory New", "Minimal Wear", "Field-Tested", "Well-Worn", "Battle-Scarred"];
const WEAR_PATTERN = new RegExp(`^(.*) \\((${WEARS.join("|")})\\)$`);

// Shown when a Doppler has no phase saved: any phase beats an empty box.
const PHASE_FALLBACKS = ["Phase 2", "Phase 1", "Phase 3", "Phase 4"];

const items = new Map();
let prefix = "";
let loading = null;

async function readData() {
  const files = await Promise.all(
    DATA_FILES.map(async (file) => {
      const res = await fetch(new URL(`../data/${file}`, import.meta.url));
      if (!res.ok) throw new Error(`${file}: HTTP ${res.status}`);
      return res.json();
    }),
  );
  for (const file of files) {
    prefix = file.prefix;
    for (const [key, value] of Object.entries(file.items)) {
      if (!items.has(key)) items.set(key, value);
    }
  }
}

// Load the lookup once. Never throws: without it every item just has no photo.
export function loadItemImages() {
  loading ??= readData().catch((e) => console.warn("[ItemImages] Not loaded:", e));
  return loading;
}

// The normal, StatTrak and Souvenir version of a skin share one picture.
function parseName(itemName) {
  const name = itemName
    .replace(/^★\s*/, "")
    .replace(/^(?:StatTrak™?|Souvenir)\s+/, "")
    .replace(/ \| Vanilla$/, "")
    .trim();
  const match = name.match(WEAR_PATTERN);
  return match
    ? { base: match[1], wear: WEARS.indexOf(match[2]) }
    : { base: name, wear: 0 };
}

function findEntry(base, phase) {
  if (!base.includes("Doppler")) return items.get(base);
  const wanted = normalizePhase(phase);
  for (const option of wanted ? [wanted, ...PHASE_FALLBACKS] : PHASE_FALLBACKS) {
    const entry = items.get(`${base}#${option}`);
    if (entry) return entry;
  }
  return undefined;
}

// Full https URL of the item's photo, or null when the item is unknown.
// `size` is the width in pixels; the picture is 4:3. Use about twice the CSS
// width so it stays sharp on high-density screens.
export function getItemImageUrl(itemName, phase = "", size = 128) {
  if (!itemName) return null;
  // Cases, stickers and the like are saved under their full name.
  const { base, wear } = parseName(itemName);
  const entry = items.get(itemName) || findEntry(base, phase);
  if (!entry) return null;

  // A string is one picture for every wear. An array starts with one digit per
  // wear, saying which of the pictures after it to use.
  const ref = typeof entry === "string" ? entry : entry[1 + Number(entry[0][wear])];
  if (ref.startsWith("http")) return ref;
  const id = ref.startsWith("~") ? prefix + ref.slice(1) : ref;
  return `${IMAGE_BASE}${id}/${size}fx${Math.round(size * 0.75)}f`;
}
