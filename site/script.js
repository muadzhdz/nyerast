"use strict";

document.querySelectorAll("[data-copy]").forEach((button) => {
  button.addEventListener("click", async () => {
    const label = button.querySelector("[data-copy-label]");
    try {
      await navigator.clipboard.writeText(button.dataset.copy);
      if (label) {
        label.dataset.original = label.dataset.original || label.textContent;
        label.textContent = "Copied";
      }
    } catch {
      if (label) label.textContent = "Select + copy";
    }
    clearTimeout(button._copyTimer);
    button._copyTimer = setTimeout(() => {
      if (label) label.textContent = label.dataset.original || "Copy";
    }, 2000);
  });
});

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
    filterCount.textContent = `Showing ${shown} ${shown === 1 ? "preset" : "presets"}.`;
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

const asciiEl = document.querySelector("[data-ascii]");
if (asciiEl) {
  const COLS = 40, ROWS = 20, CHARS = " .:+#";
  const tri = [[174, 87], [338, 87], [256, 209]];
  const inTri = (x, y, a) => {
    const c = Math.cos(a), s = Math.sin(a);
    const rx = 256 + (x - 256) * c - (y - 256) * s;
    const ry = 256 + (x - 256) * s + (y - 256) * c;
    const [p, q, r] = tri;
    const d = (q[1] - r[1]) * (p[0] - r[0]) + (r[0] - q[0]) * (p[1] - r[1]);
    const u = ((q[1] - r[1]) * (rx - r[0]) + (r[0] - q[0]) * (ry - r[1])) / d;
    const v = ((r[1] - p[1]) * (rx - r[0]) + (p[0] - r[0]) * (ry - r[1])) / d;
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

const pipe2 = document.querySelector("[data-pipe]");
if (pipe2) {
  const outs = [
    ["[@illich1971]", "Pembelajaran mandiri tidak membutuhkan izin institusi."],
    ["HEALTHY 100/100", "Typst 0.15 \u00b7 Pandoc 3.7 \u00b7 images resolved \u00b7 citation keys present."],
    ["\u2713 verified", "Illich, I. (1971) \u2014 DOI metadata matches Crossref."],
    ["BAB I \u00b7 Pendahuluan", "typeset in Libertinus Serif, DOCX in sync."],
    ["192 KB + 49 KB", "built in 7.6s \u00b7 doctor 100/100."]
  ];
  const out = pipe2.querySelector("[data-pipe-out]");
  const buttons = pipe2.querySelectorAll("[data-pipe-stage]");
  const items = pipe2.querySelectorAll(".steps li");
  let current = 0, timer = null, resumeTimer = null, inView = false, pausedByClick = false;
  const render = (i, announce) => {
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
  const startLoop = () => {
    if (timer || !inView || pausedByClick || document.hidden || matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    timer = setInterval(() => render((current + 1) % outs.length, false), 2800);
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
