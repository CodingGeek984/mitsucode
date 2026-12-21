# MitsuCode

**MitsuCode** is a high-velocity terminal AI engineering agent with built-in application security hardening, zero-token static auditing, command guardrails, strict workspace isolation, and seamless multi-provider fallback.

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
mitsucode --version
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

### Zero-Token Local Sec-Audit (`/scan`, `Auto-Audit`, `ctrl+f`)
MitsuCode ships with an instant TypeScript static security engine that runs locally at **0 LLM tokens** (respecting `.gitignore`, skipping `node_modules`, `.git`, `dist`, binaries, and oversized files):
- **Secret Leaks**: OpenAI, OpenRouter (`sk-or-v1-*`), Google (`AIza*`), GitHub (`ghp_*`, `github_pat_*`), AWS (`AKIA*`, `AWS_SECRET_ACCESS_KEY`), Telegram Bot tokens, PEM private keys, hardcoded JWT secrets/passwords, and committed `.env` files.
- **Dangerous Code Patterns**: `eval` / `new Function`, `child_process` / `subprocess` (`shell=True` or interpolated commands), raw SQL concatenation/interpolation, `dangerouslySetInnerHTML` / `innerHTML`, disabled TLS verification (`rejectUnauthorized: false`, `verify=False`), world-writable `chmod 777` / `0o777`, path traversal, and wildcard CORS `*` with `credentials: true`.
- **Findings Panel (`ctrl+f` / `/findings`)**: Every finding lands directly in the interactive TUI panel tagged `[LOCAL]` or `[AI]` with severity (`CRIT` / `HIGH` / `MED` / `LOW`), file/line, and masked snippet. Press `Enter` or `h` to invoke AI hardening on a specific finding, `i` to ignore, `m` to mark fixed, or `r` to rescan.
- **Auto-Audit Loop (`/audit on|off|diff|deep|file <path>`)**: When `Auto-Audit: ON`, modified files are scanned locally (**0 tokens**) after every agent edit turn. The LLM is only called when you choose to harden a finding in `ctrl+f` or explicitly trigger `/audit deep`.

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

## Command & Keybinding Reference

| Command / Key | Action |
|---|---|
| `shift+tab` | Toggle **Vibe-Build** ↔ **Sec-Audit** mode |
| `ctrl+p` | Open command palette |
| `ctrl+f` / `/findings [clear]` | Open interactive Security Findings overlay (`[LOCAL]` / `[AI]`) |
| `/scan` | Instant full-project local security scan (0 tokens) → opens `ctrl+f` |
| `/audit [diff\|deep\|file <p>\|on\|off]` | Run static/deep audit or toggle Auto-Audit loop |
| `/report [md\|json]` | Export security audit report to `.mitsucode/reports/` |
| `/fallback [status\|on\|off\|add\|remove\|reset]` | View or configure provider auto-fallback chain |
| `/init [--force]` | Generate compact `MITSU.md` project passport |
| `/guard [status\|on\|strict\|off]` | Control shell command guardrails (`GUARD`) |
| `/scope [status\|lock\|unlock\|allow\|deny\|init]` | Control workspace filesystem boundaries (`SCOPE`) |
| `ctrl+t` / `/rollback` / `/checkpoint [label]` | Time-Travel checkpoints & instant file rollback |
| `/ctx [status\|compact]` | Context Radar breakdown & manual compaction |
| `/bg [status\|katana\|off\|persist\|dim\|normal\|bright]` | Configure katana terminal backdrop |

---

## Storage Paths (Isolated from OpenCode)

- **Config**: `~/.config/mitsucode` (override with `MITSUCODE_CONFIG_DIR`) — includes `fallback.json`, `backdrop.json`
- **Data & Logs**: `~/.local/share/mitsucode`
- **Cache**: `~/.cache/mitsucode`
- **Project State**: `MITSU.md`, `mitsucode.json`, `.mitsucode/` (`findings.json`, `checkpoints/`, `reports/`, `guard.log`, `scope.log`)

---

## License

See [LICENSE](./LICENSE).
