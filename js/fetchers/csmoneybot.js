import { BaseFetcher, Transaction, extractDopplerPhase } from "./base.js";
import { csmoneyGet, csmoneyRequest } from "./csmoney_queue.js";

// Prices are cs.money's own here. Until April 22, 2024 they included a top-up
// bonus, which price_rules.js takes off.
export class CSMoneyBotFetcher extends BaseFetcher {
  constructor() {
    super("CSMoneyBot");
    this._historyPromise = null;
    // v2: a failed page used to end the fetch quietly and save a cut-off
    // history (old trades went missing). v3: prices before 2024-04-22 without
    // the top-up bonus. v4: skins without a name are skipped. Each bump
    // downloads the saved history in full once.
    this.historyVersion = 4;
  }

  resetCache() {
    this._historyPromise = null;
  }

  async checkSession() {
    try {
      // Queued like every other cs.money call (see csmoney_queue.js).
      const resp = await csmoneyRequest(
        "https://cs.money/get_user_data",
        { method: "POST", credentials: "same-origin" }, // as before
        this.name,
      );
      return resp.status === 200;
    } catch (e) {
      return false;
    }
  }

  async getBalance() {
    try {
      const resp = await fetch("https://cs.money/csgo/trade/", {
        method: "GET",
      });
      const text = await resp.text();

      // Look for the userInfo block and extract the balance
      const balanceMatch = text.match(/"userInfo"[\s\S]*?"tradeBalance"\s*:\s*([\d.]+)/);
      if (!balanceMatch) {
        return { amount: 0, currency: "USD", error: "Balance not found on cs.money page" };
      }
      const balance = parseFloat(balanceMatch[1]);

      return { amount: balance, currency: "USD" };
    } catch (e) {
      console.error("[CSMoneyBot] Balance error:", e);
      return { amount: 0, currency: "USD", error: e.message };
    }
  }

  async fetchHistory() {
    const history = [];
    let cursor = null;
    // The site gives about 100 trades per page, also when asked for more.
    const limit = 100;

    while (true) {
      let url = `https://cs.money/api/public/v3/trade/transactions?app_id=730&limit=${limit}&type=trade&status=completed`;
      if (cursor) url += `&cursor=${encodeURIComponent(cursor)}`;

      // Shares the one-at-a-time cs.money queue (and its gap) with CSMoney.
      // Any failure throws, so the sync marks CSMoneyBot failed and keeps the
      // saved history instead of replacing it with a cut-off one.
      const data = await csmoneyGet(url, this.name);
      if (!data || !Array.isArray(data.items)) {
        throw new Error("Unexpected response from cs.money trade history");
      }

      if (data.items.length === 0) break;

      for (const raw of data.items) {
        history.push(...this.convertCSMoneyBotTx(raw));
      }

      // Most trades come back with empty offer_skins and make no rows, so the
      // cutoff is checked against the trades' own time, not the rows'. A page
      // of empty trades would otherwise never count as "old enough to stop".
      const pageTimes = data.items.map((raw) => ({ created_at: new Date(raw.time) }));
      if (this.reachedCutoff(pageTimes)) break;

      if (!data.cursor || data.cursor === cursor) break;
      cursor = data.cursor;
    }

    return history;
  }

  async getHistory() {
    if (this._historyPromise) {
      return this._historyPromise;
    }

    this._historyPromise = this.fetchHistory();
    try {
      const res = await this._historyPromise;
      setTimeout(() => {
        this._historyPromise = null;
      }, 5000);
      return res;
    } catch (e) {
      this._historyPromise = null;
      throw e;
    }
  }

  async getSales() {
    const all = await this.getHistory();
    return all.filter((tx) => tx.type === "SELL");
  }

  async getBuys() {
    const all = await this.getHistory();
    return all.filter((tx) => tx.type === "BUY");
  }

  convertCSMoneyBotTx(raw) {
    const transactions = [];

    if (raw.type !== "trade" || raw.status !== "completed") return [];
    // A trade can come back with no skins (offer_skins: []), or with skins that
    // cs.money no longer knows (no name). Those add nothing: no row is made.
    if (!Array.isArray(raw.offer_skins) || raw.offer_skins.length === 0) return [];

    let createdDate = new Date(raw.time);

    for (const skin of raw.offer_skins) {
      if (!skin || !String(skin.name || "").trim()) continue;
      const isBuy = skin.type === "bot";
      const isSell = skin.type === "partner";
      
      if (isBuy) {
        transactions.push(this.createTransactionItem(skin, "BUY", raw.transaction_id, createdDate));
      } else if (isSell) {
        transactions.push(this.createTransactionItem(skin, "SELL", raw.transaction_id, createdDate));
      }
    }

    return transactions;
  }

  createTransactionItem(item, type, rawId, createdDate) {
    const { name: cleanName, phase } = extractDopplerPhase(item.name || "");

    const floatVal = item.float_value !== undefined ? parseFloat(item.float_value) : 0;
    const price = parseFloat(item.price || 0);

    return new Transaction({
      source: "CSMoneyBot",
      type: type,
      tx_id: String(rawId) + "-" + String(item.asset_id || item.id || Date.now()),
      asset_id: String(item.asset_id || ""),
      item_name: cleanName,
      price: price,
      gross: price,
      currency: "USD",
      created_at: createdDate,
      verified_at: createdDate,
      float_val: floatVal,
      pattern: -1,
      phase: phase,
    });
  }
}
