#!/bin/sh
set -eu

REPO="2kfi/harness"
BASE_URL="https://github.com/$REPO/releases/download"
API_URL="https://api.github.com/repos/$REPO/releases/latest"

say() { printf '%s\n' "$*"; }
fail() { say "Harness installer: $*" >&2; exit 1; }

OS="$(uname -s 2>/dev/null || true)"
ARCH="$(uname -m 2>/dev/null || true)"

case "$OS" in
  Linux) PLATFORM="linux" ;;
  Darwin) PLATFORM="macos" ;;
  *) fail "Unsupported operating system: $OS. Use the Windows PowerShell installer on Windows." ;;
esac

case "$ARCH" in
  x86_64|amd64) CPU="x64" ;;
  aarch64|arm64) CPU="arm64" ;;
  *) fail "Unsupported CPU architecture: $ARCH" ;;
esac

CLIENT_ASSET="harness-$PLATFORM-$CPU"
WORKER_ASSET="harness-worker-$PLATFORM-$CPU"
SERVER_ASSET="harness-server-$PLATFORM-$CPU"
INSTALL_DIR="${HARNESS_INSTALL_DIR:-$HOME/.local/bin}"

command -v curl >/dev/null 2>&1 || fail "curl is required."
command -v install >/dev/null 2>&1 || fail "install is required."

TAG="$(curl -fsSL --retry 3 -H 'Accept: application/vnd.github+json' "$API_URL" |
  sed -n 's/.*"tag_name":[[:space:]]*"\([^"]*\)".*/\1/p' | head -n 1)"

[ -n "$TAG" ] || fail "Could not find a published Harness release. Check https://github.com/$REPO/releases."

TMP_DIR="$(mktemp -d)"
trap 'rm -rf "$TMP_DIR"' EXIT HUP INT TERM

curl -fsSL --retry 3 "$BASE_URL/$TAG/SHA256SUMS" -o "$TMP_DIR/SHA256SUMS" ||
  fail "The release checksum file is missing."

for ASSET in "$CLIENT_ASSET" "$WORKER_ASSET" "$SERVER_ASSET"; do
  say "Downloading Harness $TAG artifact $ASSET..."
  curl -fL --retry 3 "$BASE_URL/$TAG/$ASSET" -o "$TMP_DIR/$ASSET" ||
    fail "Release asset $ASSET was not found. Check https://github.com/$REPO/releases/$TAG."

  EXPECTED="$(awk -v name="$ASSET" '$2 == name || $2 == "*"name {print $1}' "$TMP_DIR/SHA256SUMS")"
  [ -n "$EXPECTED" ] || fail "No checksum entry for $ASSET."
  if command -v sha256sum >/dev/null 2>&1; then
    ACTUAL="$(sha256sum "$TMP_DIR/$ASSET" | awk '{print $1}')"
  elif command -v shasum >/dev/null 2>&1; then
    ACTUAL="$(shasum -a 256 "$TMP_DIR/$ASSET" | awk '{print $1}')"
  else
    fail "sha256sum or shasum is required to verify the download."
  fi
  [ "$EXPECTED" = "$ACTUAL" ] || fail "Checksum verification failed for $ASSET."

  case "$ASSET" in
    "$CLIENT_ASSET") COMMAND_NAME="harness" ;;
    "$WORKER_ASSET") COMMAND_NAME="harness-worker" ;;
    "$SERVER_ASSET") COMMAND_NAME="harness-server" ;;
  esac
  mkdir -p "$INSTALL_DIR"
  install -m 0755 "$TMP_DIR/$ASSET" "$INSTALL_DIR/$COMMAND_NAME"
  say "Installed $COMMAND_NAME to $INSTALL_DIR/$COMMAND_NAME"
done

case ":$PATH:" in
  *":$INSTALL_DIR:"*) say "Run: harness" ;;
  *) say "Add this directory to PATH, then run: harness"
     say "  export PATH=\"$INSTALL_DIR:\$PATH\"" ;;
esac
say "Client: harness · Worker: harness-worker · Control plane: harness-server"
say "Settings and Worker state live in ~/.harness; Server data lives in ~/.harness-server"
