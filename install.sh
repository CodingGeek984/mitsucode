#!/usr/bin/env bash
set -euo pipefail

# MitsuCode v1.1.0 — One-line standalone installer for Linux & macOS
# Usage:
#   curl -fsSL https://raw.githubusercontent.com/CodingGeek984/mitsucode/main/install.sh | bash
#   curl -fsSL https://raw.githubusercontent.com/CodingGeek984/mitsucode/main/install.sh | bash -s -- --uninstall

REPO="${MITSUCODE_REPO:-CodingGeek984/mitsucode}"
DEFAULT_VERSION="v1.1.0"
INSTALL_DIR="${MITSUCODE_INSTALL_DIR:-${HOME}/.mitsucode/bin}"
BIN_NAME="mitsucode"
UNINSTALL=0
REQUESTED_VERSION="${MITSUCODE_VERSION:-}"

# Brand colors (disabled automatically when stdout is not a TTY or NO_COLOR is set)
if [ -t 1 ] && [ -z "${NO_COLOR:-}" ]; then
  C_CRIMSON='\033[1;31m'
  C_GREEN='\033[1;32m'
  C_CYAN='\033[1;36m'
  C_DIM='\033[2m'
  C_BOLD='\033[1m'
  C_RESET='\033[0m'
else
  C_CRIMSON=''
  C_GREEN=''
  C_CYAN=''
  C_DIM=''
  C_BOLD=''
  C_RESET=''
fi

info()  { printf "%b[mitsucode]%b %s\n" "$C_CRIMSON" "$C_RESET" "$1"; }
ok()    { printf "%b[ok]%b %s\n" "$C_GREEN" "$C_RESET" "$1"; }
warn()  { printf "%b[warn]%b %s\n" "$C_CYAN" "$C_RESET" "$1" >&2; }
fail()  { printf "%b[error]%b %s\n" "$C_CRIMSON" "$C_RESET" "$1" >&2; exit 1; }

usage() {
  cat <<'EOF'
MitsuCode v1.1.0 Installer (Linux & macOS)

Usage:
  install.sh [options]

Options:
  --version <tag>   Install a specific release tag (e.g. v1.1.0)
  --dir <path>      Override install directory (default: ~/.mitsucode/bin)
  --uninstall       Remove installed mitsucode binary
  -h, --help        Show this help message

Environment variables:
  MITSUCODE_VERSION       Release tag to install (default: latest GitHub release, fallback v1.1.0)
  MITSUCODE_INSTALL_DIR   Install directory (default: ~/.mitsucode/bin)
  MITSUCODE_REPO          GitHub repository slug (default: CodingGeek984/mitsucode)
EOF
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --uninstall)
      UNINSTALL=1
      shift
      ;;
    --version)
      [ "$#" -ge 2 ] || fail "--version requires an argument"
      REQUESTED_VERSION="$2"
      shift 2
      ;;
    --dir)
      [ "$#" -ge 2 ] || fail "--dir requires an argument"
      INSTALL_DIR="$2"
      shift 2
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      fail "Unknown option: $1 (use --help for usage)"
      ;;
  esac
done

do_uninstall() {
  local target="${INSTALL_DIR}/${BIN_NAME}"
  if [ -f "$target" ] || [ -L "$target" ]; then
    rm -f "$target"
    ok "Removed ${target}"
  else
    info "No binary found at ${target}"
  fi
  if [ -d "$INSTALL_DIR" ] && [ -z "$(ls -A "$INSTALL_DIR" 2>/dev/null || true)" ]; then
    rmdir "$INSTALL_DIR" 2>/dev/null || true
  fi
  ok "MitsuCode uninstalled cleanly."
  exit 0
}

if [ "$UNINSTALL" -eq 1 ]; then
  do_uninstall
fi

detect_os() {
  local raw
  raw="$(uname -s)"
  case "$raw" in
    Linux)  printf 'linux' ;;
    Darwin) printf 'darwin' ;;
    *)      fail "Unsupported operating system: ${raw} (use install.ps1 on Windows)" ;;
  esac
}

detect_arch() {
  local os_name="$1"
  local raw
  raw="$(uname -m)"

  # On macOS running under Rosetta 2, always prefer native Apple Silicon arm64
  if [ "$os_name" = "darwin" ] && [ "$raw" = "x86_64" ]; then
    local rosetta
    rosetta="$(sysctl -n sysctl.proc_translated 2>/dev/null || echo 0)"
    if [ "$rosetta" = "1" ]; then
      printf 'arm64'
      return
    fi
  fi

  case "$raw" in
    x86_64|amd64)   printf 'x64' ;;
    aarch64|arm64)  printf 'arm64' ;;
    *)              fail "Unsupported CPU architecture: ${raw}" ;;
  esac
}

resolve_version() {
  if [ -n "$REQUESTED_VERSION" ]; then
    case "$REQUESTED_VERSION" in
      v*) printf '%s' "$REQUESTED_VERSION" ;;
      *)  printf 'v%s' "$REQUESTED_VERSION" ;;
    esac
    return
  fi

  local api_url="https://api.github.com/repos/${REPO}/releases/latest"
  local tag=""
  if command -v curl >/dev/null 2>&1; then
    tag="$(curl -fsSL -H 'Accept: application/vnd.github+json' "$api_url" 2>/dev/null \
      | sed -n 's/.*"tag_name"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' \
      | head -n 1 || true)"
  fi

  if [ -n "$tag" ]; then
    printf '%s' "$tag"
  else
    warn "Could not query latest release from GitHub API; falling back to ${DEFAULT_VERSION}"
    printf '%s' "$DEFAULT_VERSION"
  fi
}

