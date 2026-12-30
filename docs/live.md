# Live Preview in WordCraft (Experimental)

`nyerast live` provides an experimental live DOCX preview loop backed by [WordCraft](https://getartcraft.com/apps/wordcraft). As you edit your Markdown chapters, BibTeX bibliography, or `metadata.yml`, Nyerast compiles fast DOCX-only staging revisions and keeps one staging document in sync inside a single WordCraft instance (leaving any pre-existing user documents open untouched in their own windows).

## Core Rules

- **Markdown is the source of truth.** Keep all manuscript edits in `chapters/*.md`, `cover.md`, `metadata.yml`, and `references.bib`.
- **WordCraft is preview only.** Do not edit the document inside WordCraft during a live session.
- **Staging output is not the deliverable.** Live preview compiles into temporary rotating staging files (`<stem>-rN.docx`) and skips slow page-number resolution by default.
- **Run `nyerast build` for final deliverables.** Produce the publication-ready `Document.pdf` and `Document.docx` (or configured `output_name`) with `nyerast build` once authoring is complete.

## Requirements

- **WordCraft `>= 0.19.0`** with both `wordcraft` (desktop app) and `wordcraft-cli` (MCP bridge) on `PATH`.
- Set `WORDCRAFT_BIN` and `WORDCRAFT_CLI_BIN` if the binaries are installed outside `PATH`.
- WordCraft is completely optional. `nyerast doctor` reports `wordcraft` and `wordcraft-cli` as optional capabilities and never fails when they are absent. Regular builds (`nyerast build`, `nyerast pdf`, `nyerast docx`) do not require WordCraft.

## Usage

```sh
nyerast live [dir] [options]
```

### Options

| Option | Purpose |
| :--- | :--- |
| `--reload-only` | Escape hatch that always reloads new staging revisions instead of applying granular patches. |
| `--page-numbers` | Run `docx-pagenum.py` on live rebuilds. Skipped by default for fast turnaround (~0.8s vs ~3.4s). |
| `--debounce <ms>` | File-watch debounce delay in milliseconds (default: `350`). |
| `--port <port>` | Reuse an existing WordCraft control server on `127.0.0.1:<port>`, or launch one on that port. |
| `--connect <host:port>` | Attach only to an already-running loopback WordCraft control server (`127.0.0.1`, `localhost`, or `[::1]`). Never launches a new WordCraft instance. |
| `-h`, `--help` | Print usage and options. |

## How It Works

1. **Initial staging build**: Nyerast compiles a DOCX-only staging file (`skipPageNumbers: true` by default) inside a fresh temporary staging directory before touching WordCraft. If the initial build fails, no WordCraft instance or staging document is opened.
2. **Watch and coalesce**: Nyerast watches the project root, `chapters/`, `gambar/`, `images/`, `presets/`, and `locales/` for Markdown, BibTeX, YAML, CSL, Lua, and image edits. Saves are debounced and single-flight coalesced so two builds never run concurrently; edits arriving during an active build coalesce into a single follow-up rebuild.
3. **OOXML diff and formatted patching**: After each rebuild, `lib/docx-diff.js` fingerprints and compares the previous and new staging DOCX files. Small plain-paragraph edits (`replaceText`, `replaceParagraph`, `insertParagraph`, `deleteParagraph`) are mapped to WordCraft MCP tool calls with full run formatting (`bold`, `italic`, `underline`, `strike`, `smallCaps`, `caps`, `vertAlign`, character styles, and paragraph styles) so formatted runs such as italic titles in bibliography entries remain italic.
4. **Automatic reload fallback**: Whenever a change involves unsupported run formatting, structural parts (styles, relationships, headers, footers), tables, math, images, fields, footnotes, comments, tracked changes, ambiguous anchors, or a failed tool call, Nyerast falls back to opening the freshly compiled staging revision rather than typing unformatted plain text.

> **Window behavior**: Patch edits update the open staging document in place without opening or closing windows. Because WordCraft opens one window per document and offers no in-place reload, a reload save briefly opens the new staging revision in its own WordCraft window and verifies it is active before closing the previous staging window, so a brief extra window or focus change can be visible on reload saves.

## Safety Model

- **Single WordCraft instance**: Nyerast checks explicit `--connect`/`--port`, `WORDCRAFT_CONTROL_PORT`, its loopback instance state file, running `wordcraft --control <port>` processes, and WordCraft control-key filenames (names only; key contents are never read) to reuse an already-running controllable instance. WordCraft desktop opens one window per document within that single instance, so your live session keeps one staging document while pre-existing user documents stay open untouched in their own windows. If a WordCraft instance is already running without a reachable control server, Nyerast refuses to launch a second instance and tells you how to close or connect to it.
- **Tracked staging document ownership**: Nyerast tracks the document IDs and staging paths it opened via `list_documents`. During revision reloads, Nyerast opens the new revision, verifies it is active, and calls `file.closeDocument` with `force: true` exclusively for its own previous staging document. User documents are never modified or closed.
- **Clean session exit**: On `Ctrl+C`, `SIGTERM`, startup failure, or fatal error, Nyerast closes its own clean or Nyerast-patched staging document so no leftover staging window is left behind. If Nyerast launched WordCraft and no user documents remain open, it stops WordCraft and removes the staging directory. If pre-existing user documents are open in that instance, WordCraft stays open with those user documents untouched in their own windows and only the staging document is closed.
- **Recovery and Backstage guard**: Nyerast never clicks Restore or Discard on WordCraft's Recover page. If the Recover or Backstage screen blocks the document window, `nyerast live` stops with an explicit message asking you to choose **Continue without restoring** (or handle your recovered files) yourself before re-running.
- **Dirty-buffer protection**: Before patching, reloading, or closing an active staging document, Nyerast checks whether the preview was edited directly in WordCraft (via `dirty`, document text baseline, and undo depth). If direct edits are detected (including an accidental keystroke if a newly opened revision window takes focus), Nyerast warns you with the exact detection signals and never silently discards them. In an interactive terminal you can keep the edited buffer open and pause live sync (default), save a timestamped rescue copy (`nyerast-wordcraft-edits-*.docx`) before reloading from Markdown, or explicitly discard the preview edits.
- **Failure resilience**: Invalid Markdown or Pandoc errors during a live session log a clear diagnostic, keep the previous staging preview active, and continue watching until you fix and save the file. If WordCraft closes mid-session, Nyerast detects the disconnect, stops watching, and cleans up with zero orphan processes.

## Platform Notes

- Control communication is restricted strictly to loopback addresses (`127.0.0.1`, `localhost`, `[::1]`) and every subprocess is spawned directly with argument arrays (no shell interpolation).
- Revision rotation (`<stem>-r1.docx`, `<stem>-r2.docx`, ...) with active-revision pinning keeps staging safe under Windows file locking.
- Deterministic orchestration, watcher coalescing, patch formatting, instance reuse, ownership guards, dirty-buffer handling, and lifecycle cleanup are covered across Linux, macOS, and Windows CI. Live desktop GUI behavior has been exercised on Linux; macOS and Windows desktop GUI sessions should still be verified manually on target hardware.
