<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/nyerast-lockup-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="assets/nyerast-lockup-light.svg" />
    <img src="assets/nyerast-lockup-light.svg" alt="Nyerast" width="360" />
  </picture>
</p>

<p align="center">
  <a href="https://nyerast.pages.dev"><img src="https://img.shields.io/badge/docs-nyerast.pages.dev-111111?style=flat-square" alt="Website and documentation" /></a>
  <a href="https://www.npmjs.com/package/nyerast"><img src="https://img.shields.io/npm/v/nyerast?style=flat-square&color=cb3837&logo=npm" alt="npm version" /></a>
  <a href="https://github.com/muadzhdz/nyerast/actions/workflows/build.yml?query=branch%3Amain"><img src="https://img.shields.io/github/actions/workflow/status/muadzhdz/nyerast/build.yml?branch=main&style=flat-square&logo=github&label=CI%20(main)" alt="CI status" /></a>
  <a href="https://www.npmjs.com/package/nyerast"><img src="https://img.shields.io/npm/dw/nyerast?style=flat-square&label=downloads%2Fweek" alt="npm weekly downloads" /></a>
  <a href="https://github.com/muadzhdz/nyerast/releases"><img src="https://img.shields.io/github/v/release/muadzhdz/nyerast?style=flat-square&label=release" alt="Latest GitHub release" /></a>
  <a href="#mcp-integration"><img src="https://img.shields.io/badge/MCP-Native%202.0-8A2BE2?style=flat-square&logo=anthropic" alt="MCP server" /></a>
  <a href="https://typst.app/"><img src="https://img.shields.io/badge/Typst-0.14%2B-239DAD?style=flat-square&logo=typst&logoColor=white" alt="Typst 0.14+" /></a>
  <a href="LICENSE"><img src="https://img.shields.io/github/license/muadzhdz/nyerast?style=flat-square" alt="MIT License" /></a>
  <a href="https://ko-fi.com/muadzhdz"><img src="https://img.shields.io/badge/Ko--fi-Support-FF5E5B?style=flat-square&logo=ko-fi&logoColor=white" alt="Support on Ko-fi" /></a>
</p>

**Nyerast** is a zero-dependency Node.js CLI and native **Model Context Protocol (MCP)** server for compiling modular Markdown manuscripts into publication-ready **PDF (Typst)** and **Microsoft Word (Pandoc + OpenXML DOCX)** from a single source of truth.

Built for researchers, graduate students, engineers, and AI coding agents across **Linux, macOS, and Windows**.

## Highlights

- **Dual-Engine Parity**: Compile `Document.pdf` (Typst 0.14+, 0.15+ recommended) and `Document.docx` (Pandoc 3.7+ + Lua filter + `ElementTree` OpenXML post-processor) with synchronized margins, dual Roman/Arabic page numbering, and automated TOC/LOF/LOT handling.
- **Multi-Language Output (`en` + `id`)**: English defaults (`locales/doc/en.yml`) with full Indonesian regional support (`locales/doc/id.yml`), automatically inherited by institutional presets or overridden via `lang` in `metadata.yml`.
- **18 Built-In Presets**: 5 global English presets (`standard`, `academic-standard`, `thesis`, `ieee-paper`, `apa7-paper`) plus 13 Indonesian university & journal presets (`ui-skripsi`, `itb-ta`, `ugm-skripsi`, `its-skripsi`, `ipb-ppki`, `jurnal-uajy`, and more).
- **Thin Workspaces + `--eject-template`**: `nyerast init` scaffolds only your content (`metadata.yml`, `cover.md`, `chapters/`, `images/`, `references.bib`); customize layout internals only when you opt in via `--eject-template`.
- **Academic Quality Tooling**: Built-in `doctor`, Crossref DOI citation verification (`citations verify`), writing-pattern heuristic audit (`audit`), statistics (`stats`), document ingestion (`import`), and PDF guideline scanner (`preset scan`).
- **Native MCP Server & Academic Refinement Protocol**: 9 MCP tools (`nyerast_*`) plus a 4-pass academic prose refinement protocol in [docs/prompt.md](docs/prompt.md).

## Quickstart

### Docker (fastest)

