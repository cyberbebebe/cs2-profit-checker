// Parse a value into a valid Date, or return `fallback` when it can't be.
// Guards against `chrome.storage.local` losing Date objects (they come back as
// `{}`) and against any other unparseable value producing an `Invalid Date`.
function toValidDate(value, fallback) {
  if (value === null || value === undefined || value === "") return fallback;
  const d = value instanceof Date ? value : new Date(value);
  return isNaN(d.getTime()) ? fallback : d;
}

// Split a Doppler / Gamma Doppler phase off an item name:
// "★ Karambit | Doppler Phase 2 (Factory New)" ->
// { name: "★ Karambit | Doppler (Factory New)", phase: "Phase 2" }.
// Names without a Doppler phase come back unchanged with phase "".
export function extractDopplerPhase(name) {
  if (!name || !name.includes("Doppler")) return { name: name || "", phase: "" };

  let phase = "";
  if (name.includes("Phase 1")) phase = "Phase 1";
  else if (name.includes("Phase 2")) phase = "Phase 2";
  else if (name.includes("Phase 3")) phase = "Phase 3";
  else if (name.includes("Phase 4")) phase = "Phase 4";
  else if (name.includes("Ruby")) phase = "Ruby";
  else if (name.includes("Sapphire")) phase = "Sapphire";
  else if (name.includes("Black Pearl")) phase = "Black Pearl";
  else if (name.includes("Emerald")) phase = "Emerald";

  if (phase) {
    const cleanName = name.replace(phase, "").replace(/\s+/g, " ").trim();
    return { name: cleanName, phase };
  }
  return { name, phase: "" };
}

// Markets name Doppler phases differently: Youpin leaves the rare gems in
// Chinese, C5Game says "P1". Every phase is stored under its English name.
// Done in the Transaction constructor, so data saved before this is fixed too
// when it is loaded.
const PHASE_NAMES = {
  红宝石: "Ruby",
  蓝宝石: "Sapphire",
  黑珍珠: "Black Pearl",
  绿宝石: "Emerald",
};

export function normalizePhase(value) {
  const phase = String(value || "").trim();
  for (const [chinese, english] of Object.entries(PHASE_NAMES)) {
    if (phase.includes(chinese)) return english;
  }
  const number = phase.match(/^(?:p|phase)?\s*([1-4])\s*(?:阶段)?$/i);
  return number ? `Phase ${number[1]}` : phase;
}

export class Transaction {
  constructor(data) {
    this.source = data.source; // "DMarket", "CSFloat"...
    this.type = data.type; // "BUY" or "SELL"
    this.tx_id = data.tx_id; // Unique ID
    this.asset_id = data.asset_id; // Item Asset ID
    this.item_name = data.item_name; // Full Name

    this.price = parseFloat(data.price || 0);
    this.currency = data.currency; // "USD", "CNY"...
    // Only where a fee or bonus is applied (see price_rules.js): the market's
    // own price, and the time of the deal when created_at is something else.
    if (Number.isFinite(data.gross)) this.gross = data.gross;
    const dealAt = toValidDate(data.deal_at, null);
    if (dealAt) this.deal_at = dealAt;

    this.created_at = toValidDate(data.created_at, new Date());
    this.verified_at = toValidDate(data.verified_at, null);

    // Metadata
    this.float_val =
      data.float_val !== undefined ? parseFloat(data.float_val) : 0;
    this.phase = normalizePhase(data.phase);
    this.pattern = data.pattern !== undefined ? parseInt(data.pattern) : -1;
  }
}

export class BaseFetcher {
  constructor(name) {
    this.name = name;

    // --- Incremental sync ---------------------------------------------------
    // When `sinceCutoff` is a Date, an incremental sync is running: this source
    // only needs transactions at/after the cutoff, because everything older is
    // already stored locally and gets merged back in by the orchestrator. Every
    // marketplace API here returns history newest-first, so a fetcher can stop
    // paginating (via `reachedCutoff`) once a whole page falls before the
    // cutoff. `null` = fetch the complete history (full sync).
    this.sinceCutoff = null;

    // Whether this source pages STRICTLY newest-first (all current ones do), so
    // early-stopping on the cutoff is safe. A differently-ordered API must set
    // this to false so the orchestrator always fetches it in full.
    this.supportsIncremental = true;

    // Whether getBalance() reports a real wallet balance. Sources without one
    // set this to false: the Total wallet check then skips them and leaves
    // them out of its per-marketplace breakdown.
    this.supportsBalance = true;

    // Bump in a fetcher when a fix means its saved history must be downloaded
    // again once: the next sync then fetches that source in full (others stay
    // incremental) and remembers the version afterwards.
    this.historyVersion = 1;

    // True when getSales/getBuys throw on any failed request instead of
    // returning what they have. Then an empty incremental result really means
    // "nothing in the window", and cached rows inside the window (for example
    // a deal that was reversed) are dropped instead of kept.
    this.trustEmptyResult = false;
  }

  // Must return true if 200 OK
  async checkSession() {
    return false;
  }

  async getSales(since) {
    return [];
  }
  async getBuys(since) {
    return [];
  }

  // Some fetchers memoize a run's full history on the instance (to share it
  // between getSales/getBuys). That cache must be dropped at the start of every
  // sync, otherwise a re-sync would replay stale data and ignore `sinceCutoff`.
  // Overridden by those fetchers; a no-op for the rest.
  resetCache() {}

  // Effective time of a transaction: the newest of created/verified. History is
  // sorted by (roughly) this, so it's what we compare against the cutoff.
  txTime(t) {
    const c = t.created_at instanceof Date ? t.created_at.getTime() : 0;
    const v = t.verified_at instanceof Date ? t.verified_at.getTime() : 0;
    return Math.max(c, v);
  }

  // True once we've paged back far enough to stop: every transaction on the
  // just-built page precedes the cutoff. Pages are newest-first, so if even the
  // oldest row here is before the cutoff, all remaining pages are too.
  // Returns false when no incremental sync is active (so full syncs never stop
  // early) or the page is empty (let the caller's own end-of-data check handle
  // it). A fetcher that never calls this simply returns its full history, which
  // the merge still turns into a correct (just un-optimized) result.
  reachedCutoff(pageTxns) {
    if (!this.sinceCutoff || !pageTxns || pageTxns.length === 0) return false;
    const cutoff = this.sinceCutoff.getTime();
    for (const t of pageTxns) {
      if (this.txTime(t) >= cutoff) return false; // still inside the window
    }
    return true;
  }

  async fetchWithAuth(url, options = {}) {
    try {
      const defaults = { method: "GET", credentials: "include" };
      const resp = await fetch(url, { ...defaults, ...options });
      if (!resp.ok) throw new Error(`Status ${resp.status}`);
      return await resp.json();
    } catch (e) {
      console.error(`[${this.name}] Fetch Error:`, e);
      throw e;
    }
  }

  sleep(ms) {
    return new Promise((r) => setTimeout(r, ms));
  }

  // Returns { amount, currency }. On failure, return { amount: 0, currency,
  // error: "reason" } (or throw) so the Total wallet breakdown can show
  // "$0 (Fetching Error)" instead of a real-looking $0.
  async getBalance() {
    return { amount: 0, currency: "USD" };
  }
}
