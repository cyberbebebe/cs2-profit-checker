import { BaseFetcher } from "./base.js";
import { Transaction } from "./base.js";

// Login state shared by every DMarket source (DMarket and DMarket P2P are the
// same account), so the token is looked up once per run and never in two
// minimized windows at the same time.
const sharedAuth = {
  token: null, // the JWT that worked
  header: null, // the exact Authorization value that worked (raw or "Bearer …")
  promise: null, // in-flight lookup
  headerFirst: false, // cookies were refused this run: lead with the header
};

export class DMarketFetcher extends BaseFetcher {
  constructor() {
    super("DMarket");
  }

  get authToken() {
    return sharedAuth.token;
  }
  set authToken(value) {
    sharedAuth.token = value;
    if (!value) sharedAuth.header = null;
  }
  get _tokenPromise() {
    return sharedAuth.promise;
  }
  set _tokenPromise(value) {
    sharedAuth.promise = value;
  }

  async checkSession() {
    try {
      // Logged out returns 401 {"code":"InvalidToken"} (fetchWithAuth throws).
      // Logged in returns 200 with an `objects` array, which may be empty when
      // the account has no deals yet, so the status code alone decides.
      await this.fetchWithAuth(
        "https://api.dmarket.com/exchange/v1/history?limit=20&offset=0&sortBy=createdAt&version=V3"
      );
      return true;
    } catch (e) {
      return false;
    }
  }

  // --- Authorization token -------------------------------------------------
  // The balance endpoint ignores cookies: dmarket.com's front-end sends a JWT in
  // an `Authorization` header. We look for a working token, cheapest first:
  //   1. the one already used this run / saved by background.js (which copies
  //      the header from dmarket.com's own API calls into chrome.storage.local);
  //   2. any JWT in the dmarket.com cookies (no tab needed);
  //   3. any JWT in an open dmarket.com tab's localStorage / sessionStorage /
  //      document.cookie;
  //   4. if no dmarket.com tab is open, load dmarket.com in a minimized window,
  //      read its storage and any header background.js captures, then close it.
  // Each candidate is tried against the balance endpoint; the first that works
  // is kept for the rest of the run.

  static BALANCE_URL = "https://api.dmarket.com/account/v1/balance";
  static STORAGE_KEY = "dmarketAuth";
  static DMARKET_TABS = ["*://dmarket.com/*", "*://*.dmarket.com/*"];

  // Pull every JWT-looking string out of a value (handles tokens stored inside
  // JSON blobs, e.g. {"token":"eyJ..."}, and URI-encoded cookies).
  static extractJwts(value) {
    if (!value || typeof value !== "string") return [];
    let v = value;
    try {
      v = decodeURIComponent(value);
    } catch (e) {
      /* not URI-encoded */
    }
    return v.match(/eyJ[\w-]+\.eyJ[\w-]+\.[\w-]+/g) || [];
  }

  async _readSavedAuth() {
    if (typeof chrome === "undefined" || !chrome.storage) return null;
    const got = await chrome.storage.local.get(DMarketFetcher.STORAGE_KEY);
    return got?.[DMarketFetcher.STORAGE_KEY]?.token || null;
  }

  async _tokensFromCookies() {
    if (typeof chrome === "undefined" || !chrome.cookies) return [];
    try {
      const cookies = await chrome.cookies.getAll({ domain: "dmarket.com" });
      return cookies.flatMap((c) => DMarketFetcher.extractJwts(c.value));
    } catch (e) {
      return [];
    }
  }

  // Read every JWT from a dmarket.com tab's storage and cookies.
  async _tokensFromTab(tabId) {
    try {
      const results = await chrome.scripting.executeScript({
        target: { tabId },
        func: () => {
          const values = [document.cookie];
          for (const store of [localStorage, sessionStorage]) {
            for (let i = 0; i < store.length; i++) {
              values.push(store.getItem(store.key(i)));
            }
          }
          return values;
        },
      });
      const values = results?.[0]?.result || [];
      return values.flatMap((v) => DMarketFetcher.extractJwts(v));
    } catch (e) {
      console.warn("[DMarket] Could not read token from tab:", e);
      return [];
    }
  }

