<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset=".github/assets/logo-dark.svg" />
  <source media="(prefers-color-scheme: light)" srcset=".github/assets/logo-light.svg" />
  <img alt="Ginko (四杏)" src=".github/assets/logo-light.svg" width="312" />
</picture>

<p><strong>The open-source multi-identity daily browser with a native MCP agent control plane.</strong></p>

<p>
  <a href="https://github.com/singo27/ginko/releases/latest"><img alt="Latest Release" src="https://img.shields.io/github/v/release/singo27/ginko?style=flat-square&label=release&color=181A1F" /></a>
  <a href="https://github.com/singo27/ginko/actions/workflows/test.yml"><img alt="CI Status" src="https://img.shields.io/github/actions/workflow/status/singo27/ginko/test.yml?branch=main&style=flat-square&label=CI" /></a>
  <a href="https://github.com/singo27/ginko/releases"><img alt="Platforms" src="https://img.shields.io/badge/platform-macOS%20%7C%20Windows%20%7C%20Linux-5B9BFF?style=flat-square" /></a>
  <a href="#connect-your-ai-mcp"><img alt="MCP Support" src="https://img.shields.io/badge/MCP-Streamable%20HTTP%20%26%20stdio-38C98D?style=flat-square" /></a>
  <a href="LICENSE"><img alt="License: MPL-2.0" src="https://img.shields.io/github/license/singo27/ginko?style=flat-square&color=7B7BFF" /></a>
</p>

<p>
  <a href="#download">Download</a> ·
  <a href="#why-ginko">Why Ginko</a> ·
  <a href="#connect-your-ai-mcp">Connect AI (MCP)</a> ·
  <a href="#architecture">Architecture</a> ·
  <a href="#plugin-development">Plugins</a> ·
  <a href="#build-from-source">Build from Source</a>
</p>

<p>
  <strong>English</strong> · <a href="README.zh-CN.md">简体中文</a>
</p>

</div>

---

**Ginko** (四杏) is a desktop browser built for people who run multiple isolated accounts every day and want external AI agents (**Claude Code**, **Codex**, **Cursor**, **Antigravity**, or any MCP client) to collaborate safely inside the same browser.

It puts **human browsing and security first**: physically isolated Chromium partitions, instant human reclaim on live tabs, progressive per-session grants, 6-field confirmation cards, hash-chained audit logs, and an Ed25519-signed full-stack plugin sandbox — with **zero built-in LLM calls**.

## Download

