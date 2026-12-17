import { BaseFetcher, Transaction, extractDopplerPhase } from "./base.js";
import { csmoneyGet, RateLimitError } from "./csmoney_queue.js";

export class CSMoneyFetcher extends BaseFetcher {
  constructor() {
    super("CSMoney");
    this._historyPromise = null;
  }

  resetCache() {
    this._historyPromise = null;
  }

  async checkSession() {
    try {
      // Queued like every other cs.money call (see csmoney_queue.js).
      await csmoneyGet("https://cs.money/1.0/market/user-store", this.name);
      return true;
    } catch (e) {
      return false;
    }
  }

  async getBalance() {
    try {
      const resp = await fetch("https://cs.money/market/buy/", {
        method: "GET",
      });
      const text = await resp.text();

      const depositMatch = text.match(/"depositLimit":\s*"?([\d.]+)"?/);
      const depositLimit = depositMatch ? parseFloat(depositMatch[1]) : 0;

      const isMatch = text.match(/"instantSellLimit":\s*"?([\d.]+)"?/);
      const isLimit = isMatch ? parseFloat(isMatch[1]) : 0;

      const p2pMatch = text.match(/"p2pLimit":\s*"?([\d.]+)"?/);
      const p2pLimit = p2pMatch ? parseFloat(p2pMatch[1]) : 0;

      const cashoutMatch = text.match(/"cashoutLimit":\s*"?([\d.]+)"?/);
      const cashoutLimit = cashoutMatch ? parseFloat(cashoutMatch[1]) : 0;

      // None of the fields on the page: logged out or the page changed.
      if (!depositMatch && !isMatch && !p2pMatch && !cashoutMatch) {
        return { amount: 0, currency: "USD", error: "Balance not found on cs.money page" };
      }

      const total = depositLimit + isLimit + p2pLimit + cashoutLimit;

      return { amount: total, currency: "USD" };
    } catch (e) {
      console.error("[CSMoney] Balance error:", e);
      return { amount: 0, currency: "USD", error: e.message };
    }
  }

  // cs.money rate-limits bursts (429), so the six history lists are fetched
  // one after another, in this order:
  //   1. InstantSell: trade-protected, then completed
  //   2. trade-protected sales, then buys
  //   3. completed sales, then buys
  // Every request also goes through csmoney_queue.js: one at a time across
  // CSMoney and CSMoney Bot, spaced out, and a 429 pauses all of them.
  async fetchAllHistory() {
    const protectedInstantSales = await this.fetchHistory("trade_protected", "instant_sell");
    const instantSold = await this.fetchHistory("sold", "instant_sell");
    const protectedSales = await this.fetchHistory("trade_protected", "sell");
    const protectedBuys = await this.fetchHistory("trade_protected", "buy");
    const sold = await this.fetchHistory("sold", "sell");
    const bought = await this.fetchHistory("accepted", "buy");
    return {
      sales: [...sold, ...protectedSales, ...protectedInstantSales, ...instantSold],
      buys: [...bought, ...protectedBuys],
    };
  }

  // getSales and getBuys run at the same time: share one staged fetch.
  getHistory() {
    if (!this._historyPromise) {
      this._historyPromise = this.fetchAllHistory().catch((e) => {
        this._historyPromise = null;
        throw e;
      });
    }
    return this._historyPromise;
  }

  async getSales() {
    return (await this.getHistory()).sales;
  }

  async getBuys() {
    return (await this.getHistory()).buys;
  }

  async fetchHistory(status, type) {
    let allTxs = [];
    let offsetParam = "";

    let typeParam = type ? `&type=${type}` : "";

    while (true) {
      const url = `https://cs.money/2.0/market/history?limit=100&noCache=true${offsetParam}&status=${status}${typeParam}`;

      try {
        const data = await csmoneyGet(url, this.name);

        if (!Array.isArray(data)) {
          if (data.error) throw new Error(data.error);
          break;
        }

        if (data.length === 0) break;

        const before = allTxs.length;
        for (const raw of data) {
          const parsedTxs = this.convertCSMoneyTx(raw);
          allTxs.push(...parsedTxs);
        }

        // Pagination
        if (this.reachedCutoff(allTxs.slice(before))) break;
        if (data.length < 100) break;

        const lastItem = data[data.length - 1];
        if (lastItem && lastItem.offset) {
          offsetParam = `&offset=${lastItem.offset - 1}`;
        } else {
          break;
        }

        await this.sleep(1500);
      } catch (e) {
        console.error(`[CSMoney] Error fetching ${status}/${type}:`, e);
        // Still rate-limited after every retry: this list is incomplete, so
        // fail the sync (the cached rows are kept and the next sync retries).
        if (e instanceof RateLimitError) throw e;
        break;
      }
    }

    return allTxs;
  }

  convertCSMoneyTx(raw) {
    const transactions = [];

    // Dates
    // UpdateTime is ms
    let createdDate = new Date(raw.updateTime);
    let verifiedDate = null;

    if (raw.timeSettlement) {
      verifiedDate = new Date(raw.timeSettlement * 1000);
    }

    // 1. SELL Logic
    if ((raw.type === "sell" || raw.type === "instant_sell") && raw.details && raw.details.sellOrder) {
      const skins = raw.details.sellOrder.skins;
      const asset = skins.asset;

      let finalPattern = -1;
      if (asset.paintseed !== undefined && asset.paintseed !== null) {
        finalPattern = asset.paintseed;
      }
      if (
        asset.keychainPattern !== undefined &&
        asset.keychainPattern !== null
      ) {
        finalPattern = asset.keychainPattern;
      }

      const floatVal = parseFloat(asset.float || 0);
      const { name: cleanName, phase } = extractDopplerPhase(asset.names.full);

      // Price on wallet (income)
      const price = raw.details.onWallet;

      transactions.push(
        new Transaction({
          source: "CSMoney",
          type: "SELL",
          tx_id: raw.sourceId, // Using sourceId as TxID
          asset_id: asset.id,
          item_name: cleanName,
          price: price,
          currency: "USD",
          created_at: createdDate,
          verified_at: verifiedDate, // Might be null if trade_protected
          float_val: floatVal,
          pattern: finalPattern,
          phase: phase,
        }),
      );
    }

    // 2. BUY Logic
    else if (raw.type === "buy" && raw.details && raw.details.offer) {
      const offerSkins = raw.details.offer.skins || [];

      for (const skin of offerSkins) {
        const asset = skin.asset;
        const { name: cleanName, phase } = extractDopplerPhase(asset.names.full);

        let finalPattern = -1;
        if (asset.pattern !== undefined && asset.pattern !== null) {
          finalPattern = asset.pattern;
        }
        if (
          asset.keychainPattern !== undefined &&
          asset.keychainPattern !== null
        ) {
          finalPattern = asset.keychainPattern;
        }

        const price = skin.pricing ? skin.pricing.computed : 0;

        transactions.push(
          new Transaction({
            source: "CSMoney",
            type: "BUY",
            tx_id: skin.id.toString(), // Individual Skin ID as TxID
            asset_id: asset.id.toString(),
            item_name: cleanName,
            price: price,
            currency: "USD",
            created_at: createdDate,
            verified_at: verifiedDate || createdDate,
            float_val: asset.float,
            pattern: finalPattern,
            phase: phase,
          }),
        );
      }
    }

    return transactions;
  }
}