  async _openTabTokens() {
    if (typeof chrome === "undefined" || !chrome.tabs || !chrome.scripting) {
      return [];
    }
    const tabs = await chrome.tabs.query({ url: DMarketFetcher.DMARKET_TABS });
    const found = [];
    for (const tab of tabs) found.push(...(await this._tokensFromTab(tab.id)));
    return found;
  }

  // Load dmarket.com in a minimized window (so no tab pops up in the user's
  // window), then try each token we can see until `tryToken` accepts one.
  async _tokenFromHiddenPage(tryToken, staleToken) {
    if (typeof chrome === "undefined" || !chrome.windows || !chrome.scripting) {
      return null;
    }
    console.log("[DMarket] Loading dmarket.com in a minimized window to pick up the login token...");

    let win = null;
    try {
      win = await chrome.windows.create({
        url: "https://dmarket.com/",
        state: "minimized",
        focused: false,
      });
      const tabId = win.tabs?.[0]?.id;
      if (tabId === undefined) return null;

      // Poll for up to ~20s: the SPA needs time to boot and restore its token.
      const deadline = Date.now() + 20000;
      while (Date.now() < deadline) {
        await this.sleep(1500);
        const candidates = await this._tokensFromTab(tabId);
        const saved = await this._readSavedAuth();
        if (saved && saved !== staleToken) candidates.unshift(saved);
        const ok = await tryToken(candidates);
        if (ok) return ok;
      }
      return null;
    } finally {
      if (win?.id !== undefined) {
        try {
          await chrome.windows.remove(win.id);
        } catch (e) {
          /* already closed */
        }
      }
    }
  }

  // Returns the parsed balance JSON when the token authenticates, else null.
  // Tries the value as-is (how dmarket.com sends it) and with "Bearer ".
  async _fetchBalanceWith(token) {
    if (!token) return null;
    const forms = /^Bearer\s/i.test(token) ? [token] : [token, `Bearer ${token}`];
    for (const auth of forms) {
      try {
        const resp = await fetch(DMarketFetcher.BALANCE_URL, {
          method: "GET",
          credentials: "include",
          headers: { Accept: "application/json", Authorization: auth },
        });
        if (resp.ok) {
          const data = await resp.json();
          sharedAuth.header = auth;
          return data;
        }
      } catch (e) {
        /* network error: try next form */
      }
    }
    return null;
  }

  // Balance with a working token. Concurrent callers share one lookup so we
  // never open two windows at once.
  async _balanceWithToken() {
    if (this._tokenPromise) return this._tokenPromise;
    this._tokenPromise = (async () => {
      const tried = new Set();
      let data = null;
      const tryToken = async (tokens) => {
        for (const t of tokens) {
          if (!t || tried.has(t)) continue;
          tried.add(t);
          data = await this._fetchBalanceWith(t);
          if (data) {
            this.authToken = t;
            return t;
          }
        }
        return null;
      };

      const saved = await this._readSavedAuth();
      if (await tryToken([this.authToken, saved])) return data;
      if (await tryToken(await this._tokensFromCookies())) return data;

      const tabs =
        typeof chrome !== "undefined" && chrome.tabs
          ? await chrome.tabs.query({ url: DMarketFetcher.DMARKET_TABS })
          : [];
      if (tabs.length > 0) {
        if (await tryToken(await this._openTabTokens())) return data;
      }
      if (await this._tokenFromHiddenPage(tryToken, saved)) return data;

      this.authToken = null;
      console.warn("[DMarket] No working Authorization token. Open dmarket.com, log in, then retry.");
      return null;
    })();
    try {
      return await this._tokenPromise;
    } finally {
      this._tokenPromise = null;
    }
  }

