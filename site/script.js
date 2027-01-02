"use strict";

const i18n = window.nyerastI18n;
const d = () => (i18n ? i18n.d() : {
  copy: "Copy",
  copied: "Copied",
  selectCopy: "Select + copy",
  showingPresets: (n) => `Showing ${n} ${n === 1 ? "preset" : "presets"}.`,
  presetCopied: "Copied init",
  heroMeta: {
    npm: 'Then run: <code>nyerast init my-thesis --preset thesis</code>',
    npx: 'No global install needed — runs directly with Node 18+.',
    docker: 'No local Typst, Pandoc, or Python needed — runs inside <code>ghcr.io/muadzhdz/nyerast</code>.'
  },
  pipeOuts: [
    ["[@illich1971]", "Deschooling Society argues that universal schooling fails self-directed learning."],
    ["HEALTHY 100/100", "Typst 0.15 \u00b7 Pandoc 3.7 \u00b7 images resolved \u00b7 citation keys present."],
    ["\u2713 verified", "Illich, I. (1971) \u2014 DOI metadata matches Crossref."],
    ["CHAPTER I \u00b7 Introduction", "typeset in Libertinus Serif, DOCX in sync."],
    ["189 KB + 49 KB", "built in 7.6s \u00b7 doctor 100/100."]
  ]
});

const syncCopyLabels = () => {
  document.querySelectorAll("[data-copy] [data-copy-label]").forEach((label) => {
    if (!label.closest("[data-copy]")._copyTimer) {
      label.textContent = d().copy;
    }
  });
};

document.querySelectorAll("[data-copy]").forEach((button) => {
  button.addEventListener("click", async () => {
    const label = button.querySelector("[data-copy-label]");
    try {
      await navigator.clipboard.writeText(button.dataset.copy);
      if (label) label.textContent = d().copied;
    } catch {
      if (label) label.textContent = d().selectCopy;
    }
    clearTimeout(button._copyTimer);
    button._copyTimer = setTimeout(() => {
      button._copyTimer = null;
      if (label) label.textContent = d().copy;
    }, 2000);
  });
});

// Hero npm | npx | docker switcher
const heroTabs = [...document.querySelectorAll("[data-hero-tab]")];
const heroCmdEl = document.querySelector("[data-hero-cmd]");
const heroCopyBtn = document.querySelector("[data-hero-copy]");
const heroMetaEl = document.querySelector("[data-hero-meta]");
let activeHeroTab = "npm";

const heroCmdFor = (tab) => {
  if (tab === "npx") {
    const preset = i18n && i18n.getLang() === "id" ? "ui-skripsi" : "thesis";
    return `npx nyerast init my-thesis --preset ${preset}`;
  }
  if (tab === "docker") return "nyerast build --docker";
  return "npm install -g nyerast";
};

const renderHeroTab = (tab, moveFocus) => {
  activeHeroTab = tab;
  const cmd = heroCmdFor(tab);
  heroTabs.forEach((btn) => {
    const on = btn.dataset.heroTab === tab;
    btn.setAttribute("aria-selected", String(on));
    btn.setAttribute("tabindex", on ? "0" : "-1");
    if (on && moveFocus) btn.focus();
  });
  if (heroCmdEl) heroCmdEl.textContent = cmd;
  if (heroCopyBtn) heroCopyBtn.dataset.copy = cmd;
  if (heroMetaEl) heroMetaEl.innerHTML = d().heroMeta[tab];
};

if (heroTabs.length) {
  heroTabs.forEach((tab, idx) => {
    tab.setAttribute("tabindex", idx === 0 ? "0" : "-1");
    tab.addEventListener("click", () => renderHeroTab(tab.dataset.heroTab, false));
    tab.addEventListener("keydown", (e) => {
      if (e.key === "ArrowRight") {
        e.preventDefault();
        renderHeroTab(heroTabs[(idx + 1) % heroTabs.length].dataset.heroTab, true);
      } else if (e.key === "ArrowLeft") {
        e.preventDefault();
        renderHeroTab(heroTabs[(idx - 1 + heroTabs.length) % heroTabs.length].dataset.heroTab, true);
      } else if (e.key === "Home") {
        e.preventDefault();
        renderHeroTab(heroTabs[0].dataset.heroTab, true);
      } else if (e.key === "End") {
        e.preventDefault();
        renderHeroTab(heroTabs[heroTabs.length - 1].dataset.heroTab, true);
      }
    });
  });
  renderHeroTab(activeHeroTab, false);
}

