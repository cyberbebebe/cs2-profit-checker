// cs.money answers 429 (Too Many Requests) to bursts, even two history lists
// paging side by side. So every cs.money call from CSMoney (P2P) and
// CSMoney (Bot), session checks included, goes through one queue:
//   - one request at a time,
//   - each starts at least `gapMs` after the previous one started (2.5s, and
//     doubled after every 429, up to 10s, for as long as the dashboard is open),
//   - a 429 pauses the WHOLE queue (Retry-After, or 5s, 10s, 20s, 40s) and
//     the request is tried again; after MAX_TRIES it gives up with
//     RateLimitError so the sync marks CSMoney failed and keeps its cache.
// A retried 429 still shows in DevTools as a red request; it is handled.

const MIN_GAP_MS = 2500;
const MAX_GAP_MS = 10000;
const MAX_TRIES = 5;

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
    const resp = await schedule(() =>
      fetch(url, { method: "GET", credentials: "include", ...options }),
    );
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
    gapMs = Math.min(gapMs * 2, MAX_GAP_MS);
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
