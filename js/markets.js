// Everything the UI needs to know about a marketplace besides fetching it.
// `source` is the fetcher's name, also saved in every transaction; the id is
// the same in lowercase without spaces. Icons are marketplaces_icons/<id>.png.
// `only` names what is fetched when it isn't both sales and purchases. `tag`
// tells apart two markets with the same icon where only the icon is shown.
const LIST = [
  { id: "csfloat", source: "CSFloat", label: "CSFloat", url: "https://csfloat.com/" },
  { id: "buff163", source: "Buff163", label: "Buff163", url: "https://buff.163.com/" },
  { id: "dmarket", source: "DMarket", label: "DMarket", url: "https://dmarket.com/" },
  { id: "dmarketp2p", source: "DMarket P2P", label: "DMarket P2P", tag: "P2P", url: "https://dmarket.com/" },
  { id: "csmoney", source: "CSMoney", label: "CSMoney P2P", tag: "P2P", url: "https://cs.money/market/buy/" },
  { id: "youpin", source: "Youpin", label: "Youpin", url: "https://youpin898.com/market" },
  { id: "skinport", source: "Skinport", label: "Skinport", only: "purchases", url: "https://skinport.com/" },
  { id: "buffmarket", source: "BuffMarket", label: "BuffMarket", url: "https://buff.market/" },
  { id: "c5game", source: "C5Game", label: "C5Game", url: "https://www.c5game.com/en/" },
  { id: "skinswap", source: "SkinSwap", label: "SkinSwap P2P", only: "purchases", url: "https://skinswap.com/" },
  { id: "skins", source: "Skins", label: "Skins", url: "https://skins.com/" },
  { id: "skinplace", source: "SkinPlace", label: "SkinPlace", only: "sales", url: "https://skin.place/" },
  { id: "csmoneybot", source: "CSMoneyBot", label: "CSMoney Bot", tag: "Bot", url: "https://cs.money/csgo/trade/" },
  { id: "avan", source: "Avan", label: "Avan", only: "sales", url: "https://avan.market/" },
  { id: "aim", source: "Aim", label: "Aim", only: "sales", url: "https://aim.market/" },
  { id: "steam", source: "Steam", label: "Steam", only: "inventory", url: "https://steamcommunity.com/login/home/" },
];

export const MARKET_GROUPS = [
  { label: "Sales and purchases", has: (m) => !m.only },
  { label: "Partly supported", has: (m) => m.only },
];

export const MARKETS = LIST.map((m) => ({ ...m, icon: `marketplaces_icons/${m.id}.png` }));

const byId = new Map(MARKETS.map((m) => [m.id, m]));

// "DMarket P2P" (a fetcher name or a transaction's `source`) -> "dmarketp2p".
export const marketId = (name) => String(name || "").toLowerCase().replace(/\s+/g, "");

// Market for a source name, or undefined for "Unsold", "N/A" and names the user typed.
export const marketOf = (name) => byId.get(marketId(name));

export const marketLabel = (name) => marketOf(name)?.label || String(name || "");

// A market name typed by the user -> the source name saved with transactions.
// Names that aren't one of ours stay as typed.
export function sourceFromText(text) {
  const typed = text.trim();
  const found = marketOf(typed) || MARKETS.find((m) => marketId(m.label) === marketId(typed));
  return found ? found.source : typed;
}

// Sites to open for a list of markets. Markets that share a login (DMarket and
// DMarket P2P, CSMoney P2P and Bot) open one tab.
export function loginUrls(ids) {
  const byHost = new Map();
  for (const id of ids) {
    const url = byId.get(id)?.url;
    if (url && !byHost.has(new URL(url).host)) byHost.set(new URL(url).host, url);
  }
  return [...byHost.values()];
}