const themeToggle = document.querySelector("[data-theme-toggle]");
if (themeToggle) {
  const systemDark = matchMedia("(prefers-color-scheme: dark)");
  const isDark = () =>
    document.documentElement.dataset.theme === "dark" ||
    (!document.documentElement.dataset.theme && systemDark.matches);
  const syncThemePressed = () => {
    themeToggle.setAttribute("aria-pressed", String(isDark()));
  };
  syncThemePressed();
  systemDark.addEventListener("change", syncThemePressed);
  window.addEventListener("storage", (e) => {
    if (e.key !== "nyerast-theme") return;
    if (e.newValue === "dark" || e.newValue === "light") {
      document.documentElement.dataset.theme = e.newValue;
    } else {
      delete document.documentElement.dataset.theme;
    }
    syncThemePressed();
  });
  themeToggle.addEventListener("click", () => {
    const root = document.documentElement;
    root.dataset.theme = isDark() ? "light" : "dark";
    try { localStorage.setItem("nyerast-theme", root.dataset.theme); } catch {}
    syncThemePressed();
  });
}

const filterButtons = document.querySelectorAll("[data-filter]");
const presetItems = document.querySelectorAll("[data-preset-list] li");
const filterCount = document.querySelector("[data-filter-count]");
const presetSearch = document.querySelector("[data-preset-search]");

const applyPresetFilter = (group) => {
  let shown = 0;
  const query = (presetSearch?.value || "").trim().toLowerCase();
  presetItems.forEach((item) => {
    const show =
      (group === "all" || item.dataset.group === group) &&
      (!query || item.textContent.toLowerCase().includes(query));
    item.hidden = !show;
    if (show) shown += 1;
  });
  if (filterCount) {
    filterCount.textContent = d().showingPresets(shown);
  }
};

filterButtons.forEach((button) => {
  button.addEventListener("click", () => {
    filterButtons.forEach((b) => b.setAttribute("aria-pressed", String(b === button)));
    applyPresetFilter(button.dataset.filter);
  });
});

if (presetSearch) {
  presetSearch.addEventListener("input", () => {
    const active = document.querySelector("[data-filter][aria-pressed='true']");
    applyPresetFilter(active ? active.dataset.filter : "all");
  });
}

// Click any preset row to copy its init command
document.querySelectorAll("[data-preset-copy]").forEach((row) => {
  row.addEventListener("click", async () => {
    const id = row.dataset.presetCopy;
    const cmd = `nyerast init my-thesis --preset ${id}`;
    const tag = row.querySelector("[data-preset-tag]");
    try {
      await navigator.clipboard.writeText(cmd);
      if (tag) tag.textContent = d().presetCopied;
      row.classList.add("is-copied");
    } catch {
      if (tag) tag.textContent = d().selectCopy;
    }
    clearTimeout(row._copyTimer);
    row._copyTimer = setTimeout(() => {
      row._copyTimer = null;
      row.classList.remove("is-copied");
      if (tag) tag.textContent = tag.dataset.presetTag;
    }, 1800);
  });
});

