import { BaseFetcher, Transaction, extractDopplerPhase } from "./base.js";

const EXTERIORS = {
  FN: "Factory New",
  MW: "Minimal Wear",
  FT: "Field-Tested",
  WW: "Well-Worn",
  BS: "Battle-Scarred",
};
const FULL_EXTERIORS = new Set(Object.values(EXTERIORS));
const ENDS_WITH_EXTERIOR = /\((Factory New|Minimal Wear|Field-Tested|Well-Worn|Battle-Scarred)\)\s*$/;

// Full Steam market hash name, so items line up with float-bearing
// marketplaces (CSFloat, DMarket, …) by name. The current API already puts the
// exterior in `steam_market_hash_name` ("★ Huntsman Knife | Doppler (Factory
// New)"); older responses left it out and gave it only as `shorten_exterior`
// ("FN"). Append it only when missing, and only as a real Steam exterior, so
// a name never ends up with "(Factory New) (FN)".
function buildFullName(item) {
  let name = item.steam_market_hash_name || item.steam_short_name || "Unknown Item";
  if (ENDS_WITH_EXTERIOR.test(name)) return name;
  const raw = item.shorten_exterior;
  const ext = EXTERIORS[raw] || (FULL_EXTERIORS.has(raw) ? raw : null);
  if (ext) name = `${name} (${ext})`;
  return name;
}

// Item name without the Doppler phase, plus the phase. The phase is no longer
// in `steam_market_hash_name`; it is in `steam_short_name` ("★ Huntsman Knife
// | Doppler Ruby"), so look in both.
function nameAndPhase(item) {
  const { name, phase } = extractDopplerPhase(buildFullName(item));
  if (phase) return { name, phase };
  const fromShort = extractDopplerPhase(item.steam_short_name || "").phase;
  return { name, phase: fromShort || item.phase || "" };
}

// "2026-12-01 16:06:45" -> Date, or null. SkinPlace gives UTC without saying so,
// and a plain `new Date()` would read it as the user's local time.
function parseTime(value) {
  if (!value) return null;
  const text = String(value).trim();
  const noZone = /^\d{4}-\d\d-\d\d[ T]\d\d:\d\d(:\d\d(\.\d+)?)?$/.test(text);
  const d = new Date(noZone ? `${text.replace(" ", "T")}Z` : value);
  return isNaN(d.getTime()) ? null : d;
}

// The items of one sale/purchase record: an `items` array (sales, and
// presumably purchases on the new endpoint) or a single `item` (old purchases).
function recordItems(tx) {
  if (Array.isArray(tx.items)) return tx.items;
  return tx.item ? [tx.item] : [];
}

const API = "https://api.skin.place/api/frontend/profile";
const PAGE_LIMIT = 100;

export class SkinPlaceFetcher extends BaseFetcher {
  constructor() {
    super("SkinPlace");
    // The history is short (one or two pages), so it is fetched in full every
    // sync. Old rows saved from the previous endpoints are then replaced as a
    // whole instead of being mixed with rows from the new ones, and a sale
    // that changes state later is picked up.
    this.supportsIncremental = false;
  }
  async checkSession() {
    try {
      const data = await this.fetchWithAuth(
        "https://api.skin.place/api/frontend/profile/wallets"
      );
      // Logged in:  {"data":[...],"status":"success"}
      // Logged out: {"status":"error","error_message":"need_auth"}
      return !!data && data.status === "success";
    } catch (e) {
      return false;
    }
  }

  async getBalance() {
    try {
      const data = await this.fetchWithAuth(
        "https://api.skin.place/api/frontend/profile/me"
      );
      // Response: {"data":{"wallet_balance":..,"wallet_balance_frozen":..},"status":"success"}
      const user = data && data.status === "success" ? data.data : null;
      if (!user) return { amount: 0, currency: "USD", error: "Empty response" };

      const balance = parseFloat(user.wallet_balance || 0);
      const frozen = parseFloat(user.wallet_balance_frozen || 0);

      return { amount: balance + frozen, currency: "USD" };
    } catch (e) {
      console.error("[SkinPlace] Balance error:", e);
      return { amount: 0, currency: "USD", error: e.message };
    }
  }

  // Every page of one list (sales or purchases), newest first. Throws on a
  // failed request so the sync keeps the saved history instead of replacing
  // it with a partial one.
  async fetchRecords(kind) {
    const records = [];
    for (let page = 1; page <= 200; page++) {
      const url = `${API}/${kind}?page=${page}&limit=${PAGE_LIMIT}&sort_column=time_created&sort_dir=desc`;
      const data = await this.fetchWithAuth(url);
      if (!data || data.status !== "success") {
        throw new Error(`Unexpected ${kind} response: ${data?.error_message || data?.status}`);
      }
      const rows = Array.isArray(data.data) ? data.data : [];
      records.push(...rows);

      // meta.total is the record count; without it, a short page is the last.
      const total = data.meta?.total;
      if (rows.length === 0) break;
      if (typeof total === "number" ? records.length >= total : rows.length < PAGE_LIMIT) break;
      await this.sleep(300);
    }
    return records;
  }

  // One Transaction per item of each finished record.
  toTransactions(records, type) {
    const out = [];
    for (const tx of records) {
      if (tx.state !== "finished") continue;
      const items = recordItems(tx);
      items.forEach((item, i) => {
        const { name, phase } = nameAndPhase(item);
        // Same id as before (item id when given, else the record id), so
        // manual matches saved on these rows still apply. Extra items of a
        // multi-item record get a suffix so each row has its own id.
        const baseId = String(item.id || tx.id);
        const tx_id = !item.id && i > 0 ? `${baseId}-${i}` : baseId;
        const price =
          items.length > 1
            ? parseFloat(item.price || 0)
            : parseFloat(item.price || tx.price || 0);

        out.push(
          new Transaction({
            source: "SkinPlace",
            type,
            tx_id,
            asset_id: String(item.id || ""),
            item_name: name,
            price,
            gross: price, // the bonus is added in price_rules.js
            currency: "USD",
            created_at: parseTime(item.time_created || tx.time_created),
            verified_at: parseTime(item.time_finished || tx.time_finished),
            float_val: 0, // SkinPlace gives no float: match these by hand
            pattern: -1,
            phase,
          }),
        );
      });
    }
    return out;
  }

  async getSales() {
    return this.toTransactions(await this.fetchRecords("sales"), "SELL");
  }

  async getBuys() {
    return this.toTransactions(await this.fetchRecords("purchases"), "BUY");
  }
}
