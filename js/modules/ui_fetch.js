import { log, serializeTransaction } from "../utils.js";
import { applyPriceRules, needsGross } from "../price_rules.js";
import { invalidateLedger } from "./ledger.js";
import { announceFailedLogins, checkMarket, isEnabled, setMarketStatus } from "./ui_sidebar.js";
import { $, toast } from "./ui_shell.js";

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

// See BaseFetcher.historyVersion: a source whose saved history predates a fix
// is fetched in full once.
const historyVersionKey = (f) => `historyVersion_${f.name}`;
function needsHistoryRefetch(f) {
  try {
    const saved = localStorage.getItem(historyVersionKey(f)) || "1";
    return saved !== String(f.historyVersion || 1);
  } catch (e) {
    return false;
  }
}
function rememberHistoryVersion(f) {
  try {
    localStorage.setItem(historyVersionKey(f), String(f.historyVersion || 1));
  } catch (e) {}
}

// Trades saved by an older version without the market's own price can only get
// it from a full download. This looks at the trades, not at a remembered version,
// so it also works for an old session file loaded after a sync.
const missesGross = (state, source) =>
  [state.allSales, state.allBuys].some((list) =>
    list.some((t) => t.source === source && needsGross(t)),
  );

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

// Progress under the top bar: a thin line plus one line of text next to the
// Sync button. Outside a sync the text says how old the saved data is.
function showProgress(percent, text) {
  $("progress").hidden = false;
  $("progress-fill").style.width = `${percent}%`;
  if (text) $("sync-status").textContent = text;
}

// `onDone` runs after every sync, with state.allSales/allBuys updated.
export function initFetch(state, onDone) {
  const btn = $("btn-fetch-all");
  const btnFullResync = $("btn-full-resync");
  const setBusy = (busy) => {
    btn.disabled = busy;
    btn.classList.toggle("busy", busy);
    btnFullResync.disabled = busy;
  };

  const runSync = async () => {
    // 1. Selected (checked) marketplaces. Unselected (gray) pills are ignored.
    const enabledFetchers = state.fetchers.filter(isEnabled);

    if (enabledFetchers.length === 0) {
      toast("Turn on at least one market first.");
      return;
    }
    setBusy(true);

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
        !needsHistoryRefetch(f) &&
        !missesGross(state, f.name) &&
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
    //    Sources NOT being synced keep their saved rows, so switching a market
    //    off doesn't delete its history. Only a Full Resync starts from nothing.
    const targetNames = new Set(targetFetchers.map((f) => f.name));
    const cachedSales = groupBySource(state.allSales, targetNames);
    const cachedBuys = groupBySource(state.allBuys, targetNames);

    if (forceFull) {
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
      showProgress(pct, `${pct}% · ${actionName} done`);
    };

    showProgress(5, forceFull
      ? "Downloading the full history…"
      : isPartial
        ? "Retrying failed markets…"
        : "Syncing the last 8 days…");

    // 5. Fetch each target. A source "fails" if its session check fails or a
    //    data request throws — it is marked in the sidebar and queued for next retry.
    const newFailed = new Set();

    const promises = targetFetchers.map(async (f) => {
      const { mode, cutoff } = plan[f.name];
      f.sinceCutoff = cutoff; // Date (incremental) or null (full)
      if (typeof f.resetCache === "function") f.resetCache();
      log(`${f.name}: Fetching (${mode})...`);

      if (!(await checkMarket(f))) {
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
        setMarketStatus(f, "error");
        newFailed.add(f.name);
      } else {
        setMarketStatus(f, "ok");
        rememberHistoryVersion(f);
      }
    });

    await Promise.all(promises);
    state.failedSources = newFailed;
    dropDmarketP2PDuplicates(state);

    // 7. Finish
    applyPriceRules(state);
    invalidateLedger(state);
    const failedCount = newFailed.size;
    state.dataFetched = state.allSales.length > 0 || state.allBuys.length > 0;
    if (failedCount < targetFetchers.length) state.savedAt = Date.now();
    $("progress").hidden = true;
    btn.querySelector(".label").textContent = failedCount ? `Retry ${failedCount} failed` : "Sync";
    btn.title = failedCount ? `Retries only: ${[...newFailed].join(", ")}` : "";
    setBusy(false);

    // Persist locally so the data survives closing/reopening the dashboard.
    // Skipped if nothing came back (so a transient failure doesn't wipe cache).
    if (state.allSales.length || state.allBuys.length || state.inventory.length) {
      try {
        await chrome.storage.local.set({
          fetchedData: {
            sales: state.allSales.map(serializeTransaction),
            buys: state.allBuys.map(serializeTransaction),
            inventory: state.inventory,
            savedAt: state.savedAt,
          },
        });
      } catch (e) {
        console.warn("[Fetch] Failed to persist data:", e);
      }
    }

    announceFailedLogins();
    onDone();
  };

  btn.addEventListener("click", runSync);

  // FULL RESYNC — ignore the incremental cutoff and re-download the complete
  // history for every selected market (clean rebuild / recovery). Clears any
  // pending failed-source retry so it targets all enabled sources, not just the
  // failed subset.
  btnFullResync.addEventListener("click", () => {
    if (
      state.dataFetched &&
      !confirm(
        "Full resync downloads the whole history of every market that is on. " +
          "It is slower than a normal sync, and saved trades of markets that " +
          "are off are removed. Continue?",
      )
    ) {
      return;
    }
    state.forceFullResync = true;
    state.failedSources = new Set();
    runSync();
  });
}
