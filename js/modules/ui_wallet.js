// Total wallet: the balance of every selected market, added up in US dollars.
import { getLatestRate } from "../currency.js";
import { marketOf } from "../markets.js";
import { usd } from "../format.js";
import { $, el, marketIcon } from "./ui_shell.js";
import { announceFailedLogins, checkMarket, isEnabled, setMarketStatus } from "./ui_sidebar.js";

// Balance of one market. Never throws: a failure becomes { error } and counts as $0.
async function balanceOf(fetcher) {
  const row = { market: marketOf(fetcher.name), amount: 0, currency: "USD", usd: 0, error: null };
  if (!(await checkMarket(fetcher))) {
    row.error = "Not logged in";
    return row;
  }
  try {
    const result = await fetcher.getBalance();
    if (!result || result.error) throw new Error(result?.error || "No data");
    row.amount = parseFloat(result.amount) || 0;
    row.currency = result.currency || "USD";
  } catch (e) {
    console.error(`[Balance] ${fetcher.name}:`, e);
    setMarketStatus(fetcher, "error");
    row.error = "Could not be read";
    return row;
  }
  const rate = row.currency === "USD" || row.amount <= 0 ? 1 : await getLatestRate(row.currency, "USD");
  if (!rate) row.error = `No ${row.currency} rate`;
  row.usd = row.amount * rate;
  return row;
}

function render(rows) {
  const list = $("wallet-list");
  if (rows.length === 0) {
    list.replaceChildren(el("p", "muted", "None of the markets that are on has a balance to read."));
    return;
  }
  list.replaceChildren(...rows.map((r) => {
    const amount = el("span", "wallet-amount");
    if (r.error) {
      amount.classList.add("loss");
      amount.textContent = r.error;
    } else {
      if (r.currency !== "USD") {
        amount.append(el("span", "muted", `${r.amount.toFixed(2)} ${r.currency} `));
      }
      amount.append(usd(r.usd));
    }
    return el("div", "wallet-row", marketIcon(r.market), el("span", "", r.market.label), amount);
  }));
}

export function initWallet(state) {
  const button = $("btn-get-balance");
  const refresh = $("btn-refresh-balance");
  let checked = false;

  const check = async () => {
    const fetchers = state.fetchers.filter((f) => isEnabled(f) && f.supportsBalance !== false);
    refresh.disabled = true;
    button.classList.add("busy");
    $("wallet-list").replaceChildren(el("p", "muted", "Reading balances…"));
    try {
      const rows = await Promise.all(fetchers.map(balanceOf));
      // Biggest first, failures last.
      rows.sort((a, b) => !!a.error - !!b.error || b.usd - a.usd);
      const total = rows.reduce((sum, r) => sum + (r.error ? 0 : r.usd), 0);
      const failed = rows.filter((r) => r.error).length;
      render(rows);
      checked = rows.length > 0;
      $("total-balance-display").textContent = checked ? usd(total) : "";
      $("wallet-total").textContent = usd(total);
      $("wallet-note").textContent = failed
        ? `${failed} ${failed === 1 ? "market is" : "markets are"} missing from this total.`
        : "Usable and pending balances, in US dollars.";
      button.classList.toggle("incomplete", failed > 0);
    } finally {
      refresh.disabled = false;
      button.classList.remove("busy");
    }
    announceFailedLogins();
  };

  refresh.addEventListener("click", check);
  button.closest(".menu").addEventListener("menuopen", () => {
    if (!checked && !refresh.disabled) check();
  });
}
