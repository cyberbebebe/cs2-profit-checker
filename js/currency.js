// Exchange rates.
//
//   USD / EUR / CNY / BGN  data/currency_rates.json (daily rates since 2012, shipped
//                          with the extension) + the days after its last date
//   PLN                    National Bank of Poland (NBP), as Polish tax rules need
//   anything else          Frankfurter, or the European Central Bank as a backup
//
// Everything downloaded is saved in chrome.storage.local under "fxCache":
//   "TAIL|USD|CNY,EUR"     { lastDate, rates } - the days after the shipped file
//   "USD|GBP|2024"         one finished year from Frankfurter
//   "NBP|CNY|2024"         one finished year from NBP
//
// A "series" is { "YYYY-MM-DD": { SYM: rate } }, where 1 base = rate SYM.
// Weekends and holidays have no entry: getRateFromMap uses the last day before.

const FX_STORE_KEY = "fxCache";
const TAIL_KEY = "TAIL|USD|CNY,EUR";
const BAKED_FILE = new URL("../data/currency_rates.json", import.meta.url);
const BAKED_CURRENCIES = new Set(["USD", "EUR", "CNY"]);
const EUR_TO_BGN = 1.95583; // fixed by law
const CHUNK_PARALLEL = 3;
const REQUEST_TIMEOUT_MS = 15000;

const today = () => new Date().toISOString().slice(0, 10);

// --- Storage -----------------------------------------------------------------

let storePromise = null;

function loadStore() {
  storePromise ||= chrome.storage.local
    .get(FX_STORE_KEY)
    .then((got) => got[FX_STORE_KEY] || {})
    .catch(() => ({}));
  return storePromise;
}

async function saveStore(store) {
  try {
    await chrome.storage.local.set({ [FX_STORE_KEY]: store });
  } catch (e) {
    /* storage unavailable: the in-memory copy still works this session */
  }
}

// --- Sources -----------------------------------------------------------------

async function fetchOk(url, ms = REQUEST_TIMEOUT_MS) {
  const resp = await fetch(url, { signal: AbortSignal.timeout(ms) });
  if (!resp.ok) throw new Error(`status ${resp.status}`);
  return resp;
}

async function fetchFrankfurter(base, symbols, start, end) {
  const resp = await fetchOk(
    `https://api.frankfurter.dev/v1/${start}..${end}?base=${base}&symbols=${symbols.join(",")}`,
  );
  const data = await resp.json();
  if (!data?.rates) throw new Error("no rates in the response");
  return data.rates;
}

// ECB daily reference rates are units of a currency per 1 EUR.
async function fetchEcb(base, symbols, start, end) {
  const curs = [...new Set([base, ...symbols])].filter((c) => c !== "EUR");
  const resp = await fetchOk(
    `https://data-api.ecb.europa.eu/service/data/EXR/D.${curs.join("+")}.EUR.SP00.A` +
      `?startPeriod=${start}&endPeriod=${end}&format=csvdata`,
    30000,
  );
  const lines = (await resp.text()).trim().split(/\r?\n/);
  const head = (lines.shift() || "").split(",");
  const [iCur, iDate, iVal] = ["CURRENCY", "TIME_PERIOD", "OBS_VALUE"].map((h) => head.indexOf(h));
  if (iCur < 0 || iDate < 0 || iVal < 0) throw new Error("unexpected response");

  const perEur = {}; // date -> { CUR: units per 1 EUR }
  for (const line of lines) {
    const cols = line.split(",");
    const value = parseFloat(cols[iVal]);
    if (Number.isFinite(value)) (perEur[cols[iDate]] ||= { EUR: 1 })[cols[iCur]] = value;
  }

  const series = {};
  for (const [date, rates] of Object.entries(perEur)) {
    if (!rates[base]) continue;
    series[date] = {};
    for (const sym of symbols) if (rates[sym]) series[date][sym] = rates[sym] / rates[base];
  }
  return series;
}

// NBP table A: PLN per 1 unit of the currency. One request may span 367 days.
async function fetchNbp(currency, start, end) {
  const resp = await fetchOk(
    `https://api.nbp.pl/api/exchangerates/rates/a/${currency}/${start}/${end}/?format=json`,
  );
  const series = {};
  for (const r of (await resp.json()).rates || []) series[r.effectiveDate] = { PLN: r.mid };
  return series;
}

// Runs the attempts in order until one works. Returns {} when none does.
async function firstWorking(label, attempts) {
  for (const attempt of attempts) {
    try {
      return await attempt();
    } catch (e) {
      console.warn(`[Currency] ${label} failed:`, e.message);
    }
  }
  console.error(`[Currency] ${label}: no source answered.`);
  return {};
}

