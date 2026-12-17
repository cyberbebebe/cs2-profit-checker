import { BaseFetcher, Transaction } from "./base.js";

export class Buff163Fetcher extends BaseFetcher {
  constructor() {
    super("Buff163");
  }

  // Buff163 answers 200 even when logged out, so the status code says nothing.
  // Same check as BuffMarket: logged in only when data.state === 2.
  async checkSession() {
    try {
      const data = await this.fetchWithAuth(
        "https://buff.163.com/account/api/login/status",
      );
      return data?.data?.state === 2;
    } catch (e) {
      return false;
    }
  }

  async getBalance() {
    try {
      const url =
        "https://buff.163.com/api/asset/get_brief_asset/?with_pending_divide_amount=1";
      const data = await this.fetchWithAuth(url);

      if (!data?.data) return { amount: 0, currency: "USD", error: "Empty response" };
      let total = 0;

      const cny = parseFloat(data.data.cash_amount || 0);
      const frozen = parseFloat(data.data.frozen_amount || 0);
      const pending = parseFloat(data.data.pending_divide_amount || 0);

      total = cny + frozen + pending;

      return { amount: total, currency: "CNY" };
    } catch (e) {
      console.error("[Buff163] Balance error:", e);
      return { amount: 0, currency: "USD", error: e.message };
    }
  }

  async getSales() {
    return this.getHistory("sell");
  }

  async getBuys() {
    return this.getHistory("buy");
  }

  async getHistory(type) {
    let allTxs = [];
    let page = 1;
    const limit = 200;
    const orderType = type === "sell" ? "sell_order" : "buy_order";

    while (true) {
      const url = `https://buff.163.com/api/market/${orderType}/history?game=csgo&page_num=${page}&page_size=${limit}&state=success`;

      let data;
      try {
        data = await this.fetchWithAuth(url);
      } catch (e) {
        console.error(`[Buff163] Error fetching page ${page}:`, e);
        break;
      }

      if (data.code !== "OK") {
        console.error(`[Buff163] API Error: ${data.msg}`);
        break;
      }

      const items = data.data.items || [];
      const goodsInfos = data.data.goods_infos || {};

      if (items.length === 0) break;

      const before = allTxs.length;
      for (const raw of items) {

        const goodsId = raw.goods_id;
        const info = goodsInfos[goodsId];
        const itemName = info ? info.market_hash_name : "Unknown Item";

        // Conversion logic
        const priceVal = parseFloat(raw.price || 0);
        const feeVal = parseFloat(raw.fee || 0);

        const finalPrice = priceVal - feeVal;

        // Date: updated_at is Unix timestamp (seconds)
        const date = new Date(raw.updated_at * 1000);

        // Metadata parsing
        const assetInfo = raw.asset_info || {};
        const paintwear = parseFloat(assetInfo.paintwear || 0);

        const infoObj = assetInfo.info || {};
        let finalPattern =
          infoObj.paintseed !== undefined ? infoObj.paintseed : -1;

        const phase = infoObj.metaphysic?.data?.name || "";

        if (infoObj.keychains && infoObj.keychains.length > 0) {
          const charm = infoObj.keychains[0];
          if (charm && itemName.includes(charm.name)) {
            finalPattern = charm.pattern;
          }
        }
        const createdDate = raw.created_at
          ? new Date(raw.created_at * 1000)
          : new Date();
        const verifiedDate = raw.updated_at
          ? new Date(raw.updated_at * 1000)
          : null;
        allTxs.push(
          new Transaction({
            source: "Buff163",
            type: type === "sell" ? "SELL" : "BUY",
            tx_id: raw.id,
            asset_id: assetInfo.assetid,
            item_name: itemName,
            price: parseFloat(finalPrice.toFixed(2)),
            currency: "CNY",
            created_at: createdDate,
            verified_at: verifiedDate,
            float_val: paintwear,
            pattern: finalPattern,
            phase: phase,
          }),
        );
      }

      if (this.reachedCutoff(allTxs.slice(before))) break;
      if (page >= data.data.total_page) {
        break;
      }

      page++;
      await this.sleep(250);
    }

    return allTxs;
  }
}
