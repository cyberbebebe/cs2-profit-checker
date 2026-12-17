import { log, serializeTransaction, showSourceHint } from "../utils.js";

// ---------------------------------------------------------------------------
// Incremental sync helpers
//
// The strategy: on a normal sync we don't re-download a source's whole history.
// Every marketplace API here returns transactions newest-first, so each source
// is only re-fetched from 00:00 UTC of the day of its newest CACHED transaction
// forward (the "cutoff"). Older rows are already stored locally and are merged
// back in untouched. A source is fetched in FULL instead when it has no cached
// data (new market / first run), when it failed the previous sync, or when the
// user asks for a Full Resync. The cutoff rides the stored data itself, so no
// separate "last sync" timestamp needs to be persisted.
// ---------------------------------------------------------------------------

// Effective time of a transaction: the newest of created/verified (ms).
function txTime(t) {
  const c = t.created_at instanceof Date ? t.created_at.getTime() : 0;
  const v = t.verified_at instanceof Date ? t.verified_at.getTime() : 0;
  return Math.max(c, v);
}

// 00:00:00.000 UTC of the day containing `ms`.
function startOfUtcDay(ms) {
  const d = new Date(ms);
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
}

// Every incremental sync re-checks at least the last 8 days: the cutoff is
// moved back to 8 days ago when the newest cached trade is more recent than
// that. Trades reversed/cancelled after settling (Steam trade protection) then
// drop out, and status/price updates inside the window apply.
const REVERSAL_LOOKBACK_MS = 8 * 24 * 60 * 60 * 1000;

// Newest cached-transaction time for one source (across sales + buys), or null
// when the source has nothing stored yet.
function newestCachedTime(state, source) {
  let max = null;
  for (const arr of [state.allSales, state.allBuys]) {
    for (const t of arr) {
      if (t.source !== source) continue;
      const ms = txTime(t);
      if (ms && (max === null || ms > max)) max = ms;
    }
  }
  return max;
}

// Group a transaction array into { source: [txns] }, restricted to `names`.
function groupBySource(arr, names) {
  const out = {};
  for (const t of arr) {
    if (!names.has(t.source)) continue;
    (out[t.source] ||= []).push(t);
  }
  return out;
}

// Merge a fresh incremental pull over the cached rows for one source. The fresh
// pull re-covers everything from the cutoff forward, so: keep cached rows that
// are strictly older than the cutoff AND weren't re-returned by the fresh pull
// (a page can spill just past the cutoff), then append all fresh rows. Result:
// fresh data wins for anything in the window (status/price updates apply), rows
// that vanished from the window drop out, and the deep history is preserved.
function mergeIncremental(cached, fresh, cutoffMs, trustEmpty = false) {
  // Nothing came back. Some fetchers swallow transient errors and return [] (no
  // throw), so an empty pull is not proof the window is empty — keep the cached
  // rows intact rather than dropping the recent window. The next sync re-covers
  // it (and a real cancellation is cleaned up by Full Resync). Fetchers that
  // throw on every error set `trustEmptyResult`, and for them empty is real.
  if (fresh.length === 0 && !trustEmpty) return cached;
  const freshIds = new Set(fresh.map((t) => t.tx_id));
  const kept = cached.filter(
    (t) => txTime(t) < cutoffMs && !freshIds.has(t.tx_id),
  );
  return [...kept, ...fresh];
}

