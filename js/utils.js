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
  const el = document.getElementById("fetch-logs");
  if (el) {
    el.innerText = `> ${msg}`;
  }
}

//  Auto-fit Columns (Tight)
export function fitColumns(data) {
  if (!data || data.length === 0) return [];

  const keys = Object.keys(data[0]);
  // Start smaller (length + 1)
  const wscols = keys.map((k) => ({ wch: k.length + 1 }));

  const limit = Math.min(data.length, 500);
  for (let i = 0; i < limit; i++) {
    const row = data[i];
    keys.forEach((key, idx) => {
      const val = row[key];
      let len = 0;
      if (val === null || val === undefined) len = 0;
      else if (typeof val === "number") {
        len = val.toString().length;
      } else if (typeof val === "string") {
        if (val.includes("-") && val.includes(":")) len = 16;
        else len = Math.min(val.length, 40);
      }

      const headerLen = keys[idx].length;
      const contentLen = len;

      let finalLen = Math.max(headerLen, contentLen);

      if (finalLen > wscols[idx].wch) {
        wscols[idx].wch = finalLen + 1; // +1 padding
      }
    });
  }

  // Hard cap max width
  return wscols.map((c) => ({ wch: Math.min(c.wch, 50) }));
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
  };
}

// JSON Download
export function downloadJSON(obj, filename) {
  const dataStr =
    "data:text/json;charset=utf-8," +
    encodeURIComponent(JSON.stringify(obj, null, 2));
  const a = document.createElement("a");
  a.href = dataStr;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
}

// Per-source notices under the sync progress bar, e.g. "Avan needs a manual
// browser check". A fetcher sets `sessionHint = { text, url }` when its session
// check fails for a reason the user has to fix by hand; call this after every
// checkSession() so stale notices disappear once the source works again.
export function showSourceHint(fetcher) {
  const box = document.getElementById("source-notices");
  if (!box) return;
  const id = `notice-${fetcher.name.toLowerCase().replace(/\s+/g, "")}`;
  let el = document.getElementById(id);
  const hint = fetcher.sessionHint;
  if (!hint) {
    el?.remove();
    return;
  }
  if (!el) {
    el = document.createElement("div");
    el.id = id;
    el.className = "source-notice";
    box.appendChild(el);
  }
  el.textContent = hint.text + " ";
  if (hint.url) {
    const a = document.createElement("a");
    a.href = hint.url;
    a.target = "_blank";
    a.rel = "noopener";
    a.textContent = "Open site ↗";
    el.appendChild(a);
  }
}
