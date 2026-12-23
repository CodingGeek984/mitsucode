# MitsuCode v1.0.0

**MitsuCode `1.0.0`** is a unified terminal CLI/TUI for **vibe-coding (`Vibe-Build`)**, **OSINT & Recon (`/osint`)**, **authorized web/API pentesting (`/pentest`)**, **PoC exploit development (`exploit-dev`, `exploiter`)**, and **OPSEC / hardening (`opsec`, `/sandbox`)**, backed by local LLMs (Ollama/vLLM/LM Studio) and seamless multi-provider fallback.

---

## Quick Start

### Requirements
- [Bun](https://bun.sh/) `>= 1.4`
- Linux / macOS terminal with truecolor support

### Install & Build Locally

```bash
# Full install: dependencies, core/tui typecheck, and atomic ~/.local/bin/mitsucode launcher
bash scripts/install.sh

# Or rebuild & relink cleanly from an existing checkout
bun run build:release
```

Launch MitsuCode inside any project directory:

```bash
mitsucode
mitsucode --version   # 1.0.0
mitsucode doctor      # self-diagnostics (providers, fallback, tools, Docker, hooks)
mitsucode --help
```

Initialize a compact project passport (`MITSU.md`) so MitsuCode understands your stack, commands, and directory layout from turn 1:

```text
/init
```

---

## Core Capabilities

### Dual Modes (`shift+tab`)
- **Vibe-Build** — Fast feature implementation, refactoring, and surgical bug fixes with secure defaults.
- **Sec-Audit** — Dedicated read-only AppSec auditing mode for OWASP Top 10 flaws, secret leaks, injections, and broken access control.

### Hyper-Dev Engine (`/map`, `/sprint`, `/live`, `/swarm`, `/blueprint`, `multi_edit`, TTFT)
- **Local Symbol Indexer (`/map [refresh|stats]`, 0 tokens)**: Indexes TypeScript/JavaScript, Python, Go, and Rust symbols (exported functions, classes, interfaces, HTTP routes/handlers) with `mtime` caching and injects a `<= 1800` token slice prioritized by `/pin` and recently changed files.
- **Batch Edits & Sprint Mode (`/sprint <task>`)**: Uses `multi_edit` + parallel reads (`Promise.all`), ultra-concise execution, instant post-turn `/scan` on changed files, and automatic `/verify`.
- **Live Dev-Server Watcher (`/live [start [cmd]|stop|status|logs|fix]`)**: Auto-detects dev scripts (`MITSU.md`, `package.json`, `pyproject.toml`, `go.mod`), runs in background with a bounded 300-line ring buffer and process-group cleanup, captures TS/JS/Python/Go/bundler errors with 1.5s debounce, and dispatches `/map`-guided auto-fixes (capped at 3 attempts per error).
- **Parallel Git Worktree Swarm (`/swarm [--race] <task> | status | diff <id> | merge <id> | clean`)**: Spawns up to 3 isolated `git worktree` branches in `.mitsu/worktrees/` (excluded from `git status`), runs `/verify` + local `/scan` per branch, and merges the chosen diff cleanly in one step.
- **Single-Shot Project Scaffolding (`/blueprint <idea> [--stack <name>] [--force]`)**: Generates a runnable project (`ts-bun-api`, `react-vite-tailwind`, `python-fastapi`, `go-fiber`, `fullstack-react-node`) with `MITSU.md`, `.env.example`, `.gitignore`, smoke tests, local `/scan`, and `GUARD` overwrite protection.
- **Speed Telemetry**: Compact turn footer metrics (`TTFT 0.8s · 4.2s · 38 tok/s`).

### Pentest, OSINT & Recon Suite (`/scope`, `/osint`, `/pentest`, `/jwt`, `/tools`, `/audit-report`)
- **Authorized Target Scope (`/scope add|remove|list|clear`)**: Active checks are strictly limited to `localhost`/`127.0.0.1`/`::1` and targets explicitly added via `/scope add <domain|ip|cidr|url>`, enforced by `GUARD`.
- **OSINT & Recon (`/osint <domain|url|ip|@username>`, 0 tokens)**: Passive DNS (`A`, `AAAA`, `MX`, `NS`, `TXT` SPF/DMARC/DKIM, `CNAME`, `CAA`), RDAP, TLS inspection, Certificate Transparency (`crt.sh`), HTTP/JS bundle fingerprinting, IP PTR/RDAP, and public dev profile checks — saved to `ctrl+f` with `[OSINT]`.
- **Web/API Pentest (`/pentest <url>`, 0 tokens)**: Security headers, CORS, cookie flags, HTTP methods (`OPTIONS`, `TRACE`, `PUT`, `DELETE`), exposed service endpoints (`/.env`, `/.git/HEAD`, `/graphql` introspection, Swagger/OpenAPI, `/actuator`, `/metrics`), open redirect checks, and `X-Forwarded-Host` checks — every finding includes a reproducible one-line `curl` command (`[PENTEST]`).
- **JWT Security Inspector (`/jwt <token>`, 0 tokens)**: Decodes header/payload locally, checks `alg`, `exp`, and sensitive payload claims.
- **Pentest & OSINT CLI Tool Bridge (`/tools`)**: Detects `dig`, `whois`, `openssl`, `curl`, `nmap`, `nuclei`, `ffuf`, `subfinder`, `httpx`, `sherlock` in `$PATH` with `/scope` + `GUARD`-gated wrappers (`[TOOL]`).
- **Unified Audit Report (`/audit-report`)**: Aggregates `[OSINT]`, `[PENTEST]`, `[LOCAL]`, `[DEPS]`, `[DOCKER]`, `[PROBE]`, `[TOOL]`, `[AI]`, and active `Engagement State` into `SECURITY_AUDIT.md` with risk score and prioritized remediation plan.

### Engagement State, Specialized Subagents, Knowledge Packs & OPSEC Sandbox
- **Persistent Engagement State (`~/.local/share/mitsucode/audits/<name>.json`)**: Tracks `hosts`, `vulns` (`suspected` → `confirmed` → `resolved`), masked leaked project `creds`, and `sessions` via `/status`, `/hosts`, `/vulns`, `/creds`, and `/engagement [new|use|list|export]`.
- **4 Specialized Subagents (`shift+tab` / `ctrl+p`)**:
  - **`exploit-dev`** — PoC exploit/test development, test payloads/simulators, curl reproductions, and YARA/Sigma rules for authorized testing.
  - **`exploiter`** — Step-by-step PoC verification strictly within `/scope` or `localhost`, updating `Engagement State`.
  - **`opsec`** — Audits configs, permissions, secret leaks, isolation, and Linux/Docker/K8s OPSEC & hardening.
  - **`critic`** — Independent findings verifier filtering false positives before `ctrl+f` and `/audit-report`.
- **Zero-Token Output Parsers & Attack Path Analyzer**: `nmap_parse`, `nuclei_parse`, `ffuf_parse`, `sqlmap_parse`, and `attack_path_suggest`.
- **Lazy Knowledge Packs (`assets/knowledge/`, `load_knowledge(topic)`)**: Web/API Security, Secure Coding & Verification Tests, Detection Engineering (YARA/Sigma), Linux/Docker Hardening, and Network Diagnostics.
- **Autonomy Modes (`/mode guided|auto|free`)**, **Local LLMs (Ollama / vLLM / LM Studio)**, **Docker OPSEC Sandbox (`/sandbox on|off|status`)**, and **Self-Diagnostics (`mitsucode doctor` / `/doctor`)**.

### Zero-Token Pro Security Suite (`/scan`, `/deps`, `/probe`, `/audit-report`, `ctrl+f`)
MitsuCode ships with an instant local security stack that runs at **0 LLM tokens** (respecting `.gitignore`, skipping `node_modules`, `.git`, `dist`, binaries, and oversized files) and consolidates every finding into the interactive `ctrl+f` panel with one-key AI hardening (`Enter` / `h`):
- **Enhanced SAST & Secret Detection (`/scan` · `[LOCAL]`)**:
  - **Pattern + Shannon Entropy Secret Detection**: OpenAI, OpenRouter (`sk-or-v1-*`), Google (`AIza*`), GitHub (`ghp_*`, `github_pat_*`), AWS (`AKIA*`, `AWS_SECRET_ACCESS_KEY`), Telegram Bot tokens, PEM private keys, hardcoded JWT/DB credentials, committed `.env` files, and high-entropy suspicious credential assignments (filtering UUIDs, SHA hashes, and placeholders).
  - **Vulnerability Rules**: SQL & NoSQL injection (`$where`, raw `req.body` queries), Path Traversal, SSRF (`fetch`/`requests` with unvalidated request URLs), Unsafe Deserialization (`pickle.loads`, `yaml.load` without `SafeLoader`), Weak Cryptography (`md5`/`sha1` for passwords, `createCipher`, `Math.random()` for tokens), `eval` / `new Function`, command injection, XSS sinks, disabled TLS verification, `chmod 777`, and unsafe CORS.
- **Dependency CVE & Container Audit (`/deps` · `[DEPS]` + `[DOCKER]`)**:
  - Parses `package.json`, `bun.lock`, `package-lock.json`, `requirements.txt`, `pyproject.toml`, and `go.mod`, queries **OSV.dev** in a single batch (`POST /v1/querybatch`, 6s timeout, 1-hour local cache, graceful offline fallback), and reports real CVEs with recommended fix versions.
  - Audits `Dockerfile*` and `docker-compose*.yml` locally for root containers (missing `USER`), hardcoded `ENV`/`ARG` secrets, `privileged: true`, `network_mode: host`, public DB ports (`5432`, `27017`, `6379`) on `0.0.0.0`, and mutable `:latest` tags.
- **Localhost-Only Live DAST Prober (`/probe <url>` · `[PROBE]`)**:
  - **Strict `GUARD` boundary**: scans **only** `localhost`, `127.0.0.1`, and `[::1]` (external domains are refused).
  - Runs fast 3s HTTP checks for missing security headers (`CSP`, `X-Content-Type-Options`, `X-Frame-Options`, `Referrer-Policy`), dangerous CORS (wildcard+credentials or arbitrary `Origin` reflection), insecure cookies (`HttpOnly`, `SameSite`, `Secure`), stack/version banners & debug tracebacks, and exposed sensitive paths (`/.env`, `/.git/HEAD`, `/debug`, `/swagger`, `/openapi.json`, `/actuator`).
- **Pre-Commit Secret Guard (`/guard hook install` & `mitsucode scan --staged`)**:
  - Installs a lightweight `.git/hooks/pre-commit` hook that runs `mitsucode scan --staged` before every commit to block leaked secrets before push.
- **Unified Audit Report (`/audit-report`)**:
  - Exports all findings across `[LOCAL]`, `[DEPS]`, `[DOCKER]`, `[PROBE]`, and `[AI]` into a structured `SECURITY_AUDIT.md` with severity/source tables, file/line pointers, masked snippets, and remediation steps.
- **Auto-Audit Loop (`/audit on|off|diff|deep|file <path>`)**: When `Auto-Audit: ON`, modified files are scanned locally (**0 tokens**) after every agent edit turn.

### Turbo-Dev Workflow (Faster & Leaner Context)
- **Smart Output Pruning**: Automatically compresses old heavy tool outputs (older than the last 4 steps and `> 2500` chars) and deduplicates repeated file reads before sending history to the LLM, preserving headers, exit codes, file paths, and key error lines — reducing `CTX %`, TTFT, and token burn without altering the TUI transcript.
- **Pinned Context (`/pin <path>`, `/unpin <path>`, `/pins`)**: Pinned workspace files survive both Smart Output Pruning and conversation compaction, and are shown live in the right-hand `Context` sidebar panel.
- **Parallel Read-Only Tool Execution**: `Vibe-Build` batches independent read-only calls (`read`, `grep`, `glob`, `list`) concurrently in a single turn instead of sequential round-trips.
- **Auto-Verify Loop (`/verify` & `Auto-Verify` toggle in `ctrl+p`)**: Auto-detects fast project checks from `MITSU.md`, `package.json` (`typecheck`/`lint`/`test`), `pyproject.toml` (`ruff`/`pytest`), or `go.mod` (`go test ./...`). Green runs finish in **0 LLM tokens** (`✓ Verified in 1.4s`); failing runs send a compressed error diff to the agent for automatic self-repair (hard-capped at **3 iterations**).
- **Smart Git Workflow (`/review` & `/commit`)**:
  - `/review`: Runs an instant 0-token local `/scan` on changed lines of your current `git diff` (staged + unstaged), then sends a compact diff for targeted bug/edge-case/performance review.
  - `/commit [hint]`: Runs local `/scan` on staged changes first — **hard-blocks** the commit and opens `ctrl+f` if any secret or `CRITICAL` finding exists; when clean, generates a Conventional Commit message and prompts for confirmation.
- **Custom Slash Macros (`.mitsu/commands/*.md` & `~/.config/mitsucode/commands/*.md`)**: Drop any `.md` file into either folder to auto-register `/<filename>` in slash autocomplete and `ctrl+p`, with `{{diff}}`, `{{branch}}`, and `{{args}}` template substitutions.

### Seamless Provider Auto-Fallback (`/fallback`)
Never stall mid-session on HTTP `429`, daily free limits, timeouts, or `5xx` upstream outages:
- Configure `fallbackModels` in `~/.config/mitsucode/fallback.json` (or via `/fallback add <provider/model>`).
- If no manual list is set, MitsuCode automatically builds a safe fallback chain only from authenticated providers with valid credentials/API keys (`OPENROUTER_API_KEY` using `:free` tool-capable models with safe `max_tokens <= 8192`, `GEMINI_API_KEY`, `GROQ_API_KEY`).
- Retries the failed step seamlessly on the next provider while preserving the full conversation context, capped at **3 models per request** (1 pass, cycle-safe) with a clear fail-fast breakdown if all providers fail.
- Displays a transparent inline notice and toast (`Fallback → <provider/model> (reason: quota/timeout)`).

### Command Guardrails (`GUARD` · `/guard`)
Real-time shell command classification (`SAFE` / `WARN` / `DANGER`):
- `GUARD: ON` — Hard-blocks destructive/exfiltration commands (`DANGER`), prompts confirmation on `WARN`.
- `GUARD: STRICT` — Additionally prompts on write/network shell commands.
- Logs security events to `.mitsucode/guard.log`.

### Workspace Scope Lock (`SCOPE: LOCKED` · `/scope`)
Strict filesystem boundary enforcement with symlink and path-traversal protection:
- Denies reads/writes outside the active project root and protects `.env` / credential files (while allowing `.env.example`).
- Supports `LOCKED`, `CUSTOM` (`/scope allow <path>`), `UNLOCKED`, and custom deny rules (`/scope deny <pattern>`), logged to `.mitsucode/scope.log`.

### Time-Travel Checkpoints (`ctrl+t` · `/rollback` · `/checkpoint`)
Git-free per-turn file snapshots stored in `.mitsucode/checkpoints/` (automatic 25-checkpoint rotation). Roll back any turn safely with an automatic `[Pre-Rollback Backup]` before restoring files.

### Project Passport (`/init` · `MITSU.md`)
- `/init` locally inspects your repository (`package.json`, `pyproject.toml`, `go.mod`, `Cargo.toml`, scripts, key directories) and generates a compact `MITSU.md` at the project root (never overwriting existing files without `--force`).
- `MITSU.md` is automatically loaded into the session system context with a strict size cap (`4000` chars) so `CTX %` stays lean.

### Context Radar (`CTX XX%` · `/ctx`) & Katana Backdrop (`/bg`)
- Live context window meter in the status bar with one-shot 75%/90% warnings and `/ctx compact`.
- Interactive katana terminal backdrop controllable via `/bg status | katana | off | persist on|off | dim | normal | bright`.

---

## Command & Keybinding Cheat Sheet

### Hotkeys
| Key | Action |
|---|---|
| `shift+tab` | Toggle **Vibe-Build** ↔ **Sec-Audit** mode |
| `ctrl+p` | Open command palette (includes `Auto-Verify`, `Fallback`, and custom macros) |
| `ctrl+f` | Open interactive Security Findings panel (`[LOCAL]` / `[DEPS]` / `[DOCKER]` / `[PROBE]` / `[AI]`) |
| `ctrl+t` | Open Time-Travel checkpoints & instant file rollback |

### Slash Commands & CLI
| Command | Action |
|---|---|
| `/verify [on\|off\|status\|<cmd>]` | Run local project checks (0 tokens when green) + auto-repair loop (max 3 iterations) |
| `/pin <path>` / `/unpin <path>` / `/pins` | Pin/unpin files to protect them from pruning & compaction (shown in `Context` panel) |
| `/review` | Local `/scan` on diff + targeted AI code review of current `git diff` |
| `/commit [hint]` | Scan staged changes (blocks on secrets/CRITICAL) + Conventional Commit confirmation |
| `/<macro> [args]` | Execute custom `.mitsu/commands/<macro>.md` or `~/.config/mitsucode/commands/<macro>.md` |
| `/scan` / `mitsucode scan [--staged]` | Instant local SAST + Shannon entropy secret scan (0 tokens) |
| `/deps` | Dependency CVE audit (OSV.dev batch + 1h cache) & Dockerfile/Compose audit (0 tokens) |
| `/probe <http://localhost:PORT>` | Localhost-only live HTTP DAST prober (headers, CORS, cookies, exposed paths; 0 tokens) |
| `/audit-report` | Export all findings (`[LOCAL]`/`[DEPS]`/`[DOCKER]`/`[PROBE]`/`[AI]`) to `SECURITY_AUDIT.md` |
| `/findings [clear]` | Open interactive Findings overlay (`Enter`/`h` harden, `i` ignore, `m` fixed, `r` rescan) |
| `/audit [diff\|deep\|file <p>\|on\|off]` | Run static/deep audit or toggle Auto-Audit loop |
| `/report [md\|json]` | Export timestamped audit report to `.mitsucode/reports/` |
| `/guard [status\|on\|strict\|off\|hook install]` | Control shell guardrails (`GUARD`) or install `.git/hooks/pre-commit` secret guard |
| `/scope [status\|lock\|unlock\|allow\|deny\|init]` | Control workspace filesystem boundaries (`SCOPE`) |
| `/fallback [status\|on\|off\|add\|remove\|reset]` | View or configure provider auto-fallback chain |
| `/init [--force]` | Generate compact `MITSU.md` project passport |
| `/rollback` / `/checkpoint [label]` | Time-Travel checkpoints & instant file rollback |
| `/ctx [status\|compact]` | Context Radar breakdown & manual compaction |
| `/bg [status\|katana\|off\|persist\|dim\|normal\|bright]` | Configure katana terminal backdrop |

---

## Storage Paths

- **Config**: `~/.config/mitsucode` (override with `MITSUCODE_CONFIG_DIR`) — includes `fallback.json`, `verify.json`, `backdrop.json`, `commands/*.md`
- **Data & Logs**: `~/.local/share/mitsucode`
- **Cache**: `~/.cache/mitsucode`
- **Project State**: `MITSU.md`, `SECURITY_AUDIT.md`, `.mitsu/commands/*.md`, `.mitsucode/` (`findings.json`, `pins.json`, `osv-cache.json`, `checkpoints/`, `reports/`, `guard.log`, `scope.log`)

---

## License

See [LICENSE](./LICENSE).
