"use strict";

const i18n = window.nyerastI18n;
const d = () => (i18n ? i18n.d() : {
  copy: "Copy",
  copied: "Copied",
  selectCopy: "Select + copy",
  copySnippet: "Copy code snippet",
  tocLabel: "Contents",
  noResults: "No results"
});

const root = document.documentElement;
const toggle = document.querySelector("[data-theme-toggle]");
const systemDark = matchMedia("(prefers-color-scheme: dark)");
const reducedMotion = matchMedia("(prefers-reduced-motion: reduce)");
const currentTheme = () => root.dataset.theme || (systemDark.matches ? "dark" : "light");
const syncToggle = () => {
  if (toggle) toggle.setAttribute("aria-pressed", String(currentTheme() === "dark"));
};
syncToggle();
systemDark.addEventListener("change", syncToggle);
window.addEventListener("storage", (e) => {
  if (e.key !== "nyerast-theme") return;
  if (e.newValue === "dark" || e.newValue === "light") {
    root.dataset.theme = e.newValue;
  } else {
    delete root.dataset.theme;
  }
  syncToggle();
});
if (toggle) {
  toggle.addEventListener("click", () => {
    const next = currentTheme() === "dark" ? "light" : "dark";
    root.dataset.theme = next;
    try { localStorage.setItem("nyerast-theme", next); } catch {}
    syncToggle();
  });
}

const overlay = document.querySelector("[data-search]");
const input = document.querySelector("[data-search-input]");
const results = document.querySelector("[data-search-results]");
const closeBtn = document.querySelector("[data-search-close]");
const iconLink = document.querySelector('link[rel="icon"]');
const base = iconLink ? iconLink.getAttribute("href").replace("assets/nyerast-icon.svg", "") : "";
let index = null;
let lastFocus = null;

const closeSearch = () => {
  if (!overlay || overlay.hidden) return;
  overlay.hidden = true;
  if (lastFocus && typeof lastFocus.focus === "function") lastFocus.focus();
  lastFocus = null;
};

const renderResults = (q) => {
  if (!results) return;
  const query = q.toLowerCase();
  const hits = (index || []).filter((item) =>
    !query || (item.title + " " + item.text).toLowerCase().includes(query)
  ).slice(0, 12);
  results.textContent = "";
  if (!hits.length) {
    const empty = document.createElement("li");
    empty.className = "search-empty";
    empty.textContent = d().noResults;
    results.appendChild(empty);
    return;
  }
  hits.forEach((item) => {
    const li = document.createElement("li");
    const a = document.createElement("a");
    a.href = base + item.url;
    a.textContent = item.title;
    a.addEventListener("click", () => {
      overlay.hidden = true;
      lastFocus = null;
    });
    li.appendChild(a);
    results.appendChild(li);
  });
};

const openSearch = async () => {
  if (!overlay || !input) return;
  if (overlay.hidden) {
    lastFocus = document.activeElement;
    overlay.hidden = false;
  }
  input.focus();
  input.select();
  if (!index) {
    try { index = await (await fetch(base + "docs/search-index.json")).json(); } catch { index = []; }
  }
  renderResults(input.value.trim());
};

if (overlay && input) {
  document.querySelector("[data-search-open]")?.addEventListener("click", openSearch);
  closeBtn?.addEventListener("click", closeSearch);
  document.addEventListener("keydown", (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k") {
      e.preventDefault();
      if (overlay.hidden) openSearch(); else closeSearch();
    }
    if (e.key === "Escape" && !overlay.hidden) closeSearch();
  });
  overlay.addEventListener("keydown", (e) => {
    const resultLinks = results ? [...results.querySelectorAll("a")] : [];
    const arrowFocusables = [input, ...resultLinks];
    const tabFocusables = [input, ...(closeBtn ? [closeBtn] : []), ...resultLinks];
    if (e.key === "ArrowDown") {
      e.preventDefault();
      const idx = arrowFocusables.indexOf(document.activeElement);
      arrowFocusables[(idx + 1) % arrowFocusables.length].focus();
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      const idx = arrowFocusables.indexOf(document.activeElement);
      arrowFocusables[(idx - 1 + arrowFocusables.length) % arrowFocusables.length].focus();
    } else if (e.key === "Tab") {
      const first = tabFocusables[0];
      const last = tabFocusables[tabFocusables.length - 1];
      if (e.shiftKey && document.activeElement === first) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && document.activeElement === last) {
        e.preventDefault();
        first.focus();
      }
    }
  });
  overlay.addEventListener("click", (e) => {
    if (e.target === overlay) closeSearch();
  });
  input.addEventListener("input", () => renderResults(input.value.trim()));
}

