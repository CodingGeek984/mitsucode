# MitsuCode

**MitsuCode** is a local terminal AI engineering agent built for rapid software development (**Vibe-Build**) and integrated application security auditing (**Sec-Audit** / hardening).

## Key Features
- **Dual Modes (`shift+tab`)**:
  - **Vibe-Build** (`#38bdf8`): rapid coding, prototyping, and surgical fixes with secure defaults.
  - **Sec-Audit** (`#ef4444`): read-only AppSec auditing for OWASP vulnerabilities, secret leaks, injections, and auth flaws.
- **Command Guardrails (`/guard`)**: real-time shell command classification (`SAFE` / `WARN` / `DANGER`), hard-blocking destructive commands and logging to `.mitsucode/guard.log`.
- **Scope Lock (`/scope`)**: strict filesystem boundary enforcement (`LOCKED` / `CUSTOM` / `UNLOCKED`), symlink & traversal protection, `.env`/secret deny rules (with `!**/.env.example`), read-only path protection, and `.mitsucode/scope.log`.
- **Auto-Audit Loop (`/audit`)**: automatic post-edit static security scanner + optional deep Sec-Audit pass, persisted in `.mitsucode/findings.json` with secret masking and auto-remediation tracking.
- **Findings Panel & Hardening (`ctrl+f` / `/findings`)**: interactive TUI overlay to inspect, filter, ignore, mark fixed, or launch AI-assisted hardening with verify loop.
- **Context Radar (`CTX XX%` / `/ctx`)**: live context window usage meter, category breakdown, top-3 heavy steps, one-shot 75%/90% alerts, and `/ctx compact`.
- **Time-Travel (`ctrl+t` / `/rollback` / `/checkpoint`)**: git-free per-turn file snapshots in `.mitsucode/checkpoints/` (25-checkpoint rotation) with automatic `[Pre-Rollback Backup]`.
- **Security Audit Report (`/report [md|json]`)**: exports Markdown & JSON security reports to `.mitsucode/reports/`.

## Local CLI Installation

Install the global local launcher (`~/.local/bin/mitsucode`) directly from this repository:

```bash
bun run install:local
```

Then run from any project directory:

```bash
mitsucode
mitsucode --help
mitsucode --version
```

## Storage Paths (Isolated from OpenCode)
- Config: `~/.config/mitsucode` (override with `MITSUCODE_CONFIG_DIR`)
- Data & logs: `~/.local/share/mitsucode`
- Cache: `~/.cache/mitsucode`
- Project files: `mitsucode.json` / `.mitsucode/`

## License
See [LICENSE](./LICENSE).
