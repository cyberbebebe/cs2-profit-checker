// The marketplace list: on/off switches, login status, saved row counts, and
// the notice that opens every market that needs a login.
import { MARKETS, MARKET_GROUPS, loginUrls, marketId } from "../markets.js";
import { marketRules } from "../price_rules.js";
import settings, { saveSettings } from "../settings.js";
import { openRules } from "./ui_rules.js";
import { $, el, icon, marketIcon, toast } from "./ui_shell.js";

const items = new Map(); // market id -> { market, root, toggle, count, sales, buys, status, hint }
const groups = []; // { box, items }

const STATUS_TEXT = {
  idle: "Not checked yet",
  checking: "Checking…",
  ok: "Logged in",
  login: "Not logged in",
  error: "The last sync failed; the next one retries it",
};

export const isEnabled = (fetcher) => items.get(marketId(fetcher.name))?.toggle.checked === true;

// status: idle | checking | ok | login | error
export function setMarketStatus(fetcher, status) {
  const item = items.get(marketId(fetcher.name));
  if (!item) return;
  item.status = status;
  item.hint = status === "login" ? fetcher.sessionHint || null : null;
  item.root.dataset.status = status;
  showHint(item);
  renderLoginNotice();
}

// Runs the fetcher's own login check and shows the result.
export async function checkMarket(fetcher) {
  setMarketStatus(fetcher, "checking");
  let connected = false;
  try {
    connected = (await fetcher.checkSession()) === true;
  } catch (e) {
    console.warn(`[Session] ${fetcher.name}:`, e);
  }
  setMarketStatus(fetcher, connected ? "ok" : "login");
  return connected;
}

const number = (n) => n.toLocaleString("en-US");
const total = (item) => item.sales + item.buys;

// One CSMoney Bot trade swaps many skins, and each skin is saved as a row, so its
// trades are counted instead. A row's tx id is "<trade id>-<asset id>".
const COUNTS_TRADES = "CSMoneyBot";
const tradeId = (t) => t.tx_id.slice(0, t.tx_id.lastIndexOf("-"));
const shownCount = (item) => item.trades?.size ?? total(item);

// The text shown when the pointer rests on a market.
function showHint(item) {
  const { market, sales, buys, trades } = item;
  const found = trades
    ? `${number(trades.size)} trades found on ${market.label}, with ${number(total(item))} skins`
    : `${number(total(item))} transactions found on ${market.label}`;
  item.root.title = [
    total(item)
      ? `${found}: ${number(sales)} sales, ${number(buys)} purchases`
      : `No transactions from ${market.label} yet`,
    trades?.size && "Trades that CSMoney returns without any skins are not counted",
    market.only && `Only its ${market.only} can be fetched`,
    item.hint?.text || STATUS_TEXT[item.status],
  ].filter(Boolean).join("\n");
}

// Counts the saved transactions and puts the most used markets first.
export function updateMarketCounts(state) {
  for (const item of items.values()) item.sales = item.buys = 0;
  for (const t of state.allSales) if (items.has(marketId(t.source))) items.get(marketId(t.source)).sales++;
  for (const t of state.allBuys) if (items.has(marketId(t.source))) items.get(marketId(t.source)).buys++;
  const bot = items.get(marketId(COUNTS_TRADES));
  const botRows = [...state.allSales, ...state.allBuys].filter((t) => t.source === COUNTS_TRADES);
  bot.trades = new Set(botRows.map(tradeId));
  for (const item of items.values()) {
    item.count.textContent = total(item) ? number(shownCount(item)) : "";
    showHint(item);
  }
  for (const group of groups) {
    group.items.sort((a, b) => shownCount(b) - shownCount(a));
    group.box.append(...group.items.map((i) => i.root));
  }
}

// Background tabs, so the dashboard stays in front.
function openSites(ids) {
  for (const url of loginUrls(ids)) {
    if (chrome.tabs?.create) chrome.tabs.create({ url, active: false });
    else window.open(url, "_blank", "noopener");
  }
}

const needLogin = () =>
  [...items.values()].filter((i) => i.toggle.checked && i.status === "login");

function renderLoginNotice() {
  const failed = needLogin();
  const box = $("login-notice");
  box.hidden = failed.length === 0;
  if (failed.length === 0) return;

  const ids = failed.map((i) => i.market.id);
  const sites = loginUrls(ids).length;
  $("login-notice-title").textContent =
    failed.length === 1 ? "1 market needs a login" : `${failed.length} markets need a login`;
  $("login-notice-icons").replaceChildren(...failed.map((i) => {
    const img = marketIcon(i.market);
    img.title = i.market.label;
    return img;
  }));
  $("login-notice-hints").replaceChildren(
    ...failed.filter((i) => i.hint).map((i) => el("p", "", i.hint.text)),
  );
  $("btn-open-failed").lastChild.textContent = sites === 1 ? "Open the site" : `Open ${sites} sites in tabs`;
}

