#!/usr/bin/env bash
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
ENTRY="$REPO_ROOT/packages/cli/src/index.ts"
BIN_DIR="${HOME}/.local/bin"
LAUNCHER="$BIN_DIR/mitsucode"

BUN_BIN="$(command -v bun || true)"
if [ -z "$BUN_BIN" ] && [ -x "${HOME}/.bun/bin/bun" ]; then
  BUN_BIN="${HOME}/.bun/bin/bun"
fi
if [ -z "$BUN_BIN" ]; then
  echo "[ERROR] bun not found in PATH or ~/.bun/bin/bun" >&2
  exit 1
fi

PRELOAD="$("$BUN_BIN" -e "console.log(require.resolve('@opentui/solid/preload', { paths: ['$REPO_ROOT/packages/cli'] }))")"

mkdir -p "$BIN_DIR"

cat > "$LAUNCHER" <<EOF
#!/usr/bin/env bash
# MitsuCode local launcher — preserves caller's PWD and preloads SolidJS JSX transform.
exec "$BUN_BIN" --preload "$PRELOAD" "$ENTRY" "\$@"
EOF

chmod +x "$LAUNCHER"

PATH_LINE='export PATH="$HOME/.local/bin:$PATH"'
for rc in "$HOME/.bashrc" "$HOME/.zshrc"; do
  if [ -f "$rc" ]; then
    if ! grep -Fq '.local/bin' "$rc"; then
      printf '\n# MitsuCode local CLI\n%s\n' "$PATH_LINE" >> "$rc"
      echo "Updated PATH in $rc"
    fi
  fi
done

echo "Installed MitsuCode local CLI:"
echo "  launcher: $LAUNCHER -> $ENTRY"
echo "  bun:      $BUN_BIN"
