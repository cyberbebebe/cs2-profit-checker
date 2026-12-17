import { log } from "./utils.js";

const ratesCache = {};

// --- Time series with chunking, timeout and a backup source ------------------
// fetchSeries(base, symbols, start, end) -> { "YYYY-MM-DD": { SYM: rate } },
// where 1 `base` = rate `SYM` (Frankfurter's shape).
//
// Frankfurter returns 10+ years in one request, but a slow answer can run past
// Chrome's fetch timeout. So the range is split into chunks of at most a year,
// fetched a few at a time, each with its own timeout and one retry. A chunk
// that still fails comes from the European Central Bank instead (Frankfurter's
// own data source), converted through EUR.

const CHUNK_DAYS = 366;
const CHUNK_PARALLEL = 3;
const REQUEST_TIMEOUT_MS = 20000;

async function fetchWithTimeout(url, ms = REQUEST_TIMEOUT_MS) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), ms);
  try {
    return await fetch(url, { signal: ctrl.signal });
  } finally {
    clearTimeout(timer);
  }
}

function splitRange(startStr, endStr) {
  const chunks = [];
  let cur = new Date(startStr + "T00:00:00Z");
  const end = new Date(endStr + "T00:00:00Z");
  while (cur <= end) {
    const chunkEnd = new Date(cur.getTime() + (CHUNK_DAYS - 1) * 86400000);
    const e = chunkEnd < end ? chunkEnd : end;
    chunks.push([cur.toISOString().slice(0, 10), e.toISOString().slice(0, 10)]);
    cur = new Date(e.getTime() + 86400000);
  }
  return chunks;
}

async function frankfurterChunk(base, symbols, s, e) {
  const url = `https://api.frankfurter.dev/v1/${s}..${e}?base=${base}&symbols=${symbols.join(",")}`;
  const resp = await fetchWithTimeout(url);
  if (!resp.ok) throw new Error(`Frankfurter status ${resp.status}`);
  const data = await resp.json();
  if (!data || typeof data.rates !== "object") throw new Error("Frankfurter: no rates");
  return data.rates;
}

// ECB daily reference rates: units of a currency per 1 EUR.
async function ecbChunk(base, symbols, s, e) {
  const curs = [...new Set([base, ...symbols])].filter((c) => c !== "EUR");
  const url =
    `https://data-api.ecb.europa.eu/service/data/EXR/D.${curs.join("+")}.EUR.SP00.A` +
    `?startPeriod=${s}&endPeriod=${e}&format=csvdata`;
  const resp = await fetchWithTimeout(url, 30000);
  if (!resp.ok) throw new Error(`ECB status ${resp.status}`);
  const lines = (await resp.text()).trim().split(/\r?\n/);
  const head = (lines.shift() || "").split(",");
  const iCur = head.indexOf("CURRENCY");
  const iDate = head.indexOf("TIME_PERIOD");
  const iVal = head.indexOf("OBS_VALUE");
  if (iCur < 0 || iDate < 0 || iVal < 0) throw new Error("ECB: unexpected response");

  const perEur = {}; // date -> { CUR: per 1 EUR }
  for (const line of lines) {
    const cols = line.split(",");
    const v = parseFloat(cols[iVal]);
    if (!Number.isFinite(v)) continue;
    (perEur[cols[iDate]] ||= { EUR: 1 })[cols[iCur]] = v;
  }
  const out = {};
  for (const [date, r] of Object.entries(perEur)) {
    if (!r[base]) continue;
    const row = {};
    for (const sym of symbols) if (r[sym]) row[sym] = r[sym] / r[base];
    out[date] = row;
  }
  return out;
}

async function fetchChunk(base, symbols, s, e) {
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      return await frankfurterChunk(base, symbols, s, e);
    } catch (err) {
      console.warn(`[Currency] Frankfurter ${s}..${e} failed (try ${attempt}/2):`, err.message);
    }
  }
  try {
    const rates = await ecbChunk(base, symbols, s, e);
    log(`[Currency] Used ECB backup for ${s}..${e}`);
    return rates;
  } catch (err) {
    console.error(`[Currency] ECB backup ${s}..${e} failed too:`, err.message);
    return {};
  }
}

export async function fetchSeries(base, symbols, startStr, endStr) {
  const chunks = splitRange(startStr, endStr);
  const result = {};
  for (let i = 0; i < chunks.length; i += CHUNK_PARALLEL) {
    const parts = await Promise.all(
      chunks.slice(i, i + CHUNK_PARALLEL).map(([s, e]) => fetchChunk(base, symbols, s, e)),
    );
    for (const p of parts) Object.assign(result, p);
  }
  return result;
}

