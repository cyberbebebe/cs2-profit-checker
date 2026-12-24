// cs.money answers 429 (Too Many Requests) to bursts, even two history lists
// paging side by side. So every cs.money call from CSMoney (P2P) and
// CSMoney (Bot), session checks included, goes through one queue:
//   - one request at a time,
//   - each starts at least `gapMs` after the previous one started. That is 0.5s:
//     146 requests in a row at this pace got no 429 (December 2026). After a 429
//     it is 1.5s, then doubled after every further one, up to 10s, for as long
//     as the dashboard is open,
//   - a 429 pauses the WHOLE queue (Retry-After, or 5s, 10s, 20s, 40s) and
//     the request is tried again; after MAX_TRIES it gives up with
//     RateLimitError so the sync marks CSMoney failed and keeps its cache.
// A retried 429 still shows in DevTools as a red request; it is handled.

const MIN_GAP_MS = 500;
const SAFE_GAP_MS = 1500; // the least after a 429
const MAX_GAP_MS = 10000;
const MAX_TRIES = 5;
const REQUEST_TIMEOUT_MS = 45000;

let queue = Promise.resolve();
let nextStartAt = 0; // earliest time the next request may start (ms)
let gapMs = MIN_GAP_MS;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Run `task` when its turn comes, alone, and not before nextStartAt.
function schedule(task) {
  const run = queue.then(async () => {
    const wait = nextStartAt - Date.now();
    if (wait > 0) await sleep(wait);
    nextStartAt = Date.now() + gapMs;
    return task();
  });
  queue = run.catch(() => {}); // one failed request must not block the rest
  return run;
}

// Raised when cs.money keeps answering 429 after every retry.
export class RateLimitError extends Error {
  constructor(message) {
    super(message);
    this.name = "RateLimitError";
  }
}

// Queued cs.money request with the site's cookies; returns the Response.
export async function csmoneyRequest(url, options = {}, name = "CSMoney") {
  for (let attempt = 1; ; attempt++) {
    // A request that hangs would hold up every cs.money call behind it, so
    // each one gives up after REQUEST_TIMEOUT_MS (the sync then marks it failed).
    const resp = await schedule(async () => {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), REQUEST_TIMEOUT_MS);
      try {
        return await fetch(url, { method: "GET", credentials: "include", ...options, signal: ctrl.signal });
      } catch (e) {
        if (e.name === "AbortError") throw new Error(`cs.money did not answer within ${REQUEST_TIMEOUT_MS / 1000}s`);
        throw e;
      } finally {
        clearTimeout(timer);
      }
    });
    if (resp.status !== 429) return resp;

    if (attempt >= MAX_TRIES) {
      throw new RateLimitError(
        `Status 429: cs.money still rate-limiting after ${attempt} tries`,
      );
    }
    const retryAfter = parseFloat(resp.headers.get("Retry-After"));
    const pauseMs =
      Number.isFinite(retryAfter) && retryAfter > 0
        ? retryAfter * 1000
        : 5000 * 2 ** (attempt - 1);
    // Pause everyone, not just this request, and space requests further apart.
    nextStartAt = Math.max(nextStartAt, Date.now() + pauseMs);
    gapMs = Math.min(Math.max(gapMs * 2, SAFE_GAP_MS), MAX_GAP_MS);
    console.warn(
      `[${name}] 429 from cs.money: pausing all cs.money requests ${pauseMs / 1000}s, ` +
        `then retrying (${attempt}/${MAX_TRIES - 1}); gap now ${gapMs / 1000}s`,
    );
  }
}

// Queued GET that returns the JSON body; throws on any non-OK status.
export async function csmoneyGet(url, name = "CSMoney") {
  const resp = await csmoneyRequest(url, {}, name);
  if (!resp.ok) throw new Error(`Status ${resp.status}`);
  return await resp.json();
}