  // Authorization header value for API calls that cookies alone can't open.
  // Reuses the one found by the balance lookup, or runs that lookup now.
  async _authHeader() {
    if (sharedAuth.header) return sharedAuth.header;
    await this._balanceWithToken();
    return sharedAuth.header;
  }

  // GET a DMarket API URL and return its JSON. The site's cookies are enough
  // for the history endpoints, so they are tried first; on 401/403 the call is
  // retried with the login token (and later calls lead with it). Throws on any
  // other failure, so a broken page fails the sync instead of silently
  // cutting the history short.
  async fetchDm(url) {
    const attempt = (auth) => {
      const headers = { Accept: "application/json" };
      if (auth) headers.Authorization = auth;
      return fetch(url, { method: "GET", credentials: "include", headers });
    };
    const refused = (r) => r.status === 401 || r.status === 403;

    let resp = null;
    if (sharedAuth.headerFirst && sharedAuth.header) {
      resp = await attempt(sharedAuth.header);
    }
    if (!resp || refused(resp)) {
      resp = await attempt(null);
      if (refused(resp)) {
        const cached = sharedAuth.header;
        let auth = await this._authHeader();
        if (auth) resp = await attempt(auth);
        if (cached && auth === cached && refused(resp)) {
          // The token kept from earlier has expired: look it up again, once.
          this.authToken = null;
          auth = await this._authHeader();
          if (auth) resp = await attempt(auth);
        }
        if (auth && !refused(resp)) sharedAuth.headerFirst = true;
      }
    }
    if (!resp.ok) {
      const err = new Error(`Status ${resp.status}`);
      console.error(`[${this.name}] Fetch Error (${url}):`, err);
      throw err;
    }
    return await resp.json();
  }

  async getBalance() {
    try {
      const data = await this._balanceWithToken();
      if (!data) {
        return { amount: 0, currency: "USD", error: "No working login token" };
      }

      // cents
      const usd = parseFloat(data.usd || 0);
      const locked = parseFloat(data.usdTradeProtected || 0);

      const total = (usd + locked) / 100.0;
      return { amount: total, currency: "USD" };
    } catch (e) {
      console.error("[DMarket] Balance error:", e);
      return { amount: 0, currency: "USD", error: e.message };
    }
  }

  async getHistory(activity) {
    let items = [];
    let offset = 0;
    const limit = 3000;
    const actParam = activity === "sell" ? "sell" : "purchase,target_closed";

    while (true) {
      const url = `https://api.dmarket.com/exchange/v1/history?activities=${actParam}&statuses=success,trade_protected&sortBy=updatedAt&limit=${limit}&offset=${offset}`;

      let data;
      try {
        data = await this.fetchWithAuth(url);
      } catch (e) {
        break;
      }

      if (!data || !data.objects || data.objects.length === 0) break;

      const before = items.length;
      for (const obj of data.objects) {
        // P2P deals belong to the DMarket P2P source; never count them here.
        if (DMarketFetcher.isP2PRow(obj)) continue;
        const isSell = obj.type === "sell";
        const price = parseFloat(obj.changes?.[0]?.money?.amount || 0);
        const createdDate = new Date(obj.createdAt * 1000);
        let verifiedDate = null;
        if (obj.details && obj.details.settlementTime) {
          verifiedDate = new Date(obj.details.settlementTime * 1000);
        } else if (obj.status === "success" && obj.updatedAt) {
          verifiedDate = new Date(obj.updatedAt * 1000);
        }

        items.push(
          new Transaction({
            source: "DMarket",
            type: isSell ? "SELL" : "BUY",
            tx_id: obj.id,
            asset_id: obj.details?.itemId,
            item_name: obj.subject,
            price: price,
            currency: "USD",
            created_at: createdDate,
            verified_at: verifiedDate, 
            float_val: obj.details?.extra?.floatValue,
            pattern: obj.details?.extra?.paintSeed,
            phase: obj.details?.extra?.phaseTitle,
          }),
        );
      }

      if (this.reachedCutoff(items.slice(before))) break;
      offset += data.objects.length;
      if (data.objects.length < limit) break;
      await this.sleep(200);
    }
    return items;
  }