const asciiEl = document.querySelector("[data-ascii]");
if (asciiEl) {
  const COLS = 40, ROWS = 20, CHARS = " .:+#";
  const tri = [[174, 87], [338, 87], [256, 209]];
  const inTri = (x, y, a) => {
    const c = Math.cos(a), s = Math.sin(a);
    const rx = 256 + (x - 256) * c - (y - 256) * s;
    const ry = 256 + (x - 256) * s + (y - 256) * c;
    const [p, q, r] = tri;
    const dval = (q[1] - r[1]) * (p[0] - r[0]) + (r[0] - q[0]) * (p[1] - r[1]);
    const u = ((q[1] - r[1]) * (rx - r[0]) + (r[0] - q[0]) * (ry - r[1])) / dval;
    const v = ((r[1] - p[1]) * (rx - r[0]) + (p[0] - r[0]) * (ry - r[1])) / dval;
    return u >= 0 && v >= 0 && u + v <= 1;
  };
  const inside = (x, y, angle) => {
    for (let k = 0; k < 4; k++) if (inTri(x, y, angle + k * Math.PI / 2)) return true;
    return false;
  };
  const frame = (angle) => {
    let out = "";
    for (let row = 0; row < ROWS; row++) {
      for (let col = 0; col < COLS; col++) {
        let hits = 0;
        for (let sy = 0; sy < 2; sy++) for (let sx = 0; sx < 2; sx++) {
          const x = ((col + (sx + 0.5) / 2) / COLS) * 512;
          const y = ((row + (sy + 0.5) / 2) / ROWS) * 512;
          if (inside(x, y, angle)) hits++;
        }
        out += CHARS[hits];
      }
      if (row < ROWS - 1) out += "\n";
    }
    return out;
  };
  const frames = [];
  for (let i = 0; i < 45; i++) frames.push(frame((i / 45) * Math.PI / 2));
  asciiEl.textContent = frames[0];
  if (!matchMedia("(prefers-reduced-motion: reduce)").matches) {
    let idx = 0, timer = null, speed = 1, inView = false;
    const start = () => {
      if (timer || !inView || document.hidden) return;
      timer = setInterval(() => {
        idx = (idx + Math.max(1, Math.round(speed))) % frames.length;
        asciiEl.textContent = frames[idx];
      }, 100);
    };
    const stop = () => { clearInterval(timer); timer = null; };
    const hero = asciiEl.closest(".hero");
    if (hero) {
      hero.addEventListener("pointermove", (e) => {
        const r = hero.getBoundingClientRect();
        speed = 1 + Math.abs((e.clientX - r.left) / r.width - 0.5) * 6;
      });
      hero.addEventListener("pointerleave", () => { speed = 1; });
      asciiEl.addEventListener("click", () => { speed = speed > 2 ? 1 : 6; });
    }
    new IntersectionObserver(([e]) => {
      inView = e.isIntersecting;
      if (inView) start(); else stop();
    }).observe(asciiEl);
    document.addEventListener("visibilitychange", () => {
      if (document.hidden) stop(); else start();
    });
  }
}

const dockLinks = document.querySelectorAll("[data-dock]");
if (dockLinks.length) {
  const setActive = (id) => dockLinks.forEach((a) => {
    const on = a.dataset.dock === id;
    a.classList.toggle("active", on);
    if (on) a.setAttribute("aria-current", "location"); else a.removeAttribute("aria-current");
  });
  const observer = new IntersectionObserver((entries) => {
    entries.forEach((e) => { if (e.isIntersecting) setActive(e.target.id); });
  }, { rootMargin: "-35% 0px -55% 0px" });
  ["top", "how", "receipt", "presets", "agents", "limits"].forEach((id) => {
    const el = document.getElementById(id);
    if (el) observer.observe(el);
  });
}

let renderPipeStage = null;
const pipe2 = document.querySelector("[data-pipe]");
if (pipe2) {
  const out = pipe2.querySelector("[data-pipe-out]");
  const buttons = pipe2.querySelectorAll("[data-pipe-stage]");
  const items = pipe2.querySelectorAll(".steps li");
  let current = 0, timer = null, resumeTimer = null, inView = false, pausedByClick = false;
  const render = (i, announce) => {
    const outs = d().pipeOuts;
    current = i;
    buttons.forEach((x, k) => x.setAttribute("aria-pressed", String(k === i)));
    items.forEach((li, k) => li.classList.toggle("active", k === i));
    if (out) {
      out.setAttribute("aria-live", announce ? "polite" : "off");
      out.textContent = "";
      const badge = document.createElement("span");
      badge.textContent = outs[i][0];
      out.append(badge, " " + outs[i][1]);
    }
  };
  renderPipeStage = () => render(current, false);
  render(0, false);
  const startLoop = () => {
    if (timer || !inView || pausedByClick || document.hidden || matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    timer = setInterval(() => render((current + 1) % d().pipeOuts.length, false), 2800);
  };
  const stopLoop = () => { clearInterval(timer); timer = null; };
  buttons.forEach((b, i) => b.addEventListener("click", () => {
    render(i, true);
    pausedByClick = true;
    stopLoop();
    clearTimeout(resumeTimer);
    resumeTimer = setTimeout(() => {
      pausedByClick = false;
      if (!pipe2.contains(document.activeElement)) startLoop();
    }, 8000);
  }));
  pipe2.addEventListener("pointerenter", stopLoop);
  pipe2.addEventListener("pointerleave", startLoop);
  pipe2.addEventListener("focusin", stopLoop);
  pipe2.addEventListener("focusout", (e) => {
    if (!pipe2.contains(e.relatedTarget)) startLoop();
  });
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) stopLoop(); else startLoop();
  });
  new IntersectionObserver(([e]) => {
    inView = e.isIntersecting;
    if (inView) {
      startLoop();
    } else {
      stopLoop();
      clearTimeout(resumeTimer);
      pausedByClick = false;
    }
  }).observe(pipe2);
}

