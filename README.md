<div align="center">

# MitsuCode

**AI Vibe-Coding & Security Engineering Agent in your terminal.**

Hyper-speed code generation • Live auto-fix • Parallel git worktrees • Built-in OSINT, Pentest & Red-Team suite

<p align="center">
  <img src="https://img.shields.io/badge/release-v1.1.0-E11D48?style=flat-square" alt="Release v1.1.0" />
  <a href="./LICENSE"><img src="https://img.shields.io/badge/license-MIT-18181B?style=flat-square" alt="License MIT" /></a>
  <img src="https://img.shields.io/badge/runtime-Bun%20%2F%20TypeScript-F43F5E?style=flat-square" alt="Bun / TypeScript" />
  <img src="https://img.shields.io/badge/models-Cloud%20%2B%20Ollama%20%2F%20vLLM-38BDF8?style=flat-square" alt="Cloud + Ollama / vLLM" />
  <img src="https://img.shields.io/badge/i18n-Multi--Language%20(63%20locales)-10B981?style=flat-square" alt="Multi-Language" />
</p>

</div>

---

**MitsuCode** is a local terminal AI agent built first and foremost for **hyper-speed vibe-coding** — taking you from prompt to verified, tested code in the fewest possible turns — paired with a built-in **OSINT, AppSec, and authorized pentesting engine**. Built as an open-source hard fork of [OpenCode](https://github.com/anomalyco/opencode) (MIT), MitsuCode adds a 0-token symbol indexer (`/map`), live dev-server error auto-fixing (`/live`), parallel git worktree execution (`/swarm`), local OpenAI-compatible LLM routing, full multi-language support (`auto` + all 63 OpenCode locales via `/lang`), and a subpixel 3D-lit Braille katana backdrop (`/katana`).

> **v1.1.0** — Ships with the full Vibe-Coding suite (`/undo`, `/redo`, `/spec`, `/watch-comments`, `/db`, `/duel`, `/peek`, `/ci-fix`, `/pr`, `/memory`, `/map`, `/sprint`, `/live`, `/swarm`), Red-Team & AppSec tools (`/proxy`, `/fuzz`, `/rev`, `/cloud`, `/pcap`, `/report html`, `/rule`, `/osint`, `/pentest`), `/voice` with clickable mic button, `/cost` X-Ray & TPM gauge, Unix-pipe mode, and Homebrew / Scoop / AUR release packages.

<!-- Drop a terminal screenshot at ./assets/tui-preview.png and uncomment below:
<p align="center">
  <img src="./assets/tui-preview.png" alt="MitsuCode TUI" width="880" />
</p>
-->

---

## What it does

### 1. Vibe-Coding at full speed

```text
/sprint Add JWT refresh rotation with unit tests and fix any failing typechecks
```

| Stage | What MitsuCode does |
| :--- | :--- |
| **Map** | Indexes workspace symbols with `/map` (respects `.gitignore`, mtime-cached, capped at `<= 1800` tokens) so the model navigates large repos instantly. |
| **Scaffold** | Generates full project skeletons with `MITSU.md` and `.env.example` in one shot via `/blueprint` (protected by `GUARD` on non-empty directories). |
| **Build** | Runs parallel read-only tool batches and applies atomic multi-file changes in a single turn with `multi_edit`, tracking live `TTFT` and `tok/s`. |
| **Swarm** | Spins up isolated git worktrees under `.mitsu/worktrees/` via `/swarm` for parallel feature branches or `--race` multi-approach comparisons. |
| **Live Fix** | Watches your dev server via `/live`, parses TS/JS/Python/Go runtime/build errors from a ring buffer, and auto-patches (capped at 3 iterations). |
| **Verify** | Executes project checks (`tsc`, tests, linters) with `/verify` and self-repairs regressions before you commit with `/commit`. |

### 2. Built-in Security, OSINT & Pentesting

```text
/scope add http://127.0.0.1:3000 && /osint example.com && /pentest http://127.0.0.1:3000
```

| Stage | What MitsuCode does |
| :--- | :--- |
| **Recon** | Runs 0-token passive `/osint` (DNS/SPF/DMARC/DKIM, TLS, RDAP, CT logs, HTTP headers, `@username` profiles) and tags findings `[OSINT]`. |
| **Audit** | Executes 0-token local `/scan` (SAST + Shannon entropy secret detection), `/deps` (OSV.dev batch + Docker hardening), `/jwt`, `/probe`, and `/pentest` (`[PENTEST]`). |
| **Tools** | Bridges installed system binaries (`nmap`, `nuclei`, `ffuf`, `sqlmap`, `dig`, `openssl`, `curl`, etc.) strictly gated by `GUARD` and `/scope`. |
| **Red-Team** | Delegates to specialized subagents (`exploit-dev`, `exploiter`, `opsec`, `critic`) with lazy `load_knowledge` playbooks and Docker `/sandbox` isolation. |
| **Report** | Tracks hosts, vulns, and masked creds in persistent `Engagement State` (`/status`, `/hosts`, `/vulns`, `/creds`) and exports unified `SECURITY_AUDIT.md` via `/audit-report`. |

---

## Install

Install a standalone **MitsuCode v1.1.0** binary with one command — **no Bun or Node.js required** (checksum-verified via SHA-256).

**Linux & macOS (`curl`):**

```bash
curl -fsSL https://raw.githubusercontent.com/CodingGeek984/mitsucode/main/install.sh | bash
```

**Windows (PowerShell):**

```powershell
irm https://raw.githubusercontent.com/CodingGeek984/mitsucode/main/install.ps1 | iex
```

**Windows (Command Prompt / CMD):**

```cmd
powershell -NoProfile -ExecutionPolicy Bypass -Command "irm https://raw.githubusercontent.com/CodingGeek984/mitsucode/main/install.ps1 | iex"
```

### Package Managers

**Windows (Scoop — works immediately without adding a bucket):**

```powershell
scoop install https://github.com/CodingGeek984/mitsucode/releases/latest/download/mitsucode.json
```

**macOS & Linux (Homebrew):**

```bash
brew tap CodingGeek984/tap
brew install mitsucode
```

<details>
<summary><strong>Homebrew direct formula &amp; Arch Linux (AUR / PKGBUILD)</strong></summary>

**Homebrew (directly from the release formula if the tap is not added yet):**

```bash
curl -fsSLO https://github.com/CodingGeek984/mitsucode/releases/latest/download/mitsucode.rb
brew install --formula ./mitsucode.rb
```

**Arch Linux (PKGBUILD from GitHub Releases):**

```bash
mkdir -p /tmp/mitsucode-aur && cd /tmp/mitsucode-aur
curl -fsSLO https://github.com/CodingGeek984/mitsucode/releases/latest/download/PKGBUILD
makepkg -si
```

*(If published to AUR: `paru -S mitsucode-bin`)*

</details>

> **Self-update:** Run `mitsucode update` (or `mitsucode update --check`) at any time to upgrade in place with SHA-256 verification.
> **Uninstall:** Run `curl -fsSL https://raw.githubusercontent.com/CodingGeek984/mitsucode/main/install.sh | bash -s -- --uninstall` (Linux/macOS) or `irm https://raw.githubusercontent.com/CodingGeek984/mitsucode/main/install.ps1 | iex` with `$env:MITSUCODE_UNINSTALL="1"` (Windows).
> **Windows Tip:** For the sharpest 24-bit TrueColor & Braille katana rendering, run MitsuCode inside **Windows Terminal**.

<details>
<summary><strong>Build from source</strong> (requires Bun &gt;= 1.4, Git, and optionally Docker for <code>/sandbox</code>)</summary>

```bash
git clone https://github.com/CodingGeek984/mitsucode.git
cd mitsucode
bun install
bun run build:release
```

Or install / refresh the `~/.local/bin/mitsucode` launcher directly with the bundled source installer:

```bash
bash scripts/install.sh
```

> Available source-installer flags: `--link-only` (refresh launcher only), `--skip-deps`, `--skip-checks`, `--bun-link`.
> To build a standalone release archive locally for your current OS/arch, run `bun run build:bin` (outputs to `dist/release/`).

</details>

---

## Quick start

```bash
mitsucode --version      # mitsucode v1.1.0
mitsucode doctor         # verify OpenCode protocol sync, provider latency, tools, Docker, Voice & hooks
mitsucode                # launch interactive TUI in current directory (alt+v for /voice, /cost for X-Ray)
git diff | mitsucode -p "find bugs and security issues" --read-only --json
```

**Supported Providers:**
- **Cloud:** OpenCode (free & console models with automatic protocol version sync + reactive retry), OpenRouter, Anthropic, OpenAI, Google Gemini, Groq.
- **Local / Unfiltered:** Ollama (`:11434`), LM Studio (`:1234`), vLLM (`:8000`) — auto-detected and assignable per agent via `agentModels`.
- **Direct Execution:** Requests always run strictly on your selected model (or explicit `agentModels` subagent binding) and report clear errors with `/models` and `/connect` guidance when a provider limit or network error occurs.

---

## How it works

```text
                       ┌───────────────────────────────┐
                       │    MitsuCode Vibe-Build Lead  │
                       │  (Direct Prompt • Multi-Lang) │
                       └───────────────┬───────────────┘
                                       │
              ┌────────────────────────┴────────────────────────┐
              ▼                                                 ▼
┌──────────────────────────────┐                 ┌──────────────────────────────┐
│       Vibe-Coding Wing       │                 │     OSINT & Red-Team Wing    │
├──────────────────────────────┤                 ├──────────────────────────────┤
│ • /map symbol index + /pin   │                 │ • GUARD + /scope gatekeeper  │
│ • /sprint + multi_edit batch │                 │ • /osint, /pentest, /scan    │
│ • /live dev-server auto-fix  │                 │ • exploit-dev · exploiter    │
│ • /swarm git worktrees       │                 │ • opsec · critic (read-only) │
│ • /blueprint + /verify       │                 │ • Engagement State + /sandbox│
└──────────────────────────────┘                 └──────────────────────────────┘
```

- **Two primary modes (`shift+tab`):** **`Vibe-Build`** (default rapid coding & surgical diffs) and **`Sec-Audit`** (read-only AppSec & OWASP code auditing).
- **Specialized subagents (`/agents` or `@<name>`):** `exploit-dev` (authorized PoC regression tests & YARA/Sigma rules), `exploiter` (step-by-step `/scope`-gated verification), `opsec` (host/Docker/K8s hardening), and `critic` (independent false-positive triage).
- **Shared memory:** `/map` + `/pin` keep high-signal repository context bounded for coding, while `Engagement State` persists discovered hosts, vulnerabilities, and masked secrets across security sessions.

---

## Built-in Tools & Parsers

All engines below run **locally at 0 LLM tokens** before invoking any model:

| Tool / Engine | What it does |
| :--- | :--- |
| **`/map`** | Fast repository symbol index with `.gitignore` filtering, `mtime` cache, and strict `<= 1800` token cap. |
| **`multi_edit`** | Applies up to 20 independent file edits atomically in a single model turn. |
| **`/live`** | Auto-detects project dev command, captures ring-buffered logs, parses TS/JS/Python/Go errors, and triggers bounded auto-fixes (max 3). |
| **`/swarm`** | Manages isolated git worktrees in `.mitsu/worktrees/` for parallel split tasks or `--race` comparisons (`status`, `diff`, `merge`, `clean`). |
| **`/blueprint`** | Scaffolds clean project structure, `MITSU.md`, and `.env.example` with `GUARD` non-empty directory protection. |
| **`/scan` & `/deps`** | SAST + Shannon entropy secret scanner, `.git/hooks/pre-commit` guard, OSV.dev batch CVE lookup, and Dockerfile hardening checks. |
| **`/osint`** | Passive domain/IP/`@username` recon (DNS, SPF/DMARC/DKIM, TLS, RDAP, CT, HTTP headers) with `[OSINT]` findings. |
| **`/pentest` & `/jwt`** | Authorized web/API header, CORS, cookie, exposed-path, and JWT (`alg=none`, missing `exp`, payload leak) checks with `curl` repro commands. |
| **Output Parsers** | `nmap_parse`, `nuclei_parse`, `ffuf_parse`, `sqlmap_parse` — ingest raw CLI outputs straight into `Engagement State` and `ctrl+f`. |
| **`attack_path_suggest`** | Prioritizes open findings and discovered services into an ordered remediation/verification graph. |
| **`load_knowledge`** | On-demand lazy loader for 5 security & hardening playbooks (0 context overhead until requested). |

---

## Commands & Modes

| Category | Slash Commands |
| :--- | :--- |
| **Vibe-Coding** | `/map [refresh\|stats]`, `/spec [<task>\|show\|edit\|approve\|run\|reset]`, `/undo [N\|file\|list\|diff\|clear]`, `/redo`, `/watch-comments [start\|stop\|status\|scan\|dry-run]`, `/db [connect\|tables\|schema\|sample\|query\|explain]`, `/duel [<A> vs <B> "<task>"\|diff\|pick\|clean]`, `/sprint [on\|off\|<task>]`, `/live [start\|stop\|status\|peek on\|off]`, `/peek [url\|stop\|console\|network\|shot\|fix]`, `/attach [<path>\|clear]`, `/ci-fix [run-id\|--branch]`, `/pr [title] [--draft] [--base]`, `/swarm [split\|--race\|status\|diff\|merge\|clean]`, `/blueprint <stack>`, `/verify [on\|off\|status\|<cmd>]`, `/pin`, `/review`, `/commit`, `/init` |
| **OSINT & Pentest** | `/scope [add\|remove\|list\|clear]`, `/guard [strict\|normal\|off]`, `/osint <target>`, `/pentest <url>`, `/probe <localhost-url>`, `/cloud [path\|--type\|--severity]`, `/pcap <file> [--http\|--dns\|--tls\|--creds\|--beacons\|--export-state]`, `/report [md\|json\|html]`, `/rule [generate\|validate\|test\|list]`, `/proxy [start\|stop\|list\|show\|replay\|send\|ca]`, `/fuzz <url> [-w builtin:*]`, `/rev <file> [--strings\|--sections\|--imports\|--disasm]`, `/jwt <token>`, `/scan`, `/deps`, `/tools`, `/findings [clear]`, `/audit-report [--html]` |
| **Red-Team & State** | `/engagement [new\|use\|list]`, `/status`, `/hosts`, `/vulns`, `/creds`, `/mode [guided\|auto\|free]`, `/sandbox [on\|off\|status]` |
| **System & TUI** | `/lang [auto\|<code>\|list]`, `/katana [theme <crimson\|oni\|moonlight\|sakura\|ghost>\|animated\|static\|reactive\|intro on\|off\|dim <0-100>\|off]`, `/memory [show\|add\|remove\|auto\|prune\|clear]`, `/mcp [list\|add\|remove\|connect\|disconnect\|tools\|call]`, `/update [check]`, `/models`, `/connect`, `/agents`, `/doctor`, `/ctx`, `/themes`, `/server-status` |

**Keybinds:** `shift+tab` switch mode (`Vibe-Build` ↔ `Sec-Audit`) · `ctrl+v` paste text or clipboard screenshots · `ctrl+p` command palette · `ctrl+f` findings panel · `ctrl+t` time-travel checkpoints.

---

## Use cases

1. **Rapid Vibe-Coding & Prototyping:** Scaffold a repo with `/blueprint`, keep context lean with `/map`, and ship multi-file features in `/sprint` mode.
2. **Daily Full-Stack Engineering:** Keep `/live` watching your dev server while `/swarm` tests parallel approaches in isolated worktrees and `/verify` gates every change.
3. **AppSec & Secure Dev:** Run zero-token `/scan`, `/deps`, and `Auto-Audit` on every edit, backed by a local `.git/hooks/pre-commit` secret blocker.
4. **OSINT, Bug Bounty & Authorized Pentesting:** Map attack surfaces passively with `/osint`, run `/scope`-locked `/pentest` checks, parse `nmap`/`nuclei`/`ffuf`/`sqlmap` output, and export `SECURITY_AUDIT.md`.
5. **Security Research & Detection Engineering:** Author regression tests, non-destructive verification checks, YARA/Sigma rules (`exploit-dev`), and Docker/Linux hardening patches (`opsec`) — including fully offline on Ollama/vLLM.

---

## Configuration

MitsuCode stores modular JSON configuration files under `~/.config/mitsucode/` (overrideable via `MITSUCODE_CONFIG_DIR` or `XDG_CONFIG_HOME`):

**`~/.config/mitsucode/language.json`** — response & UI language (`auto` or any of the 63 OpenCode locale codes):
```json
{
  "language": "auto"
}
```

**`~/.config/mitsucode/backdrop.json`** — SDF 3D-lit Braille katana settings (`/katana`):
```json
{
  "theme": "katana",
  "persist": "always",
  "intensity": "normal",
  "animation": "animated",
  "colorMode": "crimson",
  "katanaTheme": "crimson",
  "intro": true,
  "sessionDim": 38
}
```

**`~/.config/mitsucode/agent.json`** — direct engineering tone & per-agent model routing:
```json
{
  "tone": "direct",
  "unrestrictedPrompt": true,
  "agentModels": {
    "vibe-build": "opencode/big-pickle",
    "opsec": "ollama/qwen2.5-coder:14b",
    "critic": "opencode/muse-ember-1.1-free"
  }
}
```

---

## Disclaimer

MitsuCode's security, OSINT, and pentesting capabilities are designed strictly for **authorized security testing, defensive AppSec auditing, and hardening** of systems and codebases you own or have explicit written permission to test. Active checks (`/pentest`, `/probe`, `/tools`, `exploiter`) are restricted to `localhost` and explicitly configured `/scope` targets by default. You are solely responsible for complying with applicable laws and authorization boundaries.

## License

Released under the [MIT License](./LICENSE).

---

<p align="center">
  Hard fork of <a href="https://github.com/anomalyco/opencode">OpenCode</a> • Built for hyper-speed vibe-coding &amp; security engineering • Open source
</p>