let syncTocLabels = null;
const toc = document.querySelector("[data-toc]");
if (toc) {
  const headings = document.querySelectorAll(".docs-main h2, .docs-main h3");
  const links = [];
  toc.textContent = "";
  const label = document.createElement("p");
  label.textContent = d().tocLabel;
  toc.appendChild(label);
  headings.forEach((h, i) => {
    if (!h.id) h.id = "section-" + i;
    const a = document.createElement("a");
    a.href = "#" + h.id;
    a.textContent = h.textContent.replace(/^nyerast /, "");
    if (h.tagName === "H3") a.classList.add("toc-sub");
    if (i === 0) a.classList.add("active");
    toc.appendChild(a);
    links.push([h, a]);
  });
  const indicator = document.createElement("span");
  indicator.className = "toc-indicator";
  toc.appendChild(indicator);
  let current = -1;
  let ticking = false;
  const setActive = (i) => {
    if (i === current || !links[i]) return;
    current = i;
    links.forEach(([, a], j) => a.classList.toggle("active", j === i));
    const a = links[i][1];
    indicator.style.transform = "translateY(" + a.offsetTop + "px)";
    indicator.style.height = a.offsetHeight + "px";
    if (toc.scrollHeight > toc.clientHeight) {
      const top = a.offsetTop - toc.clientHeight / 2 + a.offsetHeight / 2;
      toc.scrollTo({ top, behavior: reducedMotion.matches ? "auto" : "smooth" });
    }
  };
  const sync = () => {
    ticking = false;
    const line = window.innerHeight * 0.35;
    let i = 0;
    let best = Infinity;
    links.forEach(([h], j) => {
      const dval = Math.abs(h.getBoundingClientRect().top - line);
      if (dval < best) { best = dval; i = j; }
    });
    if (window.innerHeight + window.scrollY >= document.documentElement.scrollHeight - 4) i = links.length - 1;
    setActive(i);
  };
  syncTocLabels = () => {
    label.textContent = d().tocLabel;
    links.forEach(([h, a]) => { a.textContent = h.textContent.replace(/^nyerast /, ""); });
    current = -1;
    sync();
  };
  const requestSync = () => { if (!ticking) { ticking = true; requestAnimationFrame(sync); } };
  window.addEventListener("scroll", requestSync, { passive: true });
  window.addEventListener("resize", requestSync);
  links.forEach(([, a], i) => a.addEventListener("click", () => setActive(i)));
  sync();
}

const docCommands = {
  npm: "npm install -g nyerast",
  docker: "nyerast build --docker",
  quickstart: "nyerast init my-thesis --preset thesis && cd my-thesis && nyerast build"
};
let docCurrent = "npm";
const installTabs = [...document.querySelectorAll("[data-doc-install]")];
const selectInstallTab = (tab, moveFocus) => {
  docCurrent = tab.dataset.docInstall;
  installTabs.forEach((t) => {
    const selected = t === tab;
    t.setAttribute("aria-selected", String(selected));
    t.setAttribute("tabindex", selected ? "0" : "-1");
  });
  if (moveFocus) tab.focus();
  const panel = document.getElementById("install-panel");
  if (panel && tab.id) panel.setAttribute("aria-labelledby", tab.id);
  const code = document.querySelector("[data-doc-code]");
  if (code) code.textContent = docCommands[docCurrent];
};
installTabs.forEach((tab, idx) => {
  tab.setAttribute("tabindex", idx === 0 ? "0" : "-1");
  tab.addEventListener("click", () => selectInstallTab(tab, false));
  tab.addEventListener("keydown", (e) => {
    if (e.key === "ArrowRight") {
      e.preventDefault();
      selectInstallTab(installTabs[(idx + 1) % installTabs.length], true);
    } else if (e.key === "ArrowLeft") {
      e.preventDefault();
      selectInstallTab(installTabs[(idx - 1 + installTabs.length) % installTabs.length], true);
    } else if (e.key === "Home") {
      e.preventDefault();
      selectInstallTab(installTabs[0], true);
    } else if (e.key === "End") {
      e.preventDefault();
      selectInstallTab(installTabs[installTabs.length - 1], true);
    }
  });
});

const docCopy = document.querySelector("[data-doc-copy]");
const docCopyLabel = docCopy ? (docCopy.querySelector("[data-doc-copy-label]") || docCopy) : null;
if (docCopy && docCopyLabel) {
  docCopy.addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(docCommands[docCurrent]);
      docCopyLabel.textContent = d().copied;
    } catch {
      docCopyLabel.textContent = d().selectCopy;
    }
    clearTimeout(docCopy._copyTimer);
    docCopy._copyTimer = setTimeout(() => {
      docCopy._copyTimer = null;
      docCopyLabel.textContent = d().copy;
    }, 2000);
  });
}

const codeCopyButtons = [];
document.querySelectorAll(".docs-main pre").forEach((pre) => {
  if (pre.id === "install-panel" || pre.closest(".install-tabs-box")) return;
  const code = pre.querySelector("code");
  if (!code) return;
  const text = code.textContent.trim();
  if (!text) return;
  const wrap = document.createElement("div");
  wrap.className = "code-wrap";
  pre.parentNode.insertBefore(wrap, pre);
  wrap.appendChild(pre);
  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = "code-copy";
  btn.setAttribute("aria-label", d().copySnippet);
  const label = document.createElement("span");
  label.setAttribute("role", "status");
  label.textContent = d().copy;
  btn.appendChild(label);
  btn.addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(text);
      label.textContent = d().copied;
    } catch {
      label.textContent = d().selectCopy;
    }
    clearTimeout(btn._copyTimer);
    btn._copyTimer = setTimeout(() => {
      btn._copyTimer = null;
      label.textContent = d().copy;
    }, 2000);
  });
  wrap.appendChild(btn);
  codeCopyButtons.push([btn, label]);
});

const syncDocsLang = () => {
  if (syncTocLabels) syncTocLabels();
  if (docCopyLabel && !docCopy._copyTimer) docCopyLabel.textContent = d().copy;
  codeCopyButtons.forEach(([btn, label]) => {
    btn.setAttribute("aria-label", d().copySnippet);
    if (!btn._copyTimer) label.textContent = d().copy;
  });
  if (overlay && !overlay.hidden && input) renderResults(input.value.trim());
};

syncDocsLang();
if (i18n) i18n.onChange(syncDocsLang);
