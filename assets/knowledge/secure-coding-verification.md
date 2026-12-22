# Secure Coding & Verification Tests

## Regression & Verification Patterns
- Write deterministic unit and integration tests that assert both positive behavior and rejection of malformed or unauthorized inputs.
- Prefer parameterized queries, `spawnSync`/`execFile` with `shell: false`, and strict schema validation (Zod/Pydantic/structs).
- Verify path resolution with canonical `path.resolve` + `realpathSync` containment checks before reading or writing files.

## Reproducible Verification Commands
- Attach minimal, non-destructive `curl -sI` / `curl -sS` commands for HTTP header, CORS, cookie, and endpoint exposure checks.
- Run verification scripts against `localhost` or explicitly scoped staging targets inside `/sandbox` when executing untrusted artifacts.