Pre-built desktop installers are published on [GitHub Releases](https://github.com/singo27/ginko/releases/latest) with `SHA256SUMS.txt` verification checksums:

| Platform | Package | Notes |
| --- | --- | --- |
| **macOS** (Apple Silicon) | `Ginko-<ver>-arm64.dmg` | Ad-hoc deep-signed; see Gatekeeper note below |
| **Windows** (x64) | `Ginko-<ver>-x64-setup.exe` · `Ginko-<ver>-x64-portable.exe` | NSIS installer or standalone portable build |
| **Linux** (x64) | `Ginko-<ver>-x86_64.AppImage` · `Ginko-<ver>-amd64.deb` | Universal AppImage or Debian/Ubuntu package |

> [!NOTE]
> **macOS first-launch tip**: Current releases are ad-hoc signed and not yet Apple-notarized. After dragging `Ginko.app` into `/Applications`, if macOS Gatekeeper blocks launch, run once:
> ```sh
> xattr -cr /Applications/Ginko.app
> ```
> Or approve it via **System Settings → Privacy & Security → Open Anyway**.

## Why Ginko?

- **First-Class Multi-Identity Isolation** — Each identity owns a dedicated Chromium partition (`Partitions/session/<id>/`), isolated cookies, storage, cache, proxy, permissions, bookmarks, history, and per-site zoom. Ten color anchors, cross-identity URL paste routing guards, a local encrypted password vault (`safeStorage`), and one-click Chrome migration make it practical as a daily browser.
- **Human-in-the-Loop Co-Browsing** — Lend a live tab to an agent or let it operate in off-screen background tabs (OSR) with a live read-only mirror. A translucent shield covers lent tabs; clicking anywhere reclaims control synchronously without dropping in-flight state.
- **Progressive Trust & Auditable Control Plane** — Everything goes through a single `ControlGate` with 100% capability parity. Start from 0 pre-grants or a starter preset; out-of-scope actions raise 6-field single-use CAS confirmation cards, writes pass through CDP `Fetch` write-endpoint gates, snapshots/screenshots mask sensitive inputs, and every non-read action writes to an append-only hash-chained audit log.
- **Zero Built-In Model, Pure Core** — Ginko embeds no AI chat sidebar, no model SDK, and no cloud sync. Bring whichever external coding or desktop agent harness you already trust.
- **Signed Full-Stack Plugin Sandbox** — Extend Ginko without patching the core. Ed25519-verified packages render isolated `ginko-pkg://<id>/` views in cookie-free memory partitions and run out-of-process companions that dynamically register `<pkg>_*` MCP tools and `skills/*.md` playbooks. Companion crashes never disrupt browsing or tab reclaim.

| Category | How Ginko Differs |
| --- | --- |
| **Everyday browsers** (Chrome / Arc) | Native multi-identity isolation with color anchors + cross-paste guards, 100% MCP control plane, and a signed full-stack plugin host |
| **Headless agent browsers** | Built for persistent human-signed-in identities with synchronous reclaim, scoped Grants, write-endpoint gates, and zero model coupling |
| **Fingerprint / RPA tools** | Clean per-identity proxies and environment consistency without fingerprint spoofing or fake human-input simulation |

## Connect Your AI (MCP)

Ginko exposes **45 external MCP tools** (plus 5 companion-only primitives, dynamic `<pkg>_*` plugin tools, MCP `prompts/*`, `resources/*`, and Tasks) over local loopback **Streamable HTTP** (`127.0.0.1:47821/mcp`) and a zero-Node-dependency **stdio bridge** (`ginko mcp`).

### 1. Pair in 30 Seconds (Streamable HTTP)

1. Open Ginko → **Settings → Agent Pairing & Grants** (or click the Start Page banner) and create a pairing token.
2. Either paste the built-in **one-click AI Setup Prompt** directly into your agent, or add this block to your MCP client (`Claude Code`, `Codex`, `Cursor`, `Antigravity`, etc.):

```json
{
  "mcpServers": {
    "ginko": {
      "url": "http://127.0.0.1:47821/mcp",
      "headers": {
        "Authorization": "Bearer <your-pairing-token>"
      }
    }
  }
}
```

3. Once the live handshake turns green, choose a starter grant preset (**Read-Only**, **Allow Page Actions**, or **Strict 0-Grant**).

<details>
<summary><strong>Stdio compatibility bridge &amp; CLI (<code>ginko mcp</code> / <code>ginko skill sync</code>)</strong></summary>

Install the `ginko` CLI to `PATH` from **Settings → Agent Pairing & Grants**, then configure stdio-only clients:

```json
{
  "mcpServers": {
    "ginko": {
      "command": "ginko",
      "args": ["mcp"],
      "env": {
        "GINKO_PAIRING_TOKEN": "<your-pairing-token>"
      }
    }
  }
}
```

Useful CLI commands:

```sh
ginko mcp status         # Inspect local MCP HTTP/socket status (never prints tokens)
ginko skill status       # Detect local agent skill directories (Claude/Codex/Cursor/Antigravity)
ginko skill sync --yes   # Explicitly sync the thin Ginko Router Skill to detected directories
```

</details>

> [!TIP]
> **Local-only security**: The HTTP endpoint binds strictly to `127.0.0.1`, validates `Host`, rejects browser `Origin` headers (zero CORS), and persists only a SHA-256 hash of your pairing token. Override or disable the port with `GINKO_MCP_HTTP_PORT=<port|off>`, or revoke any client instantaneously in Settings.

## Architecture

```mermaid
flowchart LR
  Clients["External MCP Clients<br/>Claude Code · Codex · Cursor · Antigravity"]
  Main["Electron Main Process<br/>Bedrock · 16 Cordis Plugins · ControlGate · Audit · Store"]
  Shell["Shell UI (Vue 3 + Tailwind v4)<br/>chrome · overlay · notice"]
  Pages["Isolated Identity Pages<br/>Partitions/session/&lt;id&gt; · Probe · OSR"]
  PkgUI["Sandboxed Plugin Views<br/>ginko-pkg://&lt;id&gt;/ (memory-only)"]
  Companion["Companion Processes<br/>CompanionHost · plugin-data/&lt;id&gt;/"]

  Clients -- "Loopback HTTP :47821/mcp<br/>or ginko mcp (UDS/Pipe)" --> Main
  Main -- "Narrow IPC" --> Shell
  Main -- "CDP + Page Probe" --> Pages
  Main -- "window.ginkoPlugin" --> PkgUI
  Main <-- "Loopback MCP &lt;pkg&gt;.*<br/>Read-only Primitives" --> Companion
```

### Monorepo Topology

Dependencies strictly flow in one direction and are enforced by `dependency-cruiser` and `oxlint`:

```text
{packages/desktop-contracts, packages/cordis} ──▶ packages/browser-core ──▶ packages/control-plane ──▶ apps/desktop
```

| Path | Responsibility |
| --- | --- |
| `apps/desktop/` | Electron host, Vue 3 shell, MCP server/CLI bridge, `ginko-pkg://` container, and E2E self-tests |
| `apps/store-web/` | Static Ed25519-signed plugin store web frontend |
| `packages/desktop-contracts/` | Zero-dependency protocol types, manifest validators, and plugin bridge contracts (`@ginko/desktop-contracts`) |
| `packages/cordis/` | Lightweight reversible plugin composition runtime for the host |
| `packages/browser-core/` | Multi-identity session, tab, lease, and domain state models |
| `packages/control-plane/` | Capability catalog, `ControlGate`, Grants, confirmation cards, write gate, and audit chain |
| `examples/hello-plugin/` | Zero-dependency full-stack reference plugin (`hello@1.0.0`) |

## Plugin Development

Build full-stack plugins (sandboxed UI + companion process + dynamic `<pkg>_*` MCP tools + `skills/*.md`) against [`@ginko/desktop-contracts`](packages/desktop-contracts/README.md) and start from the zero-dependency reference in [`examples/hello-plugin`](examples/README.md).

Mount your local packages into Ginko's dev-mode signed store with live reload:

```sh
GINKO_DEV_PACKAGES_DIR=/path/to/packages \
GINKO_DEV_PLUGINS_DIR=/path/to/plugins \
pnpm run dev
```

## Build from Source

**Prerequisites**: `Node.js >= 24.0.0` (built-in `node:sqlite`) and `pnpm >= 11.0.0`.

```sh
pnpm install && pnpm run setup    # Install dependencies, git hooks & environment check
pnpm run build && pnpm run start  # Build @ginko/desktop-contracts + desktop bundle and launch Ginko
pnpm run dev                      # Launch isolated Ginko-Dev with built-in signed store & HMR
```

### Common Commands

| Command | Description |
| --- | --- |
| `pnpm run check` | Unified quality gate: docs, capabilities, packages, host, UI rules, depcruise, lint, format, typecheck & unit tests (`--only=typecheck\|lint\|test`) |
| `pnpm run check:all` | Full gate + build + silent 3-phase real-Electron self-test (`m1:check`) |
| `pnpm run m1:check` / `m1:report` | Silent real-browser verification (`m1:check:show` to display window) and acceptance report (`--full` includes stress & bench) |
| `pnpm run dist:{mac,win,linux,deb}` | Build clean native desktop installers locally (zero bundled plugins, includes MPL-2.0 notices) |

## Documentation

| Document | Topic |
| --- | --- |
| [`docs/overview.md`](docs/overview.md) | One-page architecture & principles summary |
| [`docs/README.md`](docs/README.md) | Complete documentation map & task routing |
| [`docs/product/product-design.md`](docs/product/product-design.md) | Product positioning, 7 principles, scenarios (S1–S17) & non-goals |
| [`docs/design/architecture.md`](docs/design/architecture.md) | Three invariants, multi-process isolation, storage layout & data flows |
| [`docs/design/02-control/mcp-protocol.md`](docs/design/02-control/mcp-protocol.md) | MCP transport, 48 static tools, Tasks & error codes |
| [`docs/design/02-control/security.md`](docs/design/02-control/security.md) | Threat model & explicit security boundaries |
| [`docs/state/status.md`](docs/state/status.md) | Live roadmap, verified metrics & open items |

## Contributing, Security & License

- **Contributing**: Read [`AGENTS.md`](AGENTS.md) and [`CONTRIBUTING.md`](CONTRIBUTING.md). All PRs are gated by `pnpm run check` and `.githooks`.
- **Security**: Please report vulnerabilities privately via [GitHub Security Advisories](https://github.com/singo27/ginko/security/advisories/new) — see [`SECURITY.md`](SECURITY.md).
- **License**: [Mozilla Public License 2.0 (MPL-2.0)](LICENSE). Independent signed plugins interacting over `ginko-pkg://` and loopback MCP run as separate archives/processes and may use their own licenses.
