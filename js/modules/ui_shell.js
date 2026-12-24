// Small shared pieces: element lookup, icons, drop-down menus and messages.

export const $ = (id) => document.getElementById(id);

// el("div", "class", "text", child, ...)
export function el(tag, className = "", ...children) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  node.append(...children);
  return node;
}

// An icon from the <symbol> list in dashboard.html.
export function icon(name) {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("class", "icon");
  svg.setAttribute("aria-hidden", "true");
  const use = document.createElementNS("http://www.w3.org/2000/svg", "use");
  use.setAttribute("href", `#i-${name}`);
  svg.append(use);
  return svg;
}

export function marketIcon(market) {
  const img = el("img", "market-icon");
  img.src = market.icon;
  img.alt = "";
  return img;
}

// Drop-down menus: <div class="menu"><button data-menu>…</button>
// <div class="menu-panel">…</div></div>. One is open at a time; a click outside
// or Escape closes it. An item with data-close also closes it.
export function closeMenus() {
  for (const menu of document.querySelectorAll(".menu.open")) {
    menu.classList.remove("open");
    menu.querySelector("[data-menu]").setAttribute("aria-expanded", "false");
  }
}

export function initMenus() {
  for (const trigger of document.querySelectorAll("[data-menu]")) {
    trigger.setAttribute("aria-expanded", "false");
    trigger.addEventListener("click", () => {
      const menu = trigger.closest(".menu");
      const open = !menu.classList.contains("open");
      closeMenus();
      menu.classList.toggle("open", open);
      trigger.setAttribute("aria-expanded", String(open));
      if (open) menu.dispatchEvent(new Event("menuopen"));
    });
  }
  document.addEventListener("click", (e) => {
    if (!e.target.closest(".menu") || e.target.closest("[data-close]")) closeMenus();
  });
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") closeMenus();
  });
}

// A short message at the bottom of the window. `action` is { label, run }.
let toastTimer;
export function toast(message, action) {
  const box = $("toast");
  box.replaceChildren(el("span", "", message));
  if (action) {
    const button = el("button", "link", action.label);
    button.addEventListener("click", () => {
      box.classList.remove("show");
      action.run();
    });
    box.append(button);
  }
  box.classList.add("show");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => box.classList.remove("show"), action ? 12000 : 5000);
}