Requires [Node.js 18+](https://nodejs.org/) and [Docker](https://docs.docker.com/get-docker/). Typst, Pandoc, and Python run inside the published image:

```sh
npm install -g nyerast
nyerast init my-thesis --preset thesis
cd my-thesis
nyerast build --docker
```

### Native

Requires [Node.js 18+](https://nodejs.org/), Typst 0.14+ (0.15+ recommended), Pandoc 3.7+, and Python 3. ImageMagick is optional. Run `nyerast setup` to install the toolchain, or `nyerast doctor` to check what is missing:

```sh
npm install -g nyerast
nyerast init my-thesis --preset thesis
cd my-thesis
nyerast doctor
nyerast build
```

Either path produces `Document.pdf` and `Document.docx` (customizable via `output_name` in `metadata.yml`). To run without a global installation, use `npx nyerast`.

## Core Commands

| Command | Purpose |
| :--- | :--- |
| `nyerast init <dir> [--preset <id>]` | Scaffold a thin academic document workspace (`--eject-template` to copy layout templates locally) |
| `nyerast build [dir]` | Compile both `Document.pdf` (Typst) and `Document.docx` (OpenXML) |
| `nyerast build --docker [dir]` | Compile inside the published `ghcr.io/muadzhdz/nyerast` image, no local Typst or Pandoc needed |
| `nyerast watch [dir]` | Watch Markdown/YAML/asset files and rebuild `Document.pdf` automatically |
| `nyerast view [dir]` | Open `Document.pdf` (or configured `output_name`) in the system PDF viewer |
| `nyerast clean [dir]` | Remove generated build artifacts and temporary directories |
| `nyerast bundle [dir]` | Package compiled PDF, DOCX, and Markdown sources into a zip archive |
| `nyerast setup [--docker \| --nix]` | Install the native toolchain, verify the Docker image, or write a project `flake.nix` |
| `nyerast preset list \| show \| apply \| diff \| scan` | Inspect, apply, compare, or extract formatting presets from a guideline PDF |
| `nyerast doctor [dir]` | Check dependencies, Markdown syntax, local images, and citation keys |
| `nyerast citations verify` | Verify DOI reachability and metadata against Crossref (`--offline` for air-gapped checks) |
| `nyerast audit [dir] [--strict]` | Analyze writing-pattern heuristics (sentence variance & clichés; not an AI detector) |
| `nyerast import <file>` | Convert DOCX/TXT/MD natively, or PDF/PPTX/XLSX with `pip install markitdown` |
| `nyerast stats [dir]` | Compute word count, chapters, tables, equations, citations, and estimated pages |
| `nyerast sync-hosts` | Register Nyerast MCP server & agent skills in Antigravity, Claude Code, Codex CLI, OpenCode, Kiro, Grok |
| `nyerast help` | Show all CLI commands and options |

## Nix

Write a project flake, enter it, then build with the pinned toolchain:

```sh
nyerast setup --nix
nix develop
nyerast build
```

## MCP Integration

Auto-register detected AI hosts (**Antigravity**, **Claude Code**, **Codex CLI**, **OpenCode**, **Kiro**, **Grok**) with `npx nyerast sync-hosts`, or add Nyerast manually to your MCP client configuration (supports MCP `initialize` protocol versions `2024-11-05`, `2025-03-26`, and `2025-06-18` with automatic fallback to `2024-11-05`):

```json
{
  "mcpServers": {
    "nyerast": {
      "command": "npx",
      "args": ["-y", "nyerast", "mcp"]
    }
  }
}
```

For **OpenAI Codex CLI** (`~/.codex/config.toml`), `npx nyerast sync-hosts` automatically writes the `[mcp_servers.nyerast]` block and installs the skill to `~/.codex/skills/nyerast/`:

```toml
[mcp_servers.nyerast]
command = "npx"
args = ["-y", "nyerast", "mcp"]
```

## Documentation

- [Website & Online Docs (`nyerast.pages.dev`)](https://nyerast.pages.dev/docs/) · [Getting Started](docs/getting-started.md)
- [Preset Guide](docs/preset-guide.md) · [Preset Sources & Verification Ledger](docs/preset-sources.md) · [Preset Schema](docs/preset-schema.md)
- [Metadata Schema](docs/metadata-schema.md) · [Template & Localization Guide](docs/template-guide.md)
- [AI Authoring & Humanizer Prompt](docs/prompt.md) · [Markdown Syntax Cheatsheet](docs/syntax-cheatsheet.md)
- [Cross-Platform Testing Matrix](docs/testing-matrix.md) · [Troubleshooting](docs/troubleshooting.md)
- [Migrating from `laporan-generator`](docs/migrations/from-laporan-generator.md) · [Changelog](CHANGELOG.md)
- [npm Publishing](docs/npm-publishing.md) · [Contributing](CONTRIBUTING.md)

## Support

Nyerast is free and open-source. If it saved you time on a thesis, paper, or report, you can optionally buy me a coffee via [Ko-fi](https://ko-fi.com/muadzhdz) (international) or [Saweria](https://saweria.co/muadzhdz) (Indonesia — *dukungan opsional untuk pengguna di Indonesia juga tersedia melalui Saweria*).

<p>
  <a href="https://ko-fi.com/muadzhdz"><img src="https://img.shields.io/badge/Ko--fi-Buy%20me%20a%20coffee-FF5E5B?style=flat-square&logo=ko-fi&logoColor=white" alt="Support on Ko-fi" /></a>
  <a href="https://saweria.co/muadzhdz"><img src="https://img.shields.io/badge/Saweria-Traktir%20Kopi%20(ID)-FAAD14?style=flat-square" alt="Support on Saweria" /></a>
</p>

## License

[MIT](LICENSE) © Mu'adz Hudzaifah
