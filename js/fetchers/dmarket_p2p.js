import { DMarketFetcher } from "./dmarket.js";
import { Transaction } from "./base.js";

const FEED_URL = "https://api.dmarket.com/exchange/v1/feed";
const HISTORY_URL = "https://api.dmarket.com/exchange/v1/history";
const FEED_PAGE_SIZE = 100; // the feed's default page size
const HISTORY_LIMIT = 100;
const MAX_PAGES = 1000; // safety stop for a paging loop that never ends

const round2 = (n) => Math.round(n * 100) / 100;

// Parse a money amount ("45.08", "99900", 75) into a number, or null.
function amountOf(money) {
  const v = parseFloat(money?.amount);
  return Number.isFinite(v) ? v : null;
}

// ISO time -> Date cut to whole seconds, or null.
function wholeSeconds(iso) {
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? new Date(Math.floor(ms / 1000) * 1000) : null;
}

// Float / pattern only when the API gave one (null would become NaN).
const orUndefined = (v) => (v === null || v === "" ? undefined : v);

// DMarket P2P deals: the seller sends the item straight to the buyer on Steam.
// Two endpoints, joined by the deal id that both of them carry:
//
//   1. /exchange/v1/feed?states=ItemsTransferInProgress
//      Deals still inside Steam's trade protection window (money not released
//      yet). Paged with nextPageToken; prices in cents. A page past the end
//      comes back with `rows: []`.
//   2. /exchange/v1/history?activities=p2p_purchase,p2p_sell&version=V3
//      Finished deals. Offset paging; prices in dollars.
//
// When the protection window ends a deal leaves (1) and appears in (2) as
// `success`. Both rows get the same tx_id (the deal id) and the same date (the
// deal's start), so the sync replaces the pending row with the finished one
// instead of adding the deal twice or dropping it.
//
// A pending row's verified_at is the time it was last seen pending. That keeps
// it inside the next sync's incremental window, so every sync checks it again:
// if the trade was reversed during protection, it is no longer in the feed and
// drops out on its own, even if it started more than 8 days ago.
export class DMarketP2PFetcher extends DMarketFetcher {
  constructor() {
    super();
    this.name = "DMarket P2P";
    // P2P money in trade protection is already in DMarket's own balance
    // (usdTradeProtected), so this source has no balance of its own.
    this.supportsBalance = false;
    // Every request here throws on failure, so an empty result is real.
    this.trustEmptyResult = true;
    this._p2pPromise = null;
  }

  resetCache() {
    this._p2pPromise = null;
  }

  async checkSession() {
    try {
      // Same check as DMarket, on the P2P history itself. Cookie-only on
      // purpose, so a logged-out check fails fast instead of hunting for a token.
      await this.fetchWithAuth(
        `${HISTORY_URL}?limit=1&offset=0&activities=p2p_purchase,p2p_sell&statuses=success&sortBy=updatedAt&version=V3`,
      );
      return true;
    } catch (e) {
      return false;
    }
  }


  // --- 1. Deals in trade protection ------------------------------------------
  async fetchPending(seenAt) {
    const rows = [];
    let pageToken = "";
    for (let page = 0; page < MAX_PAGES; page++) {
      let url =
        `${FEED_URL}?pageSize=${FEED_PAGE_SIZE}&states=ItemsTransferInProgress` +
        `&sortBy=createdAt&sortOrder=desc`;
      if (pageToken) url += `&pageToken=${encodeURIComponent(pageToken)}`;

      const data = await this.fetchDm(url);
      const pageRows = Array.isArray(data?.rows) ? data.rows : [];
      if (pageRows.length === 0) break; // asked past the last page
      rows.push(...pageRows);

      if (!data.nextPageToken) break;
      if (typeof data.totalSize === "number" && rows.length >= data.totalSize) break;
      pageToken = data.nextPageToken;
      await this.sleep(200);
    }
    return rows.map((r) => this._fromFeedRow(r, seenAt)).filter(Boolean);
  }

  _fromFeedRow(row, seenAt) {
    const side = String(row.side || "").toUpperCase();
    if (side !== "SELL" && side !== "BUY") return null;

    const item = row.item || {};
    const price = (amountOf(item.price) || 0) / 100; // cents
    const fee = (amountOf(item.fee) || 0) / 100;
    // Seller gets price − fee; buyer pays the price.
    const net = side === "SELL" ? price - fee : price;
    const attrs = item.attributes || {};

    return new Transaction({
      source: this.name,
      type: side,
      tx_id: row.dealId,
      asset_id: item.assetId,
      item_name: item.title,
      price: round2(net),
      currency: item.price?.currency || "USD",
      // Whole seconds, like the history's createdAt, so the date doesn't
      // shift when the deal moves from the feed to the history.
      created_at: wholeSeconds(row.createTime),
      verified_at: seenAt,
      float_val: orUndefined(attrs.floatValue),
      pattern: orUndefined(attrs.paintSeed),
      phase: attrs.phaseTitle || "",
    });
  }