  // A history row that is a P2P deal (type p2p_purchase / p2p_sell).
  // --- Stock held on DMarket (for the Accounting Report's Stocktaking) -------
  // Two lists: items listed for sale ("On sale") and items sitting in the
  // DMarket inventory on DMarket's bots. Both page with `pageToken`; we stop on
  // an empty page, a missing or repeated token, or a safety cap. `totalSize` is
  // not used (it mixes both lists). A repriced item keeps its id, so if it
  // shows up on two pages while we fetch, the second copy is ignored.
  // Offers of P2P items are skipped: those items are still in the Steam
  // inventory, which Stocktaking already counts.
  async getStock(onProgress) {
    const BASE = "https://api.dmarket.com/exchange/v1/user";
    const COMMON = "gameId=a8db&pageSize=100&side=user&currency=USD&platform=browser";
    const byId = new Map();

    const offers = await this._pageAll(
      `${BASE}/offers/v2?orderBy=price&orderDir=desc&treeFilters=&${COMMON}`,
      "offers",
      (n) => onProgress?.(`DMarket on sale: ${n}`),
    );
    for (const o of offers) {
      const id = o.assetId || o.offerId;
      if (!id || byId.has(id) || DMarketFetcher.isP2PRow(o)) continue;
      const cents = Number(o.priceCents ?? o.sellerTotalCents);
      byId.set(id, {
        source: "DMarket (on sale)",
        asset_id: id,
        item_name: o.title || "Unknown Item",
        float_val: parseFloat(o.cs2?.floatValue) || 0,
        pattern: o.cs2?.paintSeed ?? -1,
        is_tradable: o.tradable !== false,
        list_price: Number.isFinite(cents) ? cents / 100 : null,
      });
    }

    const assets = await this._pageAll(
      `${BASE}/assets?orderBy=relevance&orderDir=desc&treeFilters=itemLocation%5B%5D=true&${COMMON}`,
      "assets",
      (n) => onProgress?.(`DMarket inventory: ${n}`),
    );
    for (const a of assets) {
      const id = a.itemId;
      if (!id || byId.has(id)) continue;
      byId.set(id, {
        source: "DMarket (inventory)",
        asset_id: id,
        item_name: a.title || "Unknown Item",
        float_val: parseFloat(a.cs2?.floatValue) || 0,
        pattern: a.cs2?.paintSeed ?? -1,
        is_tradable: a.tradable !== false,
        list_price: null,
      });
    }
    return [...byId.values()];
  }

  async _pageAll(baseUrl, key, onPage) {
    const MAX_PAGES = 500; // 50,000 items
    const seenTokens = new Set();
    const rows = [];
    let token = "";
    for (let page = 0; page < MAX_PAGES; page++) {
      const data = await this.fetchDm(`${baseUrl}&pageToken=${encodeURIComponent(token)}`);
      const list = Array.isArray(data?.[key]) ? data[key] : [];
      if (list.length === 0) break;
      rows.push(...list);
      onPage?.(rows.length);
      token = data.pageToken || data.cursor || "";
      if (!token || seenTokens.has(token)) break;
      seenTokens.add(token);
      await new Promise((r) => setTimeout(r, 250)); // be gentle with the API
    }
    return rows;
  }

  static isP2PRow(obj) {
    return (
      String(obj?.type || "").startsWith("p2p") ||
      String(obj?.customId || "").startsWith("p2p:") ||
      String(obj?.details?.dealId || "").startsWith("p2p-deal")
    );
  }

  // Bot (instant) trades only: buys, closed targets and sales. P2P deals live
  // in their own source, DMarket P2P (js/fetchers/dmarket_p2p.js).
  async getSales() {
    return this.getHistory("sell");
  }

  async getBuys() {
    return this.getHistory("buy");
  }
}