export async function getBulkRatesMap(
  usedCurrenciesArray,
  targetCurrency,
  startStr,
  endStr,
) {
  const targetMaps = {};
  const curs = usedCurrenciesArray.filter((c) => c !== targetCurrency);

  if (curs.length === 0) return targetMaps;

  // 1. NBP
  if (targetCurrency === "PLN") {
    for (const cur of curs) {
      targetMaps[cur] = await getRatesMap(cur, "PLN", startStr, endStr);
    }
    return targetMaps;
  }

  // 2. FRANKFURTER API (BULK)
  let baseCur = targetCurrency;
  let bgnMultiplier = 1;

  if (targetCurrency === "BGN") {
    baseCur = "EUR";
    bgnMultiplier = 1.95583;
  }

  const symbols = curs.filter((c) => c !== baseCur);

  try {
    if (symbols.length > 0) {
      log(
        `[Currency] Fetching BULK from ${baseCur} for symbols: ${symbols.join(",")}`,
      );
      const series = await fetchSeries(baseCur, symbols, startStr, endStr);
      symbols.forEach((c) => (targetMaps[c] = {}));
      for (const [date, rates] of Object.entries(series)) {
        symbols.forEach((c) => {
          if (rates[c]) {
            targetMaps[c][date] = (1 / rates[c]) * bgnMultiplier;
          }
        });
      }
      if (Object.keys(series).length === 0) {
        console.warn("[Currency Bulk] No rates from Frankfurter or the ECB backup.");
      }
    }

    if (targetCurrency === "BGN" && curs.includes("EUR")) {
      targetMaps["EUR"] = {};
      let tempDate = new Date(startStr);
      const endObj = new Date(endStr);
      while (tempDate <= endObj) {
        const dStr = tempDate.toISOString().split("T")[0];
        targetMaps["EUR"][dStr] = 1.95583;
        tempDate.setDate(tempDate.getDate() + 1);
      }
    }
  } catch (e) {
    console.error("[Currency Bulk] Error:", e);
  }

  return targetMaps;
}

export async function getRatesMap(from, to, startDateStr, endDateStr) {
  if (from === to) return {};

  const cacheKey = `${from}_${to}_${startDateStr}_${endDateStr}`;
  if (ratesCache[cacheKey]) return ratesCache[cacheKey];

  const start = new Date(startDateStr);
  const end = new Date(endDateStr);
  const diffTime = Math.abs(end - start);
  const diffDays = Math.ceil(diffTime / (1000 * 60 * 60 * 24));

  const isNBP = to === "PLN" && from !== "PLN";

  if (diffDays > 365 && isNBP) {
    log(
      `Period ${diffDays} days is too long for NBP API. Splitting request...`,
    );
    let mergedMap = {};
    let currentStart = new Date(start);
    const chunks = [];

    while (currentStart < end) {
      let currentEnd = new Date(currentStart);
      currentEnd.setFullYear(currentStart.getFullYear() + 1);
      if (currentEnd > end) currentEnd = new Date(end);

      const sStr = currentStart.toISOString().split("T")[0];
      const eStr = currentEnd.toISOString().split("T")[0];
      chunks.push({ sStr, eStr });

      currentStart = new Date(currentEnd);
      currentStart.setDate(currentStart.getDate() + 1);
    }

    for (const chunk of chunks) {
      const map = await fetchRatesInternal(from, to, chunk.sStr, chunk.eStr);
      Object.assign(mergedMap, map);
      await new Promise((resolve) => setTimeout(resolve, 300));
    }
    ratesCache[cacheKey] = mergedMap;
    return mergedMap;
  }

  const result = await fetchRatesInternal(from, to, startDateStr, endDateStr);
  ratesCache[cacheKey] = result;
  return result;
}

async function fetchRatesInternal(from, to, startStr, endStr) {
  const map = {};
  try {
    let url = "";
    if (to === "PLN" && from !== "PLN") {
      url = `https://api.nbp.pl/api/exchangerates/rates/a/${from}/${startStr}/${endStr}/?format=json`;
    } else {
      let queryTo = to;
      let isBGN = false;
      if (to === "BGN" && from !== "EUR") {
        queryTo = "EUR";
        isBGN = true;
      }
      const series = await fetchSeries(from, [queryTo], startStr, endStr);
      for (const [date, rates] of Object.entries(series)) {
        if (rates[queryTo]) map[date] = rates[queryTo];
      }

      if (isBGN) {
        for (const date in map) {
          map[date] = map[date] * 1.95583;
        }
      }
      return map;
    }

    // NBP Fetching
    const resp = await fetch(url);
    if (resp.ok) {
      const data = await resp.json();
      if (data.rates && Array.isArray(data.rates)) {
        data.rates.forEach((r) => (map[r.effectiveDate] = r.mid));
      }
    }
  } catch (e) {
    console.error(`[Currency] Error fetching ${from}->${to}:`, e);
  }
  return map;
}

export function getRateFromMap(dateObj, map) {
  if (!dateObj || !map) return 0;
  const yyyy = dateObj.getFullYear();
  const mm = String(dateObj.getMonth() + 1).padStart(2, "0");
  const dd = String(dateObj.getDate()).padStart(2, "0");
  const key = `${yyyy}-${mm}-${dd}`;

  if (map[key]) return map[key];

  const tempDate = new Date(dateObj);
  for (let i = 0; i < 7; i++) {
    tempDate.setDate(tempDate.getDate() - 1);
    const k = tempDate.toISOString().split("T")[0];
    if (map[k]) return map[k];
  }
  return 0;
}

export async function getAvailableCurrencies() {
  try {
    const resp = await fetch("https://api.frankfurter.dev/v1/currencies");
    if (!resp.ok) throw new Error("Failed to fetch currencies list");

    const data = await resp.json();
    data["USD"] = "US Dollar";
    data["EUR"] = "Euro";
    data["PLN"] = "Polish Zloty";
    data["BGN"] = "Bulgarian Lev";

    return data;
  } catch (e) {
    console.error("[Currency] Could not load dynamic currencies", e);
    return {
      USD: "US Dollar",
      EUR: "Euro",
      PLN: "Polish Zloty",
      BGN: "Bulgarian Lev",
    };
  }
}
