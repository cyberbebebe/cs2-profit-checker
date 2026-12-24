import { BaseFetcher, Transaction, extractDopplerPhase } from "./base.js";
import { csmoneyGet } from "./csmoney_queue.js";

// cs.money lists trades by `offset` (a time in microseconds), not by when they
// were last updated or settle. Those were seen up to 7.9 days after the offset,
// so an incremental sync reads this much further back before it stops.
const OFFSET_LAG_MS = 10 * 24 * 60 * 60 * 1000;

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

  // cs.money rate-limits bursts (429), so the lists are fetched one after
  // another, and every request goes through csmoney_queue.js: one at a time
  // across CSMoney and CSMoney Bot, spaced out, and a 429 pauses all of them.
  // Without a type, a list holds every type at once, which saves requests:
  //   1. trade-protected: sales, InstantSell and buys
  //   2. completed sales and InstantSell
  //   3. completed buys (this list would also hold deposits and cashouts)
  async fetchAllHistory() {
    const isProtected = await this.fetchHistory("trade_protected");
    const sold = await this.fetchHistory("sold");
    const bought = await this.fetchHistory("accepted", "buy");
    const all = [...sold, ...bought, ...isProtected];
    return {
      sales: all.filter((t) => t.type === "SELL"),
      buys: all.filter((t) => t.type === "BUY"),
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

  // Any failed page throws, so the sync marks CSMoney failed and keeps the saved
  // trades instead of replacing them with a cut-off list.
  async fetchHistory(status, type) {
    const allTxs = [];
    const typeParam = type ? `&type=${type}` : "";
    let offsetParam = "";

    while (true) {
      // 100 is the most the site gives: a higher limit returns an empty page.
      const url = `https://cs.money/2.0/market/history?limit=100&noCache=true${offsetParam}&status=${status}${typeParam}`;
      const data = await csmoneyGet(url, this.name);
      if (!Array.isArray(data)) {
        throw new Error(data?.error || "Unexpected response from cs.money market history");
      }

      for (const raw of data) {
        try {
          allTxs.push(...this.convertCSMoneyTx(raw));
        } catch (e) {
          console.error(`[CSMoney] Skipped a trade that could not be read (${raw?.id}):`, e);
        }
      }

      const lastOffset = data[data.length - 1]?.offset;
      if (data.length < 100 || !lastOffset || this.isPastCutoff(lastOffset)) break;
      offsetParam = `&offset=${lastOffset - 1}`;
    }

    return allTxs;
  }

  // True when no trade after this offset can still be inside the sync window.
  isPastCutoff(offset) {
    return !!this.sinceCutoff && offset / 1000 + OFFSET_LAG_MS < this.sinceCutoff.getTime();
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
