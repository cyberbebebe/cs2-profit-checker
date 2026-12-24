// The period menu: two month inputs plus shortcuts.
import { $, closeMenus, el } from "./ui_shell.js";

const two = (n) => String(n).padStart(2, "0");
const monthOf = (d) => `${d.getFullYear()}-${two(d.getMonth() + 1)}`;
const monthsAgo = (n) => {
  const now = new Date();
  return monthOf(new Date(now.getFullYear(), now.getMonth() - n, 1));
};

// First and last month that has a trade.
function dataPeriod(state) {
  let min = null;
  let max = null;
  for (const list of [state.allSales, state.allBuys]) {
    for (const { created_at: d } of list) {
      if (!min || d < min) min = d;
      if (!max || d > max) max = d;
    }
  }
  return min ? [monthOf(min), monthOf(max)] : [monthsAgo(0), monthsAgo(0)];
}

const PRESETS = [
  ["This month", () => [monthsAgo(0), monthsAgo(0)]],
  ["Last month", () => [monthsAgo(1), monthsAgo(1)]],
  ["Last 3 months", () => [monthsAgo(2), monthsAgo(0)]],
  ["Last 12 months", () => [monthsAgo(11), monthsAgo(0)]],
  ["This year", () => [`${new Date().getFullYear()}-01`, monthsAgo(0)]],
  ["All time", dataPeriod],
];

function updateLabel() {
  const name = (value) => {
    const [y, m] = value.split("-").map(Number);
    return new Date(y, m - 1, 1).toLocaleDateString("en-US", { month: "short", year: "numeric" });
  };
  const start = $("report-start-month").value;
  const end = $("report-end-month").value;
  $("period-label").textContent =
    !start || !end ? "Pick a period" : start === end ? name(start) : `${name(start)} – ${name(end)}`;
}

function setPeriod(start, end) {
  $("report-start-month").value = start;
  $("report-end-month").value = end;
  updateLabel();
}

// Loaded data may have nothing in the selected period (say, this month). Then
// widen it to all the data, so the table isn't empty.
export function showDataPeriod(state) {
  const start = $("report-start-month").value;
  const end = $("report-end-month").value;
  const visible = [state.allSales, state.allBuys].some((list) =>
    list.some((t) => {
      const month = monthOf(t.created_at);
      return month >= start && month <= end;
    }),
  );
  if (!visible && state.dataFetched) setPeriod(...dataPeriod(state));
}

export function initPeriod(state, stored, onChange) {
  setPeriod(stored.dateStart || monthsAgo(0), stored.dateEnd || monthsAgo(0));

  const changed = (moved) => {
    let start = $("report-start-month").value;
    let end = $("report-end-month").value;
    // Moving one end past the other takes the other along.
    if (start && end && start > end) {
      if (moved === "start") end = start;
      else start = end;
    }
    setPeriod(start, end);
    if (!start || !end) return;
    chrome.storage.local.set({ dateStart: start, dateEnd: end });
    onChange();
  };
  $("report-start-month").addEventListener("change", () => changed("start"));
  $("report-end-month").addEventListener("change", () => changed("end"));

  $("period-presets").append(...PRESETS.map(([label, range]) => {
    const button = el("button", "btn", label);
    button.type = "button";
    button.addEventListener("click", () => {
      setPeriod(...range(state));
      changed();
      closeMenus();
    });
    return button;
  }));
}
