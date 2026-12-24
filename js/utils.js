export function generateSignature(name, floatVal, pattern) {
  const p = pattern !== undefined && pattern !== null ? pattern : -1;
  const f =
    floatVal !== undefined ? parseFloat(floatVal).toFixed(8) : "0.00000000";
  return `${name}|${f}|${p}`;
}

export function formatDate(dateObj) {
  if (!dateObj) return "-";
  const d = new Date(dateObj);
  return d.toISOString().replace("T", " ").substring(0, 16);
}

export function log(msg) {
  console.log(`[CS2 Profit] ${msg}`);
}

// Neither chrome.storage.local nor JSON can hold Date objects (storage turns
// them into {}, JSON.stringify into ISO strings inconsistently across paths).
// Convert a Transaction's date fields to ISO strings so it round-trips; the
// Transaction constructor rebuilds real Dates from them on load.
export function serializeTransaction(t) {
  const toISO = (d) => (d instanceof Date && !isNaN(d) ? d.toISOString() : null);
  return {
    ...t,
    created_at: toISO(t.created_at),
    verified_at: toISO(t.verified_at),
    ...(t.deal_at && { deal_at: toISO(t.deal_at) }),
  };
}

// Save an object as a .json file. A Blob, because a data: URL of a long history
// can be larger than the browser accepts.
export function downloadJSON(obj, filename) {
  const url = URL.createObjectURL(
    new Blob([JSON.stringify(obj, null, 2)], { type: "application/json" }),
  );
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
}
