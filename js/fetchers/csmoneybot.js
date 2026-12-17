import { BaseFetcher, Transaction, extractDopplerPhase } from "./base.js";
import { csmoneyGet, csmoneyRequest, RateLimitError } from "./csmoney_queue.js";

export class CSMoneyBotFetcher extends BaseFetcher {
  constructor() {
    super("CSMoneyBot");
    this._historyPromise = null;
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
    const limit = 1000;

    while (true) {
      let url = `https://cs.money/api/public/v3/trade/transactions?app_id=730&limit=${limit}&type=trade&status=completed`;
      if (cursor) url += `&cursor=${encodeURIComponent(cursor)}`;

      try {
        // Shares the one-at-a-time cs.money queue with CSMoney (P2P).
        const data = await csmoneyGet(url, this.name);

        if (!data || !Array.isArray(data.items)) {
          console.warn("[CSMoneyBot] Unexpected response structure:", data);
          break;
        }

        if (data.items.length === 0) break;

        const before = history.length;
        for (const raw of data.items) {
          history.push(...this.convertCSMoneyBotTx(raw));
        }

        if (this.reachedCutoff(history.slice(before))) break;
        
        if (!data.cursor) break;
        cursor = data.cursor;

        await this.sleep(1500);
      } catch (e) {
        console.error(`[CSMoneyBot] Error fetching:`, e);
        if (e instanceof RateLimitError) throw e;
        break;
      }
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
    if (!Array.isArray(raw.offer_skins)) return [];

    let createdDate = new Date(raw.time);

    for (const skin of raw.offer_skins) {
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
      currency: "USD",
      created_at: createdDate,
      verified_at: createdDate,
      float_val: floatVal,
      pattern: -1,
      phase: phase,
    });
  }
}