function downloadSeries(base, symbols, start, end) {
  const frankfurter = () => fetchFrankfurter(base, symbols, start, end);
  const ecb = () => fetchEcb(base, symbols, start, end);
  return firstWorking(`${base} rates ${start}..${end}`, [frankfurter, frankfurter, ecb]);
}

// --- USD / EUR / CNY: shipped file + newer days ------------------------------

let usdSeries = null; // promise of the shipped and saved days, 1 USD = rate CNY / EUR
let tailCheck = null; // { day, promise } of the last look for newer days

async function loadUsdSeries() {
  const [baked, store] = await Promise.all([
    fetch(BAKED_FILE).then((r) => r.json()),
    loadStore(),
  ]);
  const series = { ...baked.rates };
  let lastDate = baked.end_date;
  const tail = store[TAIL_KEY];
  if (tail?.lastDate > lastDate) {
    Object.assign(series, tail.rates);
    lastDate = tail.lastDate;
  }
  return { series, lastDate, bakedUntil: baked.end_date };
}

// Downloads the days after the last known one and saves them. The last known
// day is requested again, so a working source always has something to answer.
async function downloadTail(known, day) {
  const rates = await downloadSeries("USD", ["CNY", "EUR"], known.lastDate, day);
  const newDates = Object.keys(rates).filter((date) => date > known.lastDate).sort();
  if (newDates.length === 0) return;

  for (const date of newDates) known.series[date] = rates[date];
  known.lastDate = newDates.at(-1);

  const store = await loadStore();
  const tailRates = {};
  for (const date in known.series) {
    if (date > known.bakedUntil) tailRates[date] = known.series[date];
  }
  store[TAIL_KEY] = { lastDate: known.lastDate, rates: tailRates };
  await saveStore(store);
}

// Every known day up to `end`. Newer days are looked up once a day per open tab.
async function getUsdSeries(end) {
  usdSeries ||= loadUsdSeries();
  usdSeries.catch(() => (usdSeries = null)); // file not read: try again next time
  const known = await usdSeries;

  const day = today();
  const neededUntil = end < day ? end : day;
  if (neededUntil > known.lastDate) {
    if (tailCheck?.day !== day) tailCheck = { day, promise: downloadTail(known, day) };
    await tailCheck.promise;
  }
  return known.series;
}

// The same days seen from another base currency.
async function getBakedSeries(base, symbols, end) {
  const usd = await getUsdSeries(end);
  if (base === "USD") return usd;

  // ECB publishes its rates per 1 EUR with 4 decimals: rounding restores them.
  const cross = base === "EUR" ? (n) => Math.round(n * 1e4) / 1e4 : (n) => n;
  const series = {};
  for (const [date, rates] of Object.entries(usd)) {
    if (!rates[base]) continue;
    series[date] = {};
    for (const sym of symbols) {
      const perUsd = sym === "USD" ? 1 : rates[sym];
      if (perUsd) series[date][sym] = cross(perUsd / rates[base]);
    }
  }
  return series;
}

// --- Other currencies: one request per calendar year -------------------------

const memYears = new Map(); // store key -> series of that year

// Finished years never change, so they are saved for good. The current year is
// kept only until the dashboard closes. `download(start, end)` gets one year.
async function getYearlySeries(keyPrefix, start, end, download) {
  const store = await loadStore();
  const day = today();
  const thisYear = Number(day.slice(0, 4));
  const lastYear = Math.min(Number(end.slice(0, 4)), thisYear);
  const result = {};
  const missing = [];

  for (let year = Number(start.slice(0, 4)); year <= lastYear; year++) {
    const key = `${keyPrefix}|${year}`;
    const saved = memYears.get(key) || (year < thisYear && store[key]);
    if (saved) Object.assign(result, saved);
    else missing.push({ key, year });
  }

  let storeChanged = false;
  for (let i = 0; i < missing.length; i += CHUNK_PARALLEL) {
    const batch = missing.slice(i, i + CHUNK_PARALLEL);
    await Promise.all(
      batch.map(async ({ key, year }) => {
        const series = await download(`${year}-01-01`, year === thisYear ? day : `${year}-12-31`);
        if (Object.keys(series).length === 0) return; // failed: try again next time
        Object.assign(result, series);
        memYears.set(key, series);
        if (year < thisYear) {
          store[key] = series;
          storeChanged = true;
        }
      }),
    );
  }
  if (storeChanged) await saveStore(store);
  return result;
}

