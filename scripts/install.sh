#!/usr/bin/env bash
# MitsuCode v1.0.0 — Local source-checkout launcher installer (for building from git clone).
# For standalone binary installation without Bun/Node, use the root `install.sh` (Linux/macOS)
# or `install.ps1` (Windows).
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
ENTRY="$REPO_ROOT/packages/cli/src/index.ts"
BIN_DIR="${MITSUCODE_BIN_DIR:-${HOME}/.local/bin}"
LAUNCHER="$BIN_DIR/mitsucode"

LINK_ONLY=0
SKIP_DEPS=0
SKIP_CHECKS=0
USE_BUN_LINK=0

for arg in "$@"; do
  case "$arg" in
    --link-only)
      LINK_ONLY=1
      SKIP_DEPS=1
      SKIP_CHECKS=1
      ;;
    --skip-deps)
      SKIP_DEPS=1
      ;;
    --skip-checks)
      SKIP_CHECKS=1
      ;;
    --bun-link)
      USE_BUN_LINK=1
      ;;
    -h|--help)
      cat <<'USAGE'
MitsuCode v1.0.0 local release installer

Usage:
  bash scripts/install.sh [options]

Options:
  --link-only     Only refresh the ~/.local/bin/mitsucode launcher (skip install & typecheck)
  --skip-deps     Skip `bun install`
  --skip-checks   Skip TypeScript build verification (`tsc -b`)
  --bun-link      Also run `bun link` so ~/.bun/bin/mitsucode points to this checkout
  -h, --help      Show this help
USAGE
      exit 0
      ;;
    *)
      echo "[ERROR] Unknown option: $arg" >&2
      exit 1
      ;;
  esac
done

BUN_BIN="$(command -v bun || true)"
if [ -z "$BUN_BIN" ] && [ -x "${HOME}/.bun/bin/bun" ]; then
  BUN_BIN="${HOME}/.bun/bin/bun"
fi
if [ -z "$BUN_BIN" ]; then
  echo "[ERROR] bun not found in PATH or ~/.bun/bin/bun" >&2
  exit 1
fi

if [ ! -f "$ENTRY" ]; then
  echo "[ERROR] MitsuCode CLI entry not found at $ENTRY" >&2
  exit 1
fi

if [ "$SKIP_DEPS" -eq 0 ]; then
  echo "[1/3] Installing workspace dependencies..."
  (cd "$REPO_ROOT" && "$BUN_BIN" install --frozen-lockfile)
fi

if [ "$SKIP_CHECKS" -eq 0 ]; then
  echo "[2/3] Verifying TypeScript builds (core & tui)..."
  TSC_BIN="$REPO_ROOT/node_modules/.bin/tsc"
  if [ -x "$TSC_BIN" ]; then
    "$TSC_BIN" -b "$REPO_ROOT/packages/core/tsconfig.json"
    "$TSC_BIN" -b "$REPO_ROOT/packages/tui/tsconfig.json"
  else
    echo "[WARN] Local tsc binary not found at $TSC_BIN; skipping tsc -b verification."
  fi
fi

echo "[3/3] Linking MitsuCode launcher..."
PRELOAD="$("$BUN_BIN" -e "console.log(require.resolve('@opentui/solid/preload', { paths: ['$REPO_ROOT/packages/cli'] }))")"
if [ -z "$PRELOAD" ]; then
  echo "[ERROR] Failed to resolve @opentui/solid/preload" >&2
  exit 1
fi

mkdir -p "$BIN_DIR"
TMP_LAUNCHER="$(mktemp "$BIN_DIR/.mitsucode.XXXXXX")"
trap 'rm -f "$TMP_LAUNCHER"' EXIT

cat > "$TMP_LAUNCHER" <<EOF
#!/usr/bin/env bash
# MitsuCode v1.0.0 local release launcher — preserves caller PWD and SolidJS JSX preload.
exec "$BUN_BIN" --preload "$PRELOAD" "$ENTRY" "\$@"
EOF

chmod 755 "$TMP_LAUNCHER"
mv -f "$TMP_LAUNCHER" "$LAUNCHER"
trap - EXIT

if [ "$USE_BUN_LINK" -eq 1 ]; then
  (cd "$REPO_ROOT" && "$BUN_BIN" link)
fi

PATH_LINE='export PATH="$HOME/.local/bin:$PATH"'
for rc in "$HOME/.bashrc" "$HOME/.zshrc"; do
  if [ -f "$rc" ]; then
    if ! grep -Fq '.local/bin' "$rc"; then
      printf '\n# MitsuCode CLI\n%s\n' "$PATH_LINE" >> "$rc"
      echo "Updated PATH in $rc"
    fi
  fi
done

echo ""
echo "MitsuCode v1.0.0 installed successfully:"
echo "  launcher : $LAUNCHER -> $ENTRY"
echo "  bun      : $BUN_BIN"
echo "  verify   : $("$LAUNCHER" --version 2>/dev/null || echo "run 'mitsucode --version'")"
