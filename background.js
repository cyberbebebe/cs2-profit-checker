chrome.action.onClicked.addListener(() => {
  chrome.tabs.create({ url: "dashboard.html" });
});

// DMarket keeps its login JWT in page memory and sends it as an `Authorization`
// header, so the extension can't read it from cookies or storage. Watch the
// requests dmarket.com itself makes to api.dmarket.com and save the latest
// header for DMarketFetcher (js/fetchers/dmarket.js) to reuse.
let lastDmarketAuth = null;
chrome.webRequest.onBeforeSendHeaders.addListener(
  (details) => {
    // Only trust requests made by the dmarket.com site, not by this extension.
    let host = "";
    try {
      host = new URL(details.initiator || "").hostname;
    } catch (e) {
      return;
    }
    if (host !== "dmarket.com" && !host.endsWith(".dmarket.com")) return;

    const header = (details.requestHeaders || []).find(
      (h) => h.name.toLowerCase() === "authorization",
    );
    const token = header?.value;
    if (!token || !/^(Bearer\s+)?eyJ/.test(token) || token === lastDmarketAuth) return;

    lastDmarketAuth = token;
    chrome.storage.local.set({ dmarketAuth: { token, savedAt: Date.now() } });
  },
  { urls: ["https://api.dmarket.com/*"] },
  ["requestHeaders", "extraHeaders"],
);