export function fetchSeries(base, symbols, start, end) {
  if ([base, ...symbols].every((c) => BAKED_CURRENCIES.has(c))) {
    return getBakedSeries(base, symbols, end);
  }
  const prefix = `${base}|${[...symbols].sort().join(",")}`;
  return getYearlySeries(prefix, start, end, (s, e) => downloadSeries(base, symbols, s, e));
}

function fetchNbpSeries(currency, start, end) {
  return getYearlySeries(`NBP|${currency}`, start, end, (s, e) => {
    const nbp = () => fetchNbp(currency, s, e);
    return firstWorking(`NBP ${currency} ${s}..${e}`, [nbp, nbp]);
  });
}

// --- Public API --------------------------------------------------------------

// Daily rates from each used currency into the target one:
// { CUR: { "YYYY-MM-DD": rate } }, where 1 CUR = rate target.
export async function getBulkRatesMap(usedCurrencies, target, start, end) {
  const maps = {};
  const used = usedCurrencies.filter((c) => c !== target);
  if (used.length === 0) return maps;

  try {
    if (target === "PLN") {
      for (const cur of used) {
        maps[cur] = {};
        const series = await fetchNbpSeries(cur, start, end);
        for (const date in series) maps[cur][date] = series[date].PLN;
      }
      return maps;
    }

    // The lev has no market rate of its own, it is tied to the euro.
    const base = target === "BGN" ? "EUR" : target;
    const perBase = target === "BGN" ? EUR_TO_BGN : 1;

    const symbols = used.filter((c) => c !== base);
    if (symbols.length > 0) {
      const series = await fetchSeries(base, symbols, start, end);
      for (const sym of symbols) {
        const map = (maps[sym] = {});
        for (const date in series) {
          const rate = series[date][sym];
          if (rate) map[date] = (1 / rate) * perBase;
        }
      }
    }

    if (target === "BGN" && used.includes("EUR")) {
      maps.EUR = {};
      for (let t = Date.parse(start); t <= Date.parse(end); t += 86400000) {
        maps.EUR[new Date(t).toISOString().slice(0, 10)] = EUR_TO_BGN;
      }
    }
  } catch (e) {
    console.error("[Currency] Could not load rates:", e);
  }
  return maps;
}

// The rate for a day, or for the last day before it that has one (up to a week
// back, for weekends and holidays). 0 when there is none.
export function getRateFromMap(dateObj, map) {
  if (!dateObj || !map) return 0;
  const day = new Date(dateObj);
  for (let i = 0; i <= 7; i++) {
    const mm = String(day.getMonth() + 1).padStart(2, "0");
    const dd = String(day.getDate()).padStart(2, "0");
    const rate = map[`${day.getFullYear()}-${mm}-${dd}`];
    if (rate) return rate;
    day.setDate(day.getDate() - 1);
  }
  return 0;
}

const latestRates = new Map(); // "USD|GBP|2026-12-22" -> rate, until the dashboard closes

// The newest rate, for balances and the display currency: 1 `from` = result `to`.
// 0 when unknown.
export async function getLatestRate(from, to) {
  if (from === to) return 1;
  if (from === "BGN") return (await getLatestRate("EUR", to)) / EUR_TO_BGN;
  if (to === "BGN") return (await getLatestRate(from, "EUR")) * EUR_TO_BGN;
  try {
    if (BAKED_CURRENCIES.has(from) && BAKED_CURRENCIES.has(to)) {
      const series = await getBakedSeries(from, [to], today());
      const lastDate = Object.keys(series).reduce((a, b) => (a > b ? a : b));
      return series[lastDate][to] || 0;
    }
    const key = `${from}|${to}|${today()}`;
    if (!latestRates.has(key)) {
      // The last ten days, as weekends and holidays have no rates.
      const start = new Date(Date.now() - 10 * 86400000).toISOString().slice(0, 10);
      const series = await downloadSeries(from, [to], start, today());
      const lastDate = Object.keys(series).sort().at(-1);
      if (!lastDate) return 0;
      latestRates.set(key, series[lastDate][to] || 0);
    }
    return latestRates.get(key);
  } catch (e) {
    console.error(`[Currency] No ${from} to ${to} rate:`, e.message);
    return 0;
  }
}

export async function getAvailableCurrencies() {
  const always = {
    USD: "US Dollar",
    EUR: "Euro",
    PLN: "Polish Zloty",
    BGN: "Bulgarian Lev",
  };
  try {
    const resp = await fetchOk("https://api.frankfurter.dev/v1/currencies");
    return { ...(await resp.json()), ...always };
  } catch (e) {
    console.error("[Currency] Could not load the currency list:", e.message);
    return always;
  }
}