// Before DMarket P2P was its own source, P2P deals were fetched into "DMarket"
// by a legacy endpoint (now removed). Those rows stay in DMarket's cached
// history, often at $0 and without a float, and now repeat a deal that DMarket
// P2P reports properly. Drop such a DMarket row when it looks like a P2P one
// (legacy "id_id" tx id, a Steam-style asset id, or a $0 price) and a DMarket
// P2P row is the same deal: same side and asset, or same side, item and start
// time within a few minutes. Returns how many rows were dropped.
const P2P_SAME_DEAL_MS = 5 * 60 * 1000;
function dropDmarketP2PDuplicates(state) {
  const p2p = [...state.allSales, ...state.allBuys].filter(
    (t) => t.source === "DMarket P2P",
  );
  if (p2p.length === 0) return 0;

  const assets = new Set();
  const starts = new Map(); // "type|name" -> [ms]
  for (const t of p2p) {
    if (t.asset_id) assets.add(`${t.type}|${t.asset_id}`);
    const key = `${t.type}|${t.item_name}`;
    if (!starts.has(key)) starts.set(key, []);
    starts.get(key).push(t.created_at instanceof Date ? t.created_at.getTime() : 0);
  }

  const looksP2P = (t) =>
    String(t.tx_id).includes("_") ||
    /^\d+:\d+:\d+:\d+$/.test(String(t.asset_id || "")) ||
    !(t.price > 0);
  const sameDeal = (t) => {
    if (t.asset_id && assets.has(`${t.type}|${t.asset_id}`)) return true;
    const ms = t.created_at instanceof Date ? t.created_at.getTime() : NaN;
    const times = starts.get(`${t.type}|${t.item_name}`) || [];
    return times.some((p) => Math.abs(p - ms) <= P2P_SAME_DEAL_MS);
  };
  const isDuplicate = (t) => t.source === "DMarket" && looksP2P(t) && sameDeal(t);

  const before = state.allSales.length + state.allBuys.length;
  state.allSales = state.allSales.filter((t) => !isDuplicate(t));
  state.allBuys = state.allBuys.filter((t) => !isDuplicate(t));
  const dropped = before - state.allSales.length - state.allBuys.length;
  if (dropped) {
    log(`DMarket: removed ${dropped} old P2P row(s) now covered by DMarket P2P`);
  }
  return dropped;
}

