# Live Preview in WordCraft (Experimental)

`nyerast live` provides an experimental live DOCX preview loop backed by [WordCraft](https://getartcraft.com/apps/wordcraft). As you edit your Markdown chapters, BibTeX bibliography, or `metadata.yml`, Nyerast compiles fast DOCX-only staging revisions and patches one staging document in place inside a single WordCraft instance, leaving any pre-existing user documents open untouched in their own windows.

## Core Rules

- **Markdown is the source of truth.** Keep all manuscript edits in `chapters/*.md`, `cover.md`, `metadata.yml`, and `references.bib`.
- **WordCraft is preview only.** Do not edit the document inside WordCraft during a live session, except to accept or reject tracked changes in `--review` mode.
- **One staging window.** Saves patch the open staging document in place. The default path never opens a second WordCraft window and never steals focus for a save.
- **Staging output is not the deliverable.** Live preview compiles into temporary rotating staging files (`<stem>-rN.docx`) and skips slow page-number resolution by default.
- **Run `nyerast build` for final deliverables.** Produce the publication-ready `Document.pdf` and `Document.docx` (or configured `output_name`) with `nyerast build` once authoring is complete.

## Requirements

- **WordCraft `0.22.x`** (the desktop app `wordcraft` on `PATH`; no other binary is needed). Nyerast talks to the app directly over its loopback control protocol (`wordcraft --control <port> --control-token-file <path>`), authenticated with a per-session ephemeral token. Other WordCraft versions are rejected with a clear message: the protocol is verified against 0.22 only, and the pre-0.22 `wordcraft-cli mcp --connect` bridge no longer exists upstream (in 0.22 `--connect` is deprecated and ignored, and that route can silently fall back to a headless session instead of the window you see).
- Set `WORDCRAFT_BIN` if the app is installed outside `PATH`. To attach to a WordCraft you started yourself with `--control <port> --control-token-file <path>`, pass `--port <port>` (or `--connect 127.0.0.1:<port>`) and set `WORDCRAFT_CONTROL_TOKEN_FILE` to that token file; without the token Nyerast cannot prove the listener is your WordCraft window and will not attach or launch a second instance.
- WordCraft is completely optional. `nyerast doctor` reports `wordcraft` as an optional capability and never fails when it is absent or outside the supported range. Regular builds (`nyerast build`, `nyerast pdf`, `nyerast docx`) do not require WordCraft.

## Usage

```sh
nyerast live [dir] [options]
nyerast live --review [dir]
```

### Options

| Option | Purpose |
| :--- | :--- |
| `--review` | Propose each save as native WordCraft tracked changes. Accept or reject them in WordCraft's Review tab, then save again. |
| `--agent <name>` | Name the agent staging edits are attributed to in review mode (see Agent Identity). |
| `--notify` | Send a generic OS notification when the session starts and ends. Off by default. |
| `--reload-only` | Explicit opt-in that always reloads new staging revisions. Reloading briefly opens a second WordCraft window, so it is never the default. |
| `--page-numbers` | Run `docx-pagenum.py` on live rebuilds. Skipped by default for fast turnaround (~0.8s vs ~3.4s). |
| `--debounce <ms>` | File-watch debounce delay in milliseconds (default: `350`). |
| `--port <port>` | Reuse an existing WordCraft control server on `127.0.0.1:<port>`, or launch one on that port. |
| `--connect <host:port>` | Attach only to an already-running loopback WordCraft control server (`127.0.0.1`, `localhost`, or `[::1]`). Never launches a new WordCraft instance. |
| `-h`, `--help` | Print usage and options. |

## Continuous Sessions

One session runs from an empty project to the final build in a single staging window:

- **Empty start**: In an empty directory, `nyerast live` creates a minimal template-shaped scaffold (`metadata.yml`, `cover.md`, `references.bib`, `chapters/01-start.md`) and opens the preview before any content is written. A non-empty directory without chapters is left untouched; run `nyerast init` there instead.
- **Micro-stages**: Write the cover, contents, chapters, tables, and bibliography in small saves. Each save patches the same window in place; directories created mid-session (`chapters/`, `images/`) are watched automatically.
- **Held resync**: A held change is retried in the same session once the source is fixed. Before patching, Nyerast validates the open document's text hash and undo depth against the moment the change was held; a direct edit or undo in between blocks the patch instead of anchoring against a changed document. Reload still happens only on your explicit choice or `--reload-only`.
- **Final build**: Run `nyerast build` for the deliverables at any point; the preview window stays open until you stop the session with Ctrl+C.
- **One session at a time**: An atomic per-user session lock (owner PID and start time, same behavior on Linux, macOS, and Windows) refuses a second `nyerast live` cleanly before any window opens. A lock left by a crashed session or a previous boot is recovered automatically.

## Agent Identity

Staging edits can carry the active agent's name, so review shows who proposed each change:

- **Precedence**: `--agent <name>`, then the MCP client name from the handshake (the MCP server passes it to live sessions it spawns), then the `NYERAST_AGENT` environment variable, then an explicit config alias (`NYERAST_AGENT_ALIAS`, or `agentAlias` in the nyerast config file under your config directory), then an environment heuristic that is always labeled `(guessed)`, then you (git `user.name`, then OS username).
- **Attribution scope**: The agent name is set only during each staging operation and your original author is restored immediately after, including when the operation fails. If the session crashes or the connection drops mid-operation, the original author is restored automatically on the next session.
- **Final metadata stays clean**: Track Changes authorship and document metadata are separate. Review attribution is preserved in the preview, while the final DOCX `creator`/`lastModifiedBy` metadata never carries the agent name.
- Direct edits without track changes carry no attribution; use `--review` to see revisions under the agent's name.

## Status and Notifications

The terminal shows a one-line session status (agent, patch count, duration, held state). On a TTY it updates in place; in pipes, CI, `NO_COLOR`, or `TERM=dumb` it prints plain lines with no ANSI sequences. `--notify` additionally sends a generic OS notification ("Live preview session started/ended") at session start and end only. It is off by default, fails silently, and is skipped in headless, SSH, and CI environments.

## How It Works

1. **Initial staging build**: Nyerast compiles a DOCX-only staging file (`skipPageNumbers: true` by default) inside a fresh temporary staging directory before touching WordCraft. If the initial build fails, no WordCraft instance or staging document is opened.
2. **Watch and coalesce**: Nyerast watches the project root, `chapters/`, `gambar/`, `images/`, `presets/`, and `locales/` for Markdown, BibTeX, YAML, CSL, Lua, and image edits. Saves are debounced and single-flight coalesced so two builds never run concurrently; edits arriving during an active build coalesce into a single follow-up rebuild.
3. **OOXML diff and in-place patching**: After each rebuild, `lib/docx-diff.js` fingerprints and compares the previous and new staging DOCX files. Sentence edits, heading text and level changes, new citations, bibliography entries with italic runs intact, lists, tables, images with captions, footnotes, equations, links, and formatted paragraphs are mapped to WordCraft control-protocol commands that patch the open staging document in the same window. TOC entries are refreshed with WordCraft's field update instead of patching the TOC copy of a heading.
4. **Held changes**: A change that cannot be patched with a guarantee is held instead of opening a second window. The terminal explains what was held and offers an explicit choice: hold it (default), or reload the preview now, which briefly opens a second window. Held classes include style-definition, header/footer, and section-geometry changes; table structure changes; image replacement; existing equation, footnote-text, field, comment, content-control, text-box, symbol, or embedded-object edits; unsupported paragraph properties; ambiguous anchors; and patch tool failures. Editing the Markdown source and saving again retries from the previous preview, so fixing or reverting the source can clear a hold without reloading.

> **Window behavior**: Default saves update the open staging document in place without opening or closing windows. A second window appears only when you explicitly choose reload for a held change, pass `--reload-only`, choose save-copy/discard for direct WordCraft edits, or reopen the preview after closing the staging document yourself.

## Review Mode

`nyerast live --review` proposes each save as WordCraft's own tracked changes, like reviewing an agent's code change:

1. Edit Markdown and save. The change appears in the same WordCraft window as tracked insertions, deletions, and formatting changes.
2. In WordCraft, open the **Review** tab and use **Accept**, **Reject**, **Accept All**, or **Reject All**. You can also step through changes with Next/Previous.
3. Save the Markdown file again (or touch it) so Nyerast can see the result. Accepting keeps the new preview; rejecting restores the previous preview exactly, including citations and bibliography entries. If you reject and the source is unchanged, Nyerast does not immediately re-propose the same change.
4. Resolve pending changes before the next save. While tracked changes are still pending, Nyerast holds new saves instead of stacking proposals on top of them.

Review mode is opt-in because tracked markup shows deleted text in the layout and every save needs a decision; the default mode is the clean final-layout preview. The startup log and `nyerast live --help` mention `--review` so it stays discoverable.

When Nyerast is embedded and an agent drives the session, the session handle resolves the pending proposal without a GUI click: `await session.acceptReview()` and `await session.rejectReview()` run WordCraft's native Accept All / Reject All over the session's own control connection, stop tracking, verify the result, and reconcile the preview immediately, with no extra save needed. Never resolve a proposal from a second control connection: the control server serves the one live session, and a competing connection can strand the proposal. Resolution refuses when nothing is pending, when the proposal was already resolved in WordCraft, or when direct edits were made during the review, and a result that cannot be verified leaves the proposal pending for the Review tab.

WordCraft 0.22 does not track inserted tables, pictures, footnotes, equations, or links, so Reject would not remove them. In review mode those changes are held with an explicit choice: hold, apply without review, or reload. Nyerast does not build its own approval UI; accept/reject always runs WordCraft's built-in commands.

## Safety Model

- **Single WordCraft instance**: Nyerast checks explicit `--connect`/`--port`, `WORDCRAFT_CONTROL_PORT`, and its loopback instance state file (mode `0600`; it carries the ephemeral token of the instance Nyerast launched so a later run can reattach) to reuse an already-running controllable instance. Authentication is challenge-response: the server must prove it holds the token before any command runs, so a different process occupying the port is rejected. If a WordCraft instance is already running without a reachable, authenticated control server, Nyerast refuses to launch a second instance and tells you how to close or connect to it.
- **Tracked staging document ownership**: Nyerast tracks the document IDs and staging paths it opened via `list_documents`. Only an explicit reload opens a new revision, verifies it is active, and closes Nyerast's own previous staging document with `force: true`. User documents are never modified or closed.
- **Clean session exit**: On `Ctrl+C`, `SIGTERM`, startup failure, or fatal error, Nyerast closes its own clean or Nyerast-patched staging document so no leftover staging window is left behind. If Nyerast launched WordCraft and no user documents remain open, it stops WordCraft and removes the staging directory. If pre-existing user documents are open in that instance, WordCraft stays open with those user documents untouched and only the staging document is closed. Shutdown fails closed: if the document list cannot be read, WordCraft is left open rather than stopped blind.
- **Recovery and Backstage guard**: Nyerast never clicks Restore or Discard on WordCraft's Recover page. If the Recover or Backstage screen blocks the document window, `nyerast live` stops with an explicit message asking you to choose **Continue without restoring** (or handle your recovered files) yourself before re-running.
- **Dirty-buffer protection**: Before patching, reloading, or closing an active staging document, Nyerast checks whether the preview was edited directly in WordCraft (via `dirty`, document text baseline, and undo depth). Accepting or rejecting tracked changes in review mode is not treated as a direct edit. Genuine direct edits are never silently discarded: in an interactive terminal you can keep the edited buffer open and pause live sync (default), save a timestamped rescue copy (`nyerast-wordcraft-edits-*.docx`) before reloading from Markdown, or explicitly discard the preview edits.
- **Failure resilience**: Invalid Markdown or Pandoc errors during a live session log a clear diagnostic, keep the previous staging preview active, and continue watching until you fix and save the file. If WordCraft closes mid-session, Nyerast detects the disconnect, stops watching, and cleans up with zero orphan processes.

## Platform Notes

- Control communication is restricted strictly to loopback addresses (`127.0.0.1`, `localhost`, `[::1]`) and every subprocess is spawned directly with argument arrays (no shell interpolation).
- Revision rotation (`<stem>-r1.docx`, `<stem>-r2.docx`, ...) with active-revision pinning keeps staging safe under Windows file locking.
- Deterministic orchestration, watcher coalescing, patch formatting, review resolution, held changes, instance reuse, ownership guards, dirty-buffer handling, and lifecycle cleanup are covered across Linux, macOS, and Windows CI. Live desktop GUI behavior has been exercised on Linux; macOS and Windows desktop GUI sessions should still be verified manually on target hardware.
