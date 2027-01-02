"use strict";

(() => {
  const STORAGE_KEY = "nyerast-lang";

  const detectLang = () => {
    try {
      const saved = localStorage.getItem(STORAGE_KEY);
      if (saved === "en" || saved === "id") return saved;
    } catch {}
    const primary = ((navigator.languages && navigator.languages[0]) || navigator.language || "en").toLowerCase();
    return primary.startsWith("id") ? "id" : "en";
  };

  // Indonesian translations. English remains the static HTML source of truth
  // and is captured automatically before the first switch to ID.
  const ID = {
    // Shared navigation & chrome
    "skip": "Langsung ke konten",
    "nav.pipeline": "Alur",
    "nav.presets": "Preset",
    "nav.mcp": "MCP",
    "nav.limits": "Batasan",
    "nav.docs": "Dokumentasi",
    "nav.example": "Contoh",
    "nav.home": "Beranda",
    "nav.overview": "Ringkasan",
    "nav.commands": "Perintah",
    "nav.project": "Proyek",
    "nav.start": "Mulai",

    // Page titles
    "title.home": "Nyerast | Tulis Markdown. Hasil PDF dan DOCX.",
    "title.docs": "Ringkasan | Dokumentasi Nyerast",
    "title.commands": "Perintah | Dokumentasi Nyerast",
    "title.mcp": "MCP | Dokumentasi Nyerast",
    "title.404": "404 | Nyerast",

    // Hero
    "hero.metaLeft": "Markdown → PDF Typst + DOCX",
    "hero.metaRight": "v0.1.4 · CLI · MCP native",
    "hero.title": "Dari draf Markdown<br>ke <span class=\"accent\">karya siap terbit.</span>",
    "hero.sub": "Tulis skripsi, tugas akhir, atau paper dalam Markdown polos. Nyerast memeriksa strukturnya, memverifikasi sitasi, lalu menyusun PDF dan dokumen Word dari satu sumber.",
    "hero.seePipeline": "Lihat alurnya <span aria-hidden=\"true\">↓</span>",
    "hero.strip.presets": "<strong>18</strong> preset",
    "hero.strip.mcp": "<strong>9</strong> alat MCP",
    "hero.strip.doctor": "<strong>100/100</strong> doctor",
    "hero.strip.build": "<strong>7,6 dtk</strong> kompilasi",
    "hero.strip.scroll": "Gulir ↓",

    // Pipeline
    "how.eyebrow": "Alur kerja",
    "how.title": "Diperiksa dulu sebelum dikompilasi",
    "how.intro": "Pemeriksaan doctor dan verifikasi sitasi berjalan sebagai perintah terpisah, sehingga referensi rusak tertangkap sebelum kompilasi, bukan di tengah jalan. Ini simulasi alurnya; klik tahap mana pun untuk menjeda.",
    "how.s0.btn": "<span>01</span>Tulis",
    "how.s0.desc": "Bab tetap berupa Markdown polos di workspace yang ramping.",
    "how.s1.btn": "<span>02</span>Doctor",
    "how.s1.desc": "Dependensi, sintaks, gambar, dan kunci sitasi diperiksa lebih dulu.",
    "how.s2.btn": "<span>03</span>Sitasi",
    "how.s2.desc": "Metadata DOI diverifikasi ke Crossref sebelum kompilasi.",
    "how.s3.btn": "<span>04</span>Kompilasi",
    "how.s3.desc": "Typst menyusun PDF dan Pandoc menyusun DOCX dari satu sumber.",
    "how.s4.btn": "<span>05</span>Siap kirim",
    "how.s4.desc": "PDF untuk sidang atau publikasi, DOCX untuk revisi pembimbing.",

    // Example run / Receipt
    "receipt.eyebrow": "Contoh eksekusi",
    "receipt.title": "Angka yang bisa dicek, bukan klaim",
    "receipt.intro": "Dikompilasi langsung dengan nyerast 0.1.4 pada preset bawaan dengan menjalankan doctor, build, dan stats. Ganti bahasa EN/ID di atas untuk membandingkan keluaran preset thesis (EN) dan skripsi-4433 (ID).",
    "receipt.m.doctor": "Doctor",
    "receipt.m.time": "Waktu build",
    "receipt.m.timeVal": "7,6 dtk",
    "receipt.m.preset": "Preset",
    "receipt.m.outputs": "Keluaran",
    "receipt.drawer.label": "Pratinjau seluruh halaman PDF",

    // Presets
    "presets.eyebrow": "Preset",
    "presets.title": "18 preset dengan label jujur",
    "presets.intro": "Lima preset global berbahasa Inggris dan tiga belas preset kampus serta jurnal Indonesia. Preset adalah titik awal yang dicek dari pedoman, bukan jaminan mutlak: pastikan lagi ke aturan terbaru kampusmu, atau pindai PDF pedoman dengan <code>nyerast preset scan</code>. Klik baris preset untuk menyalin perintah <code>init</code>.",
    "presets.searchPh": "Cari preset — coba ui, jurnal, thesis…",
    "presets.filterAll": "Semua 18",
    "presets.filterGlobal": "Global · EN",
    "presets.filterId": "Indonesia · ID",
    "preset.standard": "Dokumen umum",
    "preset.academic-standard": "Makalah akademik",
    "preset.thesis": "Tesis / Skripsi (EN)",
    "preset.ieee-paper": "Paper IEEE 2 kolom",
    "preset.apa7-paper": "Paper format APA 7",
    "preset.skripsi-4433": "Skripsi, margin 4-4-3-3",
    "preset.ipb-ppki": "Pedoman PPKI IPB",
    "preset.jurnal-standar": "Jurnal ilmiah Indonesia",
    "preset.jurnal-uajy": "Jurnal UAJY",

    // Agents / MCP
    "agents.eyebrow": "Agen AI",
    "agents.title": "Jalankan nyerast dari coding agent",
    "agents.intro": "Server MCP native berisi 9 alat, sehingga agen membuat kerangka, mengecek naskah, memverifikasi sitasi, dan mengompilasi lewat perintah yang sama dengan yang kamu jalankan sendiri.",
    "agents.c1.h": "Doctor sebelum kompilasi",
    "agents.c1.p": "<code>nyerast doctor</code> mengecek dependensi, sintaks Markdown, jalur gambar, dan kunci sitasi dengan skor kesehatan.",
    "agents.c2.h": "Sitasi terverifikasi",
    "agents.c2.p": "<code>nyerast citations verify</code> mengecek status DOI dan metadata ke Crossref, lengkap dengan mode luring.",
    "agents.c3.h": "Audit dan statistik",
    "agents.c3.p": "Pemeriksaan heuristik pola tulisan dan statistik dokumen — ditegaskan bukan detektor AI.",
    "agents.fine": "Mendaftarkan server MCP pada host yang mendukung serta memasang skill agen di Antigravity / Claude Code / Codex / OpenCode / Kiro / Grok. <a href=\"docs/mcp/\">Baca dokumentasi MCP</a>.",

    // Limits & Release log
    "limits.eyebrow": "Batasan jujur",
    "limits.title": "Siap pakai, catatan, belum tersedia",
    "limits.t1.h": "<span class=\"dot full\" aria-hidden=\"true\"></span>Siap di v0.1.4",
    "limits.t1.l1": "PDF dan DOCX dari satu sumber Markdown di Linux / macOS / Windows",
    "limits.t1.l2": "18 preset dengan keluaran bahasa Inggris dan Indonesia",
    "limits.t1.l3": "Doctor, verifikasi sitasi Crossref, audit, statistik, dan impor dokumen",
    "limits.t1.l4": "Server MCP native dengan 9 alat",
    "limits.t1.l5": "Image Docker dan toolchain Nix flake",
    "limits.t2.h": "<span class=\"dot half\" aria-hidden=\"true\"></span>Berjalan dengan catatan",
    "limits.t2.l1": "Kompilasi lokal butuh Node 18+, Typst 0.14+ (disarankan 0.15+), Pandoc 3.7+, Python 3; mode Docker bebas instalasi lokal",
    "limits.t2.l2": "Preset mengikuti pedoman yang dipublikasikan; aturan kampusmu bisa berubah",
    "limits.t2.l3": "Kualitas impor PDF bergantung pada markitdown",
    "limits.t3.h": "<span class=\"dot empty\" aria-hidden=\"true\"></span>Belum tersedia",
    "limits.t3.l1": "Tidak ada editor daring; naskah tetap tersimpan di mesinmu sendiri",
    "limits.t3.l2": "Tidak ada jaminan preset otomatis lolos penguji; pemeriksaan memvalidasi hasil build, bukan penilaian sidang",
    "limits.t3.l3": "Fitur yang belum masuk rilis saat ini tidak diiklankan di sini",
    "notes.h": "Catatan rilis",
    "notes.r0": "Perbaikan halaman kosong Typst, folder baku images/, skor doctor 100/100 di seluruh 18 preset, dan situs dokumentasi dwibahasa.",
    "notes.r1": "Perbaikan pemakaian awal: panduan doctor, kepemilikan output Docker, dan panduan mulai cepat dua jalur.",
    "notes.r2": "Image Docker di GHCR dan dukungan setup Nix.",
    "notes.r3": "Kompatibilitas Typst 0.14 dan validasi versi di doctor.",
    "notes.r4": "Rilis ulang sebagai nyerast dengan dukungan bahasa Inggris, Indonesia, dan alat MCP native.",
    "notes.more": "Riwayat lengkap tersedia di <a href=\"https://github.com/muadzhdz/nyerast/blob/main/CHANGELOG.md\">CHANGELOG</a>.",

    // Footer
    "footer.tag": "Nyerast<br>Tulis Markdown. Hasil PDF + DOCX.",
    "footer.fine": "Lisensi MIT · Berjalan lokal · Nol dependensi",
    "footer.gettingStarted": "Mulai cepat",
    "footer.cheatsheet": "Panduan sintaks",
    "footer.troubleshooting": "Pemecahan masalah",
    "footer.releases": "Rilis",
    "footer.top": "Kembali ke atas ↑",

    // Docs shared
    "docs.searchBtn": "Cari <kbd>Ctrl K</kbd>",
    "docs.searchPh": "Cari perintah, flag…",
    "docs.searchClose": "Tutup pencarian",
    "docs.crumb.overview": "Dokumentasi | Ringkasan",
    "docs.crumb.commands": "Dokumentasi | Perintah",
    "docs.crumb.mcp": "Dokumentasi | MCP",

    // Docs Overview
    "docs.ov.h1": "Terbitkan dari Markdown polos",
    "docs.ov.lede": "Nyerast adalah CLI Node.js tanpa dependensi dan server MCP native yang mengompilasi naskah Markdown modular menjadi PDF via Typst dan dokumen Word via Pandoc dari satu sumber.",
    "docs.ov.install": "Instalasi",
    "docs.ov.installNote": "Kompilasi lokal membutuhkan Node 18+, Typst 0.14+ (disarankan 0.15+), Pandoc 3.7+, dan Python 3. Gunakan image Docker jika tidak ingin memasang toolchain lokal: <code>nyerast build --docker</code>.",
    "docs.ov.quickstart": "Mulai cepat",
    "docs.ov.qsNote": "Doctor dan verifikasi sitasi dijalankan sebelum kompilasi agar referensi rusak langsung tertangkap sejak awal.",
    "docs.ov.next": "Langkah berikutnya",
    "docs.ov.next1": "<a href=\"../docs/commands/\">Perintah</a> — daftar lengkap perintah dan flag di v0.1.4.",
    "docs.ov.next2": "<a href=\"../docs/mcp/\">MCP</a> — jalankan nyerast langsung dari coding agent.",

    // Docs Commands
    "docs.cmd.h1": "Perintah",
    "docs.cmd.lede": "Semua perintah di nyerast 0.1.4, dikelompokkan persis seperti keluaran <code>nyerast help</code>.",
    "docs.cmd.g1": "Kompilasi & Pratinjau",
    "docs.cmd.build": "Kompilasi dokumen menjadi PDF (Typst) sekaligus Word (DOCX).",
    "docs.cmd.pdf": "Kompilasi PDF menggunakan mesin Typst.",
    "docs.cmd.docx": "Kompilasi Microsoft Word (.docx) dengan penomoran halaman ganda.",
    "docs.cmd.view": "Buka Document.pdf di penampil PDF bawaan.",
    "docs.cmd.watch": "Pantau berkas proyek dan kompilasi ulang PDF setiap ada perubahan.",
    "docs.cmd.clean": "Hapus berkas hasil build dan direktori sementara.",
    "docs.cmd.g2": "Diagnostik & Kualitas Akademik",
    "docs.cmd.doctor": "Periksa dependensi, sintaks, gambar lokal, dan kunci sitasi. Alias: check.",
    "docs.cmd.audit": "Analisis heuristik pola tulisan. Bukan detektor AI. Alias: forensics.",
    "docs.cmd.citations": "Verifikasi keterjangkauan dan metadata DOI lewat API Crossref.",
    "docs.cmd.stats": "Hitung jumlah kata, bab, persamaan, dan estimasi halaman.",
    "docs.cmd.test": "Jalankan rangkaian pengujian otomatis.",
    "docs.cmd.g3": "Proyek & Preset",
    "docs.cmd.init": "Inisialisasi workspace dokumen akademik baru.",
    "docs.cmd.import": "Konversi berkas eksternal (DOCX, PDF, PPTX, XLSX) ke Markdown.",
    "docs.cmd.plist": "Tampilkan seluruh preset akademik dan jurnal yang tersedia.",
    "docs.cmd.pshow": "Tampilkan pengaturan margin, font, dan tata letak suatu preset.",
    "docs.cmd.papply": "Terapkan preset ke metadata.yml lokal.",
    "docs.cmd.pdiff": "Bandingkan dua preset, atau preset aktif terhadap target.",
    "docs.cmd.pvalidate": "Validasi definisi skema YAML preset.",
    "docs.cmd.pscan": "Ekstrak petunjuk tata letak dari PDF pedoman kampus/jurnal.",
    "docs.cmd.bundle": "Kemas PDF, DOCX, dan sumber Markdown ke dalam satu arsip zip.",
    "docs.cmd.g4": "Agen AI & Lingkungan",
    "docs.cmd.mcp": "Jalankan server stdio Model Context Protocol (MCP) native. Alias: server.",
    "docs.cmd.sync": "Sinkronkan server MCP dan skill ke Antigravity, Claude, Codex, OpenCode, Kiro, dan Grok.",
    "docs.cmd.setup": "Pasang dependensi sistem (Typst, Pandoc, ImageMagick). Mendukung --docker dan --nix.",
    "docs.cmd.uninstall": "Hapus integrasi host AI nyerast.",
    "docs.cmd.flags": "Flag umum",
    "docs.cmd.thFlag": "Flag",
    "docs.cmd.thDesc": "Deskripsi",
    "docs.flag.preset": "Pilih preset saat init (standard, thesis, ui-skripsi, …).",
    "docs.flag.title": "Tetapkan judul naskah saat init.",
    "docs.flag.author": "Tetapkan nama penulis utama saat init. Gunakan --author-id untuk NIM/NIP.",
    "docs.flag.inst": "Tetapkan institusi saat init. Pendamping: --faculty, --department, --year.",
    "docs.flag.lang": "Tetapkan bahasa keluaran dokumen saat init, menimpa bawaan preset.",
    "docs.flag.doctype": "Tetapkan mode dokumen saat init: thesis atau journal.",
    "docs.flag.lof": "Aktifkan Daftar Gambar saat init. Alias: --daftar-gambar.",
    "docs.flag.lot": "Aktifkan Daftar Tabel saat init. Alias: --daftar-tabel.",
    "docs.flag.eject": "Salin template.typ, docx.lua, reference.docx, dan gaya CSL ke folder lokal.",
    "docs.flag.force": "Perbarui berkas template lokal yang sudah ada bersama --eject-template.",
    "docs.flag.overwrite": "Timpa secara eksplisit berkas naskah penulis yang sudah ada saat init.",
    "docs.flag.hosts": "Daftar host dipisah koma untuk sync-hosts: antigravity, claude, codex, opencode, kiro, grok.",
    "docs.flag.strict": "Gagalkan audit bila skor heuristik pola tulisan melebihi 15.",
    "docs.flag.json": "Keluarkan hasil dalam format JSON yang mudah dibaca mesin.",
    "docs.flag.all": "Sertakan semua berkas Markdown atau semua host AI yang didukung.",
    "docs.flag.bib": "Gunakan berkas BibTeX kustom untuk verifikasi sitasi.",
    "docs.flag.offline": "Verifikasi sitasi hanya dari cache DOI lokal. Lihat --cache <file>.",
    "docs.flag.import": "Berkas tujuan dan mode penambahan (append) untuk import.",
    "docs.flag.docker": "Kompilasi atau setup di dalam image Docker resmi ghcr.io/muadzhdz/nyerast.",
    "docs.flag.nix": "Tulis flake.nix ke dalam proyek ini (setup --nix).",

    // Docs MCP
    "docs.mcp.h1": "Jalankan nyerast dari coding agent",
    "docs.mcp.lede": "Server MCP native dengan 9 alat, sehingga agen membuat kerangka, memeriksa naskah, memverifikasi sitasi, dan mengompilasi lewat perintah yang sama dengan CLI.",
    "docs.mcp.start": "Jalankan server",
    "docs.mcp.reg": "Daftarkan ke host AI",
    "docs.mcp.regNote": "Mendaftarkan server MCP pada host yang mendukung serta memasang skill agen di Antigravity / Claude Code / Codex / OpenCode / Kiro / Grok. Batasi host dengan <code>--hosts claude,codex</code>.",
    "docs.mcp.manual": "Konfigurasi klien MCP manual",
    "docs.mcp.tools": "Alat (9)",
    "docs.mcp.thTool": "Alat",
    "docs.mcp.thPurpose": "Fungsi",
    "docs.mcp.t1": "Inisialisasi workspace akademik baru lengkap dengan preset tata letak.",
    "docs.mcp.t2": "Audit dependensi, kunci sitasi yang hilang, jalur gambar lokal, dan sintaks.",
    "docs.mcp.t3": "Hitung jumlah kata, karakter, estimasi halaman, persamaan, dan sitasi.",
    "docs.mcp.t4": "Daftar semua preset atau inspeksi detail tata letak suatu preset.",
    "docs.mcp.t5": "Cari metadata Crossref, cek references.bib, atau ambil BibTeX dari DOI.",
    "docs.mcp.t6": "Kompilasi naskah menjadi PDF Typst dan DOCX OpenXML.",
    "docs.mcp.t7": "Konversi berkas eksternal DOCX, PDF, PPTX, XLSX, atau TXT ke Markdown.",
    "docs.mcp.t8": "Analisis heuristik pola tulisan; bukan detektor kepenulisan AI.",
    "docs.mcp.t9": "Verifikasi keterjangkauan dan metadata DOI ke Crossref.",
    "docs.mcp.callout": "<strong>CATATAN</strong> Naskah tetap tersimpan di mesinmu sendiri. Nyerast tidak memiliki editor daring.",

    // 404
    "e404.code": "Galat 404",
    "e404.h1": "Halaman ini tidak<br>pernah diterbitkan.",
    "e404.p": "Alamat yang kamu tuju tidak ada dalam naskah ini. Periksa kembali URL-nya, atau kembali ke halaman yang tersedia."
  };

  const DYNAMIC = {
    en: {
      copy: "Copy",
      copied: "Copied",
      selectCopy: "Select + copy",
      copySnippet: "Copy code snippet",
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
      ],
      tocLabel: "Contents",
      noResults: "No results",
      langAria: "Switch language to Indonesian",
      themeAria: "Toggle dark mode",
      specimen: {
        root: "my-thesis/",
        chapters: "5 files \u00b7 974 words",
        pdfHref: "assets/sample-thesis-en.pdf",
        pdfSize: "189 KB \u00b7 Typst",
        docxSize: "49 KB \u00b7 Pandoc",
        preset: "thesis",
        drawerMeta: "9 pages \u00b7 Cover \u2192 References",
        openPdf: "Open PDF (189 KB)",
        scrollHint: "Scroll sideways to inspect all 9 pages",
        prevAria: "Previous pages",
        nextAria: "Next pages",
        pages: [
          ["assets/specimen/en-01.webp", "Cover"],
          ["assets/specimen/en-02.webp", "Preface"],
          ["assets/specimen/en-03.webp", "Table of Contents"],
          ["assets/specimen/en-04.webp", "Chapter I \u00b7 Introduction"],
          ["assets/specimen/en-05.webp", "Chapter II \u00b7 Literature"],
          ["assets/specimen/en-06.webp", "Chapter III \u00b7 Methodology"],
          ["assets/specimen/en-07.webp", "Chapter IV \u00b7 Results"],
          ["assets/specimen/en-08.webp", "Chapter V \u00b7 Conclusion"],
          ["assets/specimen/en-09.webp", "References"]
        ]
      }
    },
    id: {
      copy: "Salin",
      copied: "Disalin",
      selectCopy: "Pilih + salin",
      copySnippet: "Salin cuplikan kode",
      showingPresets: (n) => `Menampilkan ${n} preset.`,
      presetCopied: "Init disalin",
      heroMeta: {
        npm: 'Lalu jalankan: <code>nyerast init my-thesis --preset ui-skripsi</code>',
        npx: 'Tanpa instalasi global — langsung jalan dengan Node 18+.',
        docker: 'Tanpa install Typst, Pandoc, atau Python lokal — berjalan di <code>ghcr.io/muadzhdz/nyerast</code>.'
      },
      pipeOuts: [
        ["[@illich1971]", "Pembelajaran mandiri tidak membutuhkan izin institusi."],
        ["HEALTHY 100/100", "Typst 0.15 \u00b7 Pandoc 3.7 \u00b7 gambar valid \u00b7 semua kunci sitasi cocok."],
        ["\u2713 terverifikasi", "Illich, I. (1971) \u2014 metadata DOI cocok dengan Crossref."],
        ["BAB I \u00b7 Pendahuluan", "tersusun dalam Libertinus Serif, DOCX sinkron."],
        ["176 KB + 47 KB", "selesai dalam 7,6 dtk \u00b7 doctor 100/100."]
      ],
      tocLabel: "Daftar isi",
      noResults: "Tidak ada hasil",
      langAria: "Ganti bahasa ke Inggris",
      themeAria: "Ganti mode gelap",
      specimen: {
        root: "skripsi-saya/",
        chapters: "5 berkas \u00b7 816 kata",
        pdfHref: "assets/sample-skripsi-id.pdf",
        pdfSize: "176 KB \u00b7 Typst",
        docxSize: "47 KB \u00b7 Pandoc",
        preset: "skripsi-4433",
        drawerMeta: "9 halaman \u00b7 Sampul \u2192 Daftar Pustaka",
        openPdf: "Buka PDF (176 KB)",
        scrollHint: "Geser ke samping untuk melihat seluruh 9 halaman",
        prevAria: "Halaman sebelumnya",
        nextAria: "Halaman berikutnya",
        pages: [
          ["assets/specimen/id-01.webp", "Sampul"],
          ["assets/specimen/id-02.webp", "Kata Pengantar"],
          ["assets/specimen/id-03.webp", "Daftar Isi"],
          ["assets/specimen/id-04.webp", "BAB I \u00b7 Pendahuluan"],
          ["assets/specimen/id-05.webp", "BAB II \u00b7 Tinjauan Pustaka"],
          ["assets/specimen/id-06.webp", "BAB III \u00b7 Metodologi"],
          ["assets/specimen/id-07.webp", "BAB IV \u00b7 Hasil"],
          ["assets/specimen/id-08.webp", "BAB V \u00b7 Penutup"],
          ["assets/specimen/id-09.webp", "Daftar Pustaka"]
        ]
      }
    }
  };

  let current = detectLang();
  const listeners = new Set();

  const applyDom = (lang) => {
    document.documentElement.lang = lang;
    const titleKey = document.documentElement.dataset.i18nTitle;
    if (titleKey) {
      if (!document.documentElement.dataset.i18nEnTitle) {
        document.documentElement.dataset.i18nEnTitle = document.title;
      }
      document.title = lang === "id" && ID[titleKey] ? ID[titleKey] : document.documentElement.dataset.i18nEnTitle;
    }

    document.querySelectorAll("[data-i18n]").forEach((el) => {
      const key = el.dataset.i18n;
      if (el.dataset.i18nEn === undefined) el.dataset.i18nEn = el.textContent;
      el.textContent = lang === "id" && ID[key] !== undefined ? ID[key] : el.dataset.i18nEn;
    });

    document.querySelectorAll("[data-i18n-html]").forEach((el) => {
      const key = el.dataset.i18nHtml;
      if (el.dataset.i18nEnHtml === undefined) el.dataset.i18nEnHtml = el.innerHTML;
      el.innerHTML = lang === "id" && ID[key] !== undefined ? ID[key] : el.dataset.i18nEnHtml;
    });

    document.querySelectorAll("[data-i18n-placeholder]").forEach((el) => {
      const key = el.dataset.i18nPlaceholder;
      if (el.dataset.i18nEnPh === undefined) el.dataset.i18nEnPh = el.getAttribute("placeholder") || "";
      el.setAttribute("placeholder", lang === "id" && ID[key] !== undefined ? ID[key] : el.dataset.i18nEnPh);
    });

    document.querySelectorAll("[data-i18n-aria]").forEach((el) => {
      const key = el.dataset.i18nAria;
      if (el.dataset.i18nEnAria === undefined) el.dataset.i18nEnAria = el.getAttribute("aria-label") || "";
      el.setAttribute("aria-label", lang === "id" && ID[key] !== undefined ? ID[key] : el.dataset.i18nEnAria);
    });

    document.querySelectorAll("[data-lang-toggle]").forEach((btn) => {
      btn.setAttribute("aria-pressed", String(lang === "id"));
      btn.setAttribute("aria-label", DYNAMIC[lang].langAria);
      const enSpan = btn.querySelector('[data-lang-opt="en"]');
      const idSpan = btn.querySelector('[data-lang-opt="id"]');
      if (enSpan) enSpan.classList.toggle("active", lang === "en");
      if (idSpan) idSpan.classList.toggle("active", lang === "id");
    });

    document.querySelectorAll("[data-theme-toggle]").forEach((btn) => {
      btn.setAttribute("aria-label", DYNAMIC[lang].themeAria);
    });
  };

  const setLang = (next, persist = true) => {
    const lang = next === "id" ? "id" : "en";
    current = lang;
    if (persist) {
      try { localStorage.setItem(STORAGE_KEY, lang); } catch {}
    }
    applyDom(lang);
    listeners.forEach((fn) => fn(lang));
  };

  window.nyerastI18n = {
    getLang: () => current,
    setLang,
    d: () => DYNAMIC[current],
    onChange: (fn) => { listeners.add(fn); }
  };

  document.querySelectorAll("[data-lang-toggle]").forEach((btn) => {
    btn.addEventListener("click", () => setLang(current === "id" ? "en" : "id", true));
  });

  window.addEventListener("storage", (e) => {
    if (e.key !== STORAGE_KEY) return;
    setLang(e.newValue === "id" ? "id" : e.newValue === "en" ? "en" : detectLang(), false);
  });

  applyDom(current);
})();