export function initFetch(state) {
  const btn = document.getElementById("btn-fetch-all");
  const btnFullResync = document.getElementById("btn-full-resync");
  const progressFill = document.getElementById("progress-fill");
  const progressText = document.getElementById("progress-text");
  const panelReports = document.getElementById("panel-reports");

  // Paint a marketplace pill's status dot (same styling as "Check Sessions"):
  // "connected" = green success, "disconnected" = red failure, "unknown" = gray.
  const setDot = (name, status) => {
    const cardId = `card-${name.toLowerCase().replace(/\s+/g, "")}`;
    const dot = document.getElementById(cardId)?.querySelector(".status-dot");
    if (dot) dot.className = `status-dot status-${status}`;
  };

  const isEnabled = (f) => {
    const toggleId = `toggle-${f.name.toLowerCase().replace(/\s+/g, "")}`;
    const checkbox = document.getElementById(toggleId);
    return checkbox && checkbox.checked;
  };

  const runSync = async () => {
    btn.disabled = true;
    if (btnFullResync) btnFullResync.disabled = true;

    // 1. Selected (checked) marketplaces. Unselected (gray) pills are ignored.
    const enabledFetchers = state.fetchers.filter(isEnabled);

    if (enabledFetchers.length === 0) {
      alert("No marketplaces selected!");
      btn.disabled = false;
      if (btnFullResync) btnFullResync.disabled = false;
      return;
    }

    // 2. Scope: if the previous sync left failed sources, retry ONLY those that
    //    are still selected (partial sync). Otherwise sync everything again.
    const prevFailed =
      state.failedSources instanceof Set ? state.failedSources : new Set();
    const retryOnly = enabledFetchers.filter((f) => prevFailed.has(f.name));
    const isPartial = retryOnly.length > 0;
    const targetFetchers = isPartial ? retryOnly : enabledFetchers;

    // Full Resync (one-shot): re-download complete history for every target,
    // ignoring the incremental cutoff. Used for a clean rebuild / recovery.
    const forceFull = state.forceFullResync === true;
    state.forceFullResync = false;

    const lookbackCutoffMs = startOfUtcDay(
      Date.now() - REVERSAL_LOOKBACK_MS,
    ).getTime();

    // 3. Decide per source whether this is an incremental or a full fetch, and
    //    (for incremental) the cutoff = 00:00 UTC of its newest cached txn.
    //    Computed BEFORE we touch the arrays, since it reads the cached data.
    const plan = {};
    for (const f of targetFetchers) {
      const newest = newestCachedTime(state, f.name);
      const incremental =
        !forceFull &&
        f.supportsIncremental !== false &&
        !prevFailed.has(f.name) &&
        newest !== null;
      let cutoff = incremental ? startOfUtcDay(newest) : null;
      if (cutoff && lookbackCutoffMs < cutoff.getTime()) {
        cutoff = new Date(lookbackCutoffMs);
      }
      plan[f.name] = {
        mode: incremental ? "incremental" : "full",
        cutoff,
      };
    }

    // 4. Snapshot the cached rows for the sources we're about to sync (the
    //    incremental base), then remove those sources from the live arrays.
    //    Sources NOT being synced are kept on a partial run and dropped on a
    //    full run (mirrors the previous "clear all, refetch enabled" behavior).
    const targetNames = new Set(targetFetchers.map((f) => f.name));
    const cachedSales = groupBySource(state.allSales, targetNames);
    const cachedBuys = groupBySource(state.allBuys, targetNames);

    if (!isPartial) {
      state.allSales = [];
      state.allBuys = [];
      state.inventory = [];
    } else {
      state.allSales = state.allSales.filter((t) => !targetNames.has(t.source));
      state.allBuys = state.allBuys.filter((t) => !targetNames.has(t.source));
      state.inventory = (state.inventory || []).filter(
        (t) => !targetNames.has(t.source),
      );
    }

    // Progress setup
    const totalSteps = targetFetchers.length * 2; // Sales + Buys
    let completedSteps = 0;
    const updateProgress = (actionName) => {
      completedSteps++;
      const pct = Math.round((completedSteps / totalSteps) * 100);
      progressFill.style.width = `${pct}%`;
      progressText.textContent = `${pct}% - ${actionName} Done`;
    };

    progressText.textContent = forceFull
      ? "Full resync — re-downloading all history..."
      : isPartial
        ? "Retrying failed sources..."
        : "Syncing (re-checking the last 8 days)...";
    progressFill.style.width = "5%";
    targetFetchers.forEach((f) => setDot(f.name, "unknown")); // reset to idle

    // 5. Fetch each target. A source "fails" if its session check fails or a
    //    data request throws — it gets a red dot and is queued for next retry.
    const newFailed = new Set();

    const promises = targetFetchers.map(async (f) => {
      const { mode, cutoff } = plan[f.name];
      f.sinceCutoff = cutoff; // Date (incremental) or null (full)
      if (typeof f.resetCache === "function") f.resetCache();
      log(`${f.name}: Fetching (${mode})...`);

      let connected = false;
      try {
        connected = await f.checkSession();
      } catch (e) {
        connected = false;
      }
      showSourceHint(f);

      if (!connected) {
        setDot(f.name, "disconnected");
        newFailed.add(f.name);
        // Keep this source's cached data (nothing was refetched).
        state.allSales.push(...(cachedSales[f.name] || []));
        state.allBuys.push(...(cachedBuys[f.name] || []));
        updateProgress(`${f.name} Sales`);
        updateProgress(`${f.name} Buys`);
        return;
      }

      let sawError = false;
      const freshSales = [];
      const freshBuys = [];
      const fetchTask = async (taskName, fetchFn, targetArray) => {
        try {
          const data = await fetchFn();
          if (data) targetArray.push(...data);
        } catch (e) {
          sawError = true;
          log(`${f.name} ${taskName} Error: ${e.message}`);
        } finally {
          updateProgress(`${f.name} ${taskName}`);
        }
      };

      await Promise.all([
        fetchTask("Sales", () => f.getSales(), freshSales),
        fetchTask("Buys", () => f.getBuys(), freshBuys),
      ]);

      // Only sources that list an inventory (currently Steam) define this.
      if (typeof f.getInventory === "function") {
        try {
          const items = await f.getInventory();
          if (items && items.length > 0) state.inventory.push(...items);
        } catch (e) {
          log(`${f.name} Inv Error: ${e.message}`);
        }
      }

      // 6. Fold the fresh rows into state. On an incremental sync we merge them
      //    over the cached history; on a full sync they replace it. If a fetch
      //    errored mid-way the fresh rows may be incomplete, so we keep the
      //    cache intact (when there is one) and let the next sync retry in full.
      //    This matters for sources that are always fetched in full (e.g.
      //    SkinPlace): an error must not replace their history with nothing.
      const hasCache =
        (cachedSales[f.name]?.length || 0) + (cachedBuys[f.name]?.length || 0) > 0;
      if (sawError && hasCache) {
        state.allSales.push(...(cachedSales[f.name] || []));
        state.allBuys.push(...(cachedBuys[f.name] || []));
      } else if (mode === "incremental") {
        const cMs = cutoff.getTime();
        const trustEmpty = f.trustEmptyResult === true;
        state.allSales.push(
          ...mergeIncremental(cachedSales[f.name] || [], freshSales, cMs, trustEmpty),
        );
        state.allBuys.push(
          ...mergeIncremental(cachedBuys[f.name] || [], freshBuys, cMs, trustEmpty),
        );
      } else {
        state.allSales.push(...freshSales);
        state.allBuys.push(...freshBuys);
      }

      if (sawError) {
        setDot(f.name, "disconnected");
        newFailed.add(f.name);
      } else {
        setDot(f.name, "connected");
      }
    });

    await Promise.all(promises);
    state.failedSources = newFailed;
    dropDmarketP2PDuplicates(state);

    // 7. Finish
    progressFill.style.width = "100%";
    const failedCount = newFailed.size;
    const incrementalCount = targetFetchers.filter(
      (f) => plan[f.name].mode === "incremental" && !newFailed.has(f.name),
    ).length;
    progressText.textContent =
      `${forceFull ? "Full resync" : isPartial ? "Retried failed" : "Done"}! ` +
      `Sales: ${state.allSales.length}, Buys: ${state.allBuys.length}` +
      (incrementalCount ? ` · ${incrementalCount} incremental` : "") +
      (failedCount
        ? ` · ${failedCount} failed — next sync retries only these`
        : "");

    state.dataFetched = state.allSales.length > 0 || state.allBuys.length > 0;
    if (state.dataFetched) panelReports.classList.remove("disabled");
    btn.innerHTML = failedCount
      ? "<span>🔁 Retry Failed Sources</span>"
      : "<span>🔄 Sync New Data</span>";
    btn.disabled = false;
    if (btnFullResync) btnFullResync.disabled = false;

    // Persist locally so the data survives closing/reopening the dashboard.
    // Skipped if nothing came back (so a transient failure doesn't wipe cache).
    if (state.allSales.length || state.allBuys.length || state.inventory.length) {
      try {
        await chrome.storage.local.set({
          fetchedData: {
            sales: state.allSales.map(serializeTransaction),
            buys: state.allBuys.map(serializeTransaction),
            inventory: state.inventory,
            savedAt: Date.now(),
          },
        });
      } catch (e) {
        console.warn("[Fetch] Failed to persist data:", e);
      }
    }

    // Table auto-updates after every sync (full or partial).
    btn.dispatchEvent(new Event("fetchComplete"));
  };

  btn.addEventListener("click", runSync);

  // FULL RESYNC — ignore the incremental cutoff and re-download the complete
  // history for every selected market (clean rebuild / recovery). Clears any
  // pending failed-source retry so it targets all enabled sources, not just the
  // failed subset.
  if (btnFullResync) {
    btnFullResync.addEventListener("click", () => {
      if (btn.disabled) return;
      if (
        state.dataFetched &&
        !confirm(
          "Full Resync re-downloads the ENTIRE history for every selected market. " +
            "This is slower than a normal sync. Continue?",
        )
      ) {
        return;
      }
      state.forceFullResync = true;
      state.failedSources = new Set();
      runSync();
    });
  }

  // BALANCE CHECKER
  const btnBalance = document.getElementById("btn-get-balance");
  const balanceDisplay = document.getElementById("total-balance-display");

  // Name on a marketplace's pill, e.g. "CSMoney (Bot)".
  const displayName = (f) => {
    const cardId = `card-${f.name.toLowerCase().replace(/\s+/g, "")}`;
    const label = document.getElementById(cardId)?.querySelector(".pill-name");
    return label?.textContent.trim() || f.name;
  };
  const fmtUsd = (n) => `$ ${n.toFixed(2)}`;

  // Currency rate, looked up once per currency per balance check.
  const rateCache = new Map();
  const getConversionRate = (from, to) => {
    if (from === to) return Promise.resolve(1);
    const key = `${from}->${to}`;
    if (!rateCache.has(key)) {
      rateCache.set(
        key,
        (async () => {
          try {
            const res = await fetch(
              `https://api.frankfurter.dev/v1/latest?base=${from}&symbols=${to}`,
            );
            const data = await res.json();
            return data.rates[to] || 0;
          } catch (e) {
            console.error(`Rate fetch error (${from}->${to}):`, e);
            return 0;
          }
        })(),
      );
    }
    return rateCache.get(key);
  };

  // --- Breakdown tooltip on the total ----------------------------------------
  // Before a check it says which marketplaces are counted; after one it lists
  // each marketplace's balance, with "$0 (Fetching Error)" for failures.
  let lastBreakdown = null; // { rows: [{ name, amount, currency, usd, error }], total }
  const tooltip = document.createElement("div");
  tooltip.className = "balance-tooltip";
  tooltip.setAttribute("role", "tooltip");
  document.body.appendChild(tooltip);

  const el = (cls, text) => {
    const node = document.createElement(cls === "bt-row" ? "div" : "span");
    node.className = cls;
    if (text !== undefined) node.textContent = text;
    return node;
  };
  const block = (cls, text) => {
    const node = document.createElement("div");
    node.className = cls;
    node.textContent = text;
    return node;
  };

  const renderTooltip = () => {
    tooltip.replaceChildren();
    if (!lastBreakdown) {
      const names = state.fetchers
        .filter((f) => f.supportsBalance !== false)
        .map(displayName);
      tooltip.append(
        block("bt-title", "Total wallet"),
        block(
          "bt-line",
          "Adds up your usable and pending balances from these marketplaces (the selected ones):",
        ),
        block("bt-line", names.join(", ")),
        block("bt-note", "Click 💳 Total wallet to check. Details in F12 → Console."),
      );
      return;
    }

    tooltip.append(block("bt-title", "Balance by marketplace"));
    for (const r of lastBreakdown.rows) {
      const row = el("bt-row");
      const amount = el("bt-amount");
      if (r.error) {
        amount.classList.add("bt-error");
        amount.textContent = `$0 (${r.error})`;
      } else {
        amount.textContent = fmtUsd(r.usd);
        if (r.currency !== "USD") {
          amount.append(el("bt-sub", `(${r.amount.toFixed(2)} ${r.currency})`));
        }
      }
      row.append(el("bt-name", r.name), amount);
      tooltip.append(row);
    }
    const total = el("bt-row");
    total.classList.add("bt-total");
    total.append(el("bt-name", "Total"), el("bt-amount", fmtUsd(lastBreakdown.total)));
    tooltip.append(total, block("bt-note", "Details in F12 → Console."));
  };

  const showTooltip = () => {
    renderTooltip();
    tooltip.classList.add("visible");
    const r = balanceDisplay.getBoundingClientRect();
    const tw = tooltip.offsetWidth;
    const th = tooltip.offsetHeight;
    const left = Math.max(8, Math.min(r.left + r.width / 2 - tw / 2, window.innerWidth - tw - 8));
    let top = r.bottom + 8;
    if (top + th > window.innerHeight - 8) top = Math.max(8, r.top - th - 8);
    tooltip.style.left = `${left}px`;
    tooltip.style.top = `${top}px`;
  };
  const hideTooltip = () => tooltip.classList.remove("visible");
  balanceDisplay.addEventListener("mouseenter", showTooltip);
  balanceDisplay.addEventListener("mouseleave", hideTooltip);
  balanceDisplay.addEventListener("focus", showTooltip);
  balanceDisplay.addEventListener("blur", hideTooltip);

  // Balance of one marketplace, converted to USD. Never throws: a failure
  // becomes { error } and counts as $0.
  const balanceOf = async (f) => {
    const row = { name: displayName(f), amount: 0, currency: "USD", usd: 0, error: null };
    setDot(f.name, "unknown");
    let connected = false;
    try {
      connected = await f.checkSession();
    } catch (e) {
      connected = false;
    }
    showSourceHint(f);
    if (!connected) {
      setDot(f.name, "disconnected"); // red: couldn't authenticate
      row.error = "Not logged in";
      console.warn(`[Balance] ${row.name}: not logged in`);
      return row;
    }

    try {
      const result = await f.getBalance();
      if (!result || result.error) throw new Error(result?.error || "No data");
      row.amount = parseFloat(result.amount) || 0;
      row.currency = result.currency || "USD";
      setDot(f.name, "connected"); // green: wallet retrieved
    } catch (e) {
      console.error(`[Balance] ${row.name}: fetching error:`, e);
      setDot(f.name, "disconnected");
      row.error = "Fetching Error";
      return row;
    }

    if (row.currency === "USD" || row.amount <= 0) {
      row.usd = row.currency === "USD" ? row.amount : 0;
      console.log(`[Balance] ${row.name}: ${fmtUsd(row.usd)}`);
      return row;
    }
    const rate = await getConversionRate(row.currency, "USD");
    if (!rate) {
      row.error = "Rate Error";
      console.error(`[Balance] ${row.name}: no ${row.currency}→USD rate for ${row.amount}`);
      return row;
    }
    row.usd = row.amount * rate;
    console.log(
      `[Balance] ${row.name}: ${row.amount} ${row.currency} -> ${fmtUsd(row.usd)} (Rate: ${rate})`,
    );
    return row;
  };

  btnBalance.addEventListener("click", async () => {
    const oldText = btnBalance.textContent;
    const oldDisplay = balanceDisplay.innerHTML;
    btnBalance.disabled = true;
    btnBalance.textContent = "⏳...";
    balanceDisplay.textContent = "…";
    rateCache.clear();

    try {
      const enabledFetchers = state.fetchers.filter(isEnabled);
      if (enabledFetchers.length === 0) {
        alert("Select marketplaces first!");
        balanceDisplay.innerHTML = oldDisplay;
        return;
      }
      // Sources without a wallet balance (Steam, Skinport, ...) are skipped.
      const withBalance = enabledFetchers.filter((f) => f.supportsBalance !== false);
      if (withBalance.length === 0) {
        alert("None of the selected marketplaces has a balance check.");
        balanceDisplay.innerHTML = oldDisplay;
        return;
      }

      const rows = await Promise.all(withBalance.map(balanceOf));
      // Biggest first, failures last.
      rows.sort((a, b) => (!!a.error - !!b.error) || b.usd - a.usd);
      const total = rows.reduce((sum, r) => sum + (r.error ? 0 : r.usd), 0);
      lastBreakdown = { rows, total };

      const failed = rows.filter((r) => r.error).length;
      console.log(
        `[Balance] Total: ${fmtUsd(total)}` +
          (failed ? ` (${failed} marketplace(s) failed, counted as $0)` : ""),
      );
      balanceDisplay.textContent = fmtUsd(total);
      if (failed) {
        const warn = document.createElement("span");
        warn.className = "balance-warn";
        warn.textContent = "!";
        balanceDisplay.append(warn);
      }
    } catch (e) {
      console.error("Balance Check Error:", e);
      balanceDisplay.textContent = "Error";
    } finally {
      btnBalance.disabled = false;
      btnBalance.textContent = oldText;
      if (balanceDisplay.matches(":hover, :focus")) showTooltip();
    }
  });
}