const navLinks = [...document.querySelectorAll('.topbar nav a[href^="#"]')];
if (navLinks.length) {
  const sections = navLinks.map((a) => document.querySelector(a.getAttribute("href"))).filter(Boolean);
  let navTicking = false;
  const syncNav = () => {
    navTicking = false;
    const line = 140;
    let current = null;
    sections.forEach((s) => { if (s.getBoundingClientRect().top <= line) current = s; });
    navLinks.forEach((a) => a.classList.toggle("active", current && a.getAttribute("href") === "#" + current.id));
  };
  window.addEventListener("scroll", () => { if (!navTicking) { navTicking = true; requestAnimationFrame(syncNav); } }, { passive: true });
  window.addEventListener("resize", syncNav);
  syncNav();
}

const specRoot = document.querySelector("[data-spec-root]");
const specChapters = document.querySelector("[data-spec-chapters]");
const specPdfLink = document.querySelector("[data-spec-pdf-link]");
const specPdfSize = document.querySelector("[data-spec-pdf-size]");
const specDocxSize = document.querySelector("[data-spec-docx-size]");
const specPreset = document.querySelector("[data-spec-preset]");
const specDrawerMeta = document.querySelector("[data-spec-drawer-meta]");
const specScrollHint = document.querySelector("[data-spec-scroll-hint]");
const specDl = document.querySelector("[data-spec-dl]");
const specDlLabel = document.querySelector("[data-spec-dl-label]");
const specStrip = document.querySelector("[data-specimen-strip]");
const specPrev = document.querySelector("[data-specimen-prev]");
const specNext = document.querySelector("[data-specimen-next]");
let renderedSpecLang = null;

const syncSpecimen = () => {
  const spec = d().specimen;
  if (!spec) return;
  if (specRoot) specRoot.textContent = spec.root;
  if (specChapters) specChapters.textContent = spec.chapters;
  if (specPdfLink) specPdfLink.setAttribute("href", spec.pdfHref);
  if (specPdfSize) specPdfSize.textContent = spec.pdfSize;
  if (specDocxSize) specDocxSize.textContent = spec.docxSize;
  if (specPreset) specPreset.textContent = spec.preset;
  if (specDrawerMeta) specDrawerMeta.textContent = spec.drawerMeta;
  if (specScrollHint) specScrollHint.textContent = spec.scrollHint;
  if (specDl) specDl.setAttribute("href", spec.pdfHref);
  if (specDlLabel) specDlLabel.textContent = spec.openPdf;
  if (specPrev) specPrev.setAttribute("aria-label", spec.prevAria);
  if (specNext) specNext.setAttribute("aria-label", spec.nextAria);

  const lang = i18n ? i18n.getLang() : "en";
  if (specStrip && renderedSpecLang !== lang) {
    renderedSpecLang = lang;
    specStrip.textContent = "";
    const total = spec.pages.length;
    spec.pages.forEach(([src, title], idx) => {
      const fig = document.createElement("figure");
      fig.className = "specimen-sheet";
      const link = document.createElement("a");
      link.href = spec.pdfHref;
      const img = document.createElement("img");
      img.src = src;
      img.alt = `${title} (${idx + 1}/${total})`;
      img.width = 440;
      img.height = 622;
      img.loading = "lazy";
      img.decoding = "async";
      link.appendChild(img);
      const cap = document.createElement("figcaption");
      const left = document.createElement("span");
      left.textContent = title;
      const right = document.createElement("span");
      right.textContent = `${idx + 1}/${total}`;
      cap.append(left, right);
      fig.append(link, cap);
      specStrip.appendChild(fig);
    });
    specStrip.scrollLeft = 0;
  }
};

if (specStrip && specPrev && specNext) {
  const stepScroll = (dir) => {
    const card = specStrip.querySelector(".specimen-sheet");
    const delta = card ? (card.getBoundingClientRect().width + 16) * 2 : 520;
    specStrip.scrollBy({ left: dir * delta, behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" });
  };
  specPrev.addEventListener("click", () => stepScroll(-1));
  specNext.addEventListener("click", () => stepScroll(1));
}

const syncDynamicLang = () => {
  syncCopyLabels();
  if (heroTabs.length) renderHeroTab(activeHeroTab, false);
  const activeFilter = document.querySelector("[data-filter][aria-pressed='true']");
  applyPresetFilter(activeFilter ? activeFilter.dataset.filter : "all");
  if (renderPipeStage) renderPipeStage();
  syncSpecimen();
};

syncDynamicLang();
if (i18n) i18n.onChange(syncDynamicLang);