  // --- 2. Finished deals ---------------------------------------------------
  async fetchFinished(seenAt) {
    const out = [];
    let offset = 0;
    for (let page = 0; page < MAX_PAGES; page++) {
      const url =
        `${HISTORY_URL}?activities=p2p_purchase,p2p_sell&statuses=success,trade_protected` +
        `&sortBy=updatedAt&version=V3&limit=${HISTORY_LIMIT}&offset=${offset}`;

      const data = await this.fetchDm(url);
      const objects = Array.isArray(data?.objects) ? data.objects : [];
      if (objects.length === 0) break;

      const pageRows = objects
        .map((o) => this._fromHistoryRow(o, seenAt))
        .filter(Boolean);
      out.push(...pageRows);

      // Pages are newest-first by updatedAt, the same order txTime follows.
      if (this.reachedCutoff(pageRows.map((r) => r.tx))) break;
      offset += objects.length;
      if (typeof data.total === "number" && offset >= data.total) break;
      await this.sleep(200);
    }
    return out;
  }

  _fromHistoryRow(obj, seenAt) {
    const type =
      obj.type === "p2p_sell" ? "SELL" : obj.type === "p2p_purchase" ? "BUY" : null;
    if (!type) return null;

    const d = obj.details || {};
    const moved = amountOf(obj.changes?.[0]?.money);
    const listPrice = amountOf(d.price);
    let price;
    if (type === "SELL") {
      price =
        amountOf(d.sellerNet) ??
        moved ??
        (listPrice !== null ? listPrice - (amountOf(d.fee) || 0) : 0);
    } else {
      price = moved ?? listPrice ?? 0;
    }

    const settled = obj.status === "success";
    const extra = d.extra || {};
    const tx = new Transaction({
      source: this.name,
      type,
      // The deal id, not the history row's own `id`: the trade-protection feed
      // only knows the deal id, and the two rows must share one tx_id.
      tx_id: d.dealId || obj.id,
      asset_id: d.itemId,
      item_name: obj.subject,
      price: round2(price),
      currency: obj.changes?.[0]?.money?.currency || d.price?.currency || "USD",
      // createdAt is when the deal started (about 7 days before updatedAt for
      // a finished deal), the same moment as the feed's createTime.
      created_at: obj.createdAt ? new Date(obj.createdAt * 1000) : null,
      verified_at: settled
        ? obj.updatedAt
          ? new Date(obj.updatedAt * 1000)
          : null
        : seenAt,
      float_val: orUndefined(extra.floatValue),
      pattern: orUndefined(extra.paintSeed),
      phase: extra.phaseTitle || "",
    });
    return { tx, settled };
  }

  // --- Both, merged per deal -----------------------------------------------
  async fetchAll() {
    const seenAt = new Date();
    const [pending, finished] = await Promise.all([
      this.fetchPending(seenAt),
      this.fetchFinished(seenAt),
    ]);

    const byDeal = new Map();
    for (const tx of pending) byDeal.set(tx.tx_id, tx);
    for (const { tx, settled } of finished) {
      // A finished deal replaces its in-protection row; a history row that is
      // itself still protected only fills a gap.
      if (settled || !byDeal.has(tx.tx_id)) byDeal.set(tx.tx_id, tx);
    }

    const all = [...byDeal.values()];
    console.log(
      `[DMarket P2P] ${pending.length} in trade protection, ` +
        `${finished.length} from history → ${all.length} deals ` +
        `(${all.filter((t) => t.type === "SELL").length} sales, ` +
        `${all.filter((t) => t.type === "BUY").length} buys)`,
    );
    return all;
  }

  // getSales and getBuys run at the same time: share one fetch.
  getAll() {
    if (!this._p2pPromise) {
      this._p2pPromise = this.fetchAll().catch((e) => {
        this._p2pPromise = null;
        throw e;
      });
    }
    return this._p2pPromise;
  }

  async getSales() {
    return (await this.getAll()).filter((t) => t.type === "SELL");
  }

  async getBuys() {
    return (await this.getAll()).filter((t) => t.type === "BUY");
  }
}
