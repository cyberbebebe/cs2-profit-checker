// Numbers, money and dates as the dashboard shows them.
import settings from "./settings.js";

const moneyFormats = new Map(); // "USD|2" -> Intl.NumberFormat

export function money(value, { digits = 2, signed = false } = {}) {
  const key = `${settings.currency}|${digits}`;
  if (!moneyFormats.has(key)) {
    moneyFormats.set(key, new Intl.NumberFormat("en-US", {
      style: "currency",
      currency: settings.currency,
      currencyDisplay: "narrowSymbol",
      minimumFractionDigits: digits,
      maximumFractionDigits: digits,
    }));
  }
  const text = moneyFormats.get(key).format(Math.abs(value));
  return sign(value, signed) + text;
}

export const percent = (value, { digits = 2, signed = false } = {}) =>
  `${sign(value, signed)}${Math.abs(value).toFixed(digits)}%`;

const sign = (value, signed) => (value < 0 ? "−" : signed && value > 0 ? "+" : "");

export const usd = (value) =>
  "$" + value.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });

// Class for a gain, a loss or neither.
export const toneOf = (value) => (value > 0 ? "gain" : value < 0 ? "loss" : "");

const two = (n) => String(n).padStart(2, "0");
export const day = (d) => `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}`;
export const dayAndTime = (d) => `${day(d)} ${two(d.getHours())}:${two(d.getMinutes())}`;

// The value of a datetime-local input, which works in local time without a zone.
export const toLocalInput = (d) => dayAndTime(d).replace(" ", "T");

// 0.4 -> "9h", 8.31 -> "8.3d", 28.8 -> "29d"
export function duration(days) {
  if (days < 1 / 24) return "<1h";
  if (days < 1) return `${Math.floor(days * 24)}h`;
  return `${days < 10 ? days.toFixed(1) : Math.round(days)}d`;
}

export function timeAgo(ms) {
  const minutes = Math.floor((Date.now() - ms) / 60000);
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes}m ago`;
  if (minutes < 24 * 60) return `${Math.floor(minutes / 60)}h ago`;
  return `${Math.floor(minutes / 1440)}d ago`;
}