function buildItem(market) {
  const toggle = el("input", "switch");
  toggle.type = "checkbox";
  toggle.id = `toggle-${market.id}`;
  const count = el("span", "market-count");
  const login = el("button", "link market-login", "Log in");
  login.type = "button";
  login.title = `Open ${market.label} in a new tab`;
  login.addEventListener("click", (e) => {
    e.preventDefault(); // it sits inside the switch's label
    openSites([market.id]);
  });

  const gear = el("button", "market-gear", icon("gear"));
  gear.type = "button";
  gear.hidden = !marketRules(market.source);
  gear.title = marketRules(market.source)?.title || "";
  gear.setAttribute("aria-label", gear.title);
  gear.addEventListener("click", (e) => {
    e.preventDefault(); // as above
    openRules(market.source);
  });

  const root = el("label", "market");
  root.htmlFor = toggle.id; // otherwise the label would press its first button
  root.dataset.status = "idle";
  const name = el("span", "market-name", market.label);
  if (market.only) name.append(el("small", "", `${market.only} only`));
  root.append(
    el("span", "market-badge", marketIcon(market), el("span", "status-dot")),
    name,
    gear,
    login,
    count,
    toggle,
  );
  const item = { market, root, toggle, count, sales: 0, buys: 0, status: "idle", hint: null };
  showHint(item);
  return item;
}

export function initSidebar(state) {
  for (const { label, has } of MARKET_GROUPS) {
    const group = { box: el("div", "", el("h3", "", label)), items: MARKETS.filter(has).map(buildItem) };
    for (const item of group.items) {
      items.set(item.market.id, item);
      group.box.append(item.root);
    }
    groups.push(group);
    $("market-list").append(group.box);
  }

  const updateSelection = () => {
    const all = [...items.values()];
    const selected = all.filter((i) => i.toggle.checked).length;
    $("market-selected").textContent = `${selected} of ${all.length} on`;
    $("btn-select-all").textContent = selected === all.length ? "Turn all off" : "Turn all on";
    renderLoginNotice();
  };
  const setEnabled = (fetcher, on) => {
    const item = items.get(marketId(fetcher.name));
    item.toggle.checked = on;
    item.root.classList.toggle("off", !on);
    localStorage.setItem(`enable_${fetcher.name}`, on);
  };
  for (const f of state.fetchers) {
    const item = items.get(marketId(f.name));
    setEnabled(f, localStorage.getItem(`enable_${f.name}`) !== "false");
    item.toggle.addEventListener("change", () => {
      setEnabled(f, item.toggle.checked);
      setMarketStatus(f, "idle");
      updateSelection();
    });
  }
  $("btn-select-all").addEventListener("click", () => {
    const on = !state.fetchers.every(isEnabled);
    for (const f of state.fetchers) {
      if (isEnabled(f) !== on) {
        setEnabled(f, on);
        setMarketStatus(f, "idle");
      }
    }
    updateSelection();
  });
  updateSelection();

  const btnCheck = $("btn-check-sessions");
  const checkAll = async (fetchers) => {
    if (fetchers.length === 0) return toast("Turn on at least one market first.");
    btnCheck.disabled = true;
    btnCheck.classList.add("busy");
    await Promise.all(fetchers.map(checkMarket));
    btnCheck.disabled = false;
    btnCheck.classList.remove("busy");
    if (needLogin().length === 0) toast("All selected markets are logged in.");
  };
  btnCheck.addEventListener("click", () => checkAll(state.fetchers.filter(isEnabled)));
  $("btn-open-failed").addEventListener("click", () => openSites(needLogin().map((i) => i.market.id)));
  $("btn-recheck-failed").addEventListener("click", () => {
    const ids = new Set(needLogin().map((i) => i.market.id));
    checkAll(state.fetchers.filter((f) => ids.has(marketId(f.name))));
  });

  const showSidebar = (show) => document.body.classList.toggle("sidebar-hidden", !show);
  showSidebar(settings.sidebar);
  $("btn-sidebar").addEventListener("click", () => {
    saveSettings({ sidebar: !settings.sidebar });
    showSidebar(settings.sidebar);
  });
}

// After a sync or wallet check: point at the failed markets when the sidebar,
// where the notice is, is hidden.
export function announceFailedLogins() {
  const failed = needLogin();
  if (failed.length === 0 || settings.sidebar) return;
  toast(`Not logged in: ${failed.map((i) => i.market.label).join(", ")}`, {
    label: "Open sites",
    run: () => openSites(failed.map((i) => i.market.id)),
  });
}