compute_sha256() {
  local file="$1"
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$file" | awk '{print $1}'
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$file" | awk '{print $1}'
  else
    fail "Neither sha256sum nor shasum found; cannot verify download integrity"
  fi
}

ensure_path() {
  local dir="$1"
  case ":${PATH}:" in
    *":${dir}:"*)
      return
      ;;
  esac

  local shell_name
  shell_name="$(basename "${SHELL:-sh}")"
  local profile=""
  local line=""

  case "$shell_name" in
    zsh)
      profile="${HOME}/.zshrc"
      line="export PATH=\"${dir}:\$PATH\""
      ;;
    bash)
      if [ -f "${HOME}/.bashrc" ]; then
        profile="${HOME}/.bashrc"
      else
        profile="${HOME}/.profile"
      fi
      line="export PATH=\"${dir}:\$PATH\""
      ;;
    fish)
      profile="${HOME}/.config/fish/config.fish"
      line="fish_add_path \"${dir}\""
      ;;
    *)
      profile="${HOME}/.profile"
      line="export PATH=\"${dir}:\$PATH\""
      ;;
  esac

  mkdir -p "$(dirname "$profile")"
  touch "$profile"
  if ! grep -Fq "$dir" "$profile" 2>/dev/null; then
    printf '\n# MitsuCode CLI\n%s\n' "$line" >> "$profile"
    ok "Added ${dir} to PATH in ${profile}"
  fi
}

command -v curl >/dev/null 2>&1 || fail "curl is required to install MitsuCode"
command -v tar >/dev/null 2>&1 || fail "tar is required to extract MitsuCode"

OS="$(detect_os)"
ARCH="$(detect_arch "$OS")"
VERSION="$(resolve_version)"
ARCHIVE="mitsucode-${OS}-${ARCH}.tar.gz"
BASE_URL="https://github.com/${REPO}/releases/download/${VERSION}"

printf "\n%b  MitsuCode%b %b%s%b  (%s-%s)\n\n" "$C_CRIMSON" "$C_RESET" "$C_BOLD" "$VERSION" "$C_RESET" "$OS" "$ARCH"

TMP_DIR="$(mktemp -d)"
trap 'rm -rf "$TMP_DIR"' EXIT

info "Downloading ${ARCHIVE}..."
curl -fL --progress-bar "${BASE_URL}/${ARCHIVE}" -o "${TMP_DIR}/${ARCHIVE}"

info "Verifying SHA-256 checksum..."
curl -fsSL "${BASE_URL}/checksums.txt" -o "${TMP_DIR}/checksums.txt"

EXPECTED_HASH="$(awk -v file="$ARCHIVE" '$2 == file || $2 == ("*" file) { print $1; exit }' "${TMP_DIR}/checksums.txt")"
[ -n "$EXPECTED_HASH" ] || fail "Checksum entry for ${ARCHIVE} not found in checksums.txt"

ACTUAL_HASH="$(compute_sha256 "${TMP_DIR}/${ARCHIVE}")"
if [ "$EXPECTED_HASH" != "$ACTUAL_HASH" ]; then
  fail "SHA-256 checksum mismatch for ${ARCHIVE} (expected ${EXPECTED_HASH}, got ${ACTUAL_HASH})"
fi
ok "Checksum verified (${ACTUAL_HASH:0:16}...)"

info "Installing to ${INSTALL_DIR}/${BIN_NAME}..."
mkdir -p "$INSTALL_DIR"
tar -xzf "${TMP_DIR}/${ARCHIVE}" -C "$TMP_DIR"
[ -f "${TMP_DIR}/${BIN_NAME}" ] || fail "Archive did not contain expected binary '${BIN_NAME}'"

install -m 0755 "${TMP_DIR}/${BIN_NAME}" "${INSTALL_DIR}/${BIN_NAME}" 2>/dev/null || {
  cp -f "${TMP_DIR}/${BIN_NAME}" "${INSTALL_DIR}/${BIN_NAME}"
  chmod 0755 "${INSTALL_DIR}/${BIN_NAME}"
}

ensure_path "$INSTALL_DIR"
export PATH="${INSTALL_DIR}:${PATH}"

INSTALLED_VER="$("${INSTALL_DIR}/${BIN_NAME}" --version 2>/dev/null || echo "$VERSION")"
printf "\n"
ok "MitsuCode installed: ${INSTALLED_VER}"
printf "  %bBinary:%b  %s/%s\n" "$C_DIM" "$C_RESET" "$INSTALL_DIR" "$BIN_NAME"
printf "  %bNext:%b    Run %bmitsucode doctor%b to verify your setup, then %bmitsucode%b to launch.\n\n" \
  "$C_DIM" "$C_RESET" "$C_BOLD" "$C_RESET" "$C_BOLD" "$C_RESET"
