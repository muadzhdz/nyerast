# Lessons

Confirmed by a human. One row per lesson. Not a chat transcript. Not a glossary.

Route elsewhere when it fits: term → glossary.md, code ban → conventions.md, load-bearing design → adrs/.

| Date | Lesson | Do not |
|---|---|---|
| 2026-12-23 | In `templates/default/template.typ`, pass Pandoc metadata through Typst content blocks `[$field$]` plus `content-to-str(...)` instead of `"$field$"` string literals so double quotes and Typst syntax chars never crash PDF compilation. | Never interpolate free-text Pandoc metadata directly inside Typst `"..."` quotes. |
| 2026-12-23 | Always run `syncInternalResources` and pass explicit `--follow-up` or `--no-follow-ups` plus full review-pack verification before AEL delivery to avoid `delivery:delivery-gate-refused` or skill mirror drift. | Never edit `.agents/skills/nyerast/` directly or call `deliver` without recording follow-ups. |
| 2026-12-23 | When updating `lib/init.js`, snapshot pre-existing `cover.md`/`chapters/` before writing localized templates and guard `--force` so author prose is only overwritten with `--overwrite-author-files`. | Never overwrite existing author files on `--force` alone or clobber partial workspaces. |
| 2026-12-23 | Preserve JSONC comments and string URLs (`https://...`) with a character-level scanner in `lib/sync-hosts.js`, and skip internal resource sync when `packageRoot` is read-only. | Never strip JSONC comments with naive regexes or assume `packageRoot` is writable. |
| 2027-01-02 | Use Typst native `par(first-line-indent: (amount: ..., all: true))` with explicit `0cm` overrides on headings/cover/outlines/blocks instead of `#show list/enum/figure: it => it + par[]`, which emits trailing phantom paragraphs that trigger blank pages before `#pagebreak(weak: true)`. | Never append `+ par[]` inside Typst `#show` rules for block elements. |
| 2027-01-02 | Keep `images/` as the default scaffold directory in `templates/default/` and `lib/init.js`, while retaining legacy `gambar/` as a fallback in `build.js`, `watch.js`, and `bundle.py`. | Never remove legacy `gambar/` fallback support in build or watch pipelines. |
