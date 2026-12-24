#!/usr/bin/env bash
# Install the nightporter executable for this user. No root, Bun or Docker needed.
#
#   curl -fsSL https://raw.githubusercontent.com/dipjyotimetia/nightporter/main/scripts/install.sh | bash
#
# It downloads the newest release for this machine, checks it against the
# release's SHA256SUMS, puts it in ~/.local/bin and starts `nightporter init`.
#
#   NIGHTPORTER_VERSION=0.2.0       install this version instead of the newest
#   NIGHTPORTER_BIN_DIR=DIR         install into DIR instead of ~/.local/bin
#   NIGHTPORTER_NO_INIT=1           do not start the setup questions
#
# Everything is inside main(), which runs on the last line, so a partial
# download under `curl | bash` does nothing.

set -euo pipefail

REPO="dipjyotimetia/nightporter"
BASE="${NIGHTPORTER_RELEASE_BASE:-https://github.com/$REPO/releases}"

say() { printf '%s\n' "$*" >&2; }
die() { printf 'error: %s\n' "$*" >&2; exit 1; }

# The version `releases/latest` redirects to. Prereleases are never "latest".
latest_version() {
  local url
  url="$(curl -fsSL -o /dev/null -w '%{url_effective}' "$BASE/latest")" || return 1
  case "$url" in */tag/v*) printf '%s' "${url##*/tag/v}" ;; *) return 1 ;; esac
}

sha256() {
  if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1"; else shasum -a 256 "$1"; fi | cut -d' ' -f1
}

main() {
  local os arch version asset dir target expected existed=false
  command -v curl >/dev/null 2>&1 || die "curl is needed"
  if [ "$(id -u)" = 0 ]; then die "do not install as root: the agent runs as the user who installs it"; fi
  case "$(uname -s)" in
    Linux) os=linux ;;
    Darwin) os=darwin ;;
    MINGW* | MSYS* | CYGWIN*) die "on Windows the agent runs in WSL 2. In PowerShell: irm https://raw.githubusercontent.com/$REPO/main/scripts/install.ps1 | iex" ;;
    *) die "there is no release for $(uname -s); see docs/setup/quickstart.md for Docker" ;;
  esac
  # The executable is linked against glibc. Without it the failure would only say "not found".
  if [ "$os" = linux ] && [ -z "$(ls /lib*/ld-linux-* /lib/*/ld-linux-* 2>/dev/null)" ]; then
    die "this Linux has no glibc (Alpine, for example), which the executable needs. Use Docker instead: scripts/setup.sh"
  fi
  case "$(uname -m)" in x86_64 | amd64) arch=amd64 ;; aarch64 | arm64) arch=arm64 ;; *) die "there is no release for $(uname -m)" ;; esac

  version="${NIGHTPORTER_VERSION:-}"
  version="${version#v}"
  if [ -z "$version" ]; then
    version="$(latest_version)" || die "no release was found. Until the first one is published, use Docker (scripts/setup.sh) or a checkout; see https://github.com/$REPO"
  fi
  case "$version" in *[!0-9A-Za-z.-]* | "") die "unexpected version: $version" ;; esac

  asset="nightporter-$version-$os-$arch"
  dir="${NIGHTPORTER_BIN_DIR:-$HOME/.local/bin}"
  target="$dir/nightporter"
  [ ! -e "$target" ] || existed=true
  mkdir -p "$dir"
  TMP="$(mktemp -d "$dir/.nightporter.XXXXXX")"
  trap 'rm -rf "$TMP"' EXIT

  say "Downloading nightporter $version for $os/$arch..."
  curl -fsSL --retry 3 -o "$TMP/SHA256SUMS" "$BASE/download/v$version/SHA256SUMS" || die "could not download the checksums of $version"
  curl -fL --retry 3 --progress-bar -o "$TMP/nightporter" "$BASE/download/v$version/$asset" || die "could not download $asset"
  expected="$(awk -v name="$asset" '{ file = $2; sub(/^\*/, "", file); if (file == name) print $1 }' "$TMP/SHA256SUMS")"
  [ -n "$expected" ] || die "the release has no checksum for $asset"
  [ "$(sha256 "$TMP/nightporter")" = "$expected" ] || die "$asset does not match its checksum; nothing was installed"
  chmod 755 "$TMP/nightporter"
  [ "$("$TMP/nightporter" --version)" = "$version" ] || die "the downloaded program does not run on this machine; nothing was installed"
  mv "$TMP/nightporter" "$target"
  say "Installed $target"

  if [ "$existed" = true ]; then
    say "This replaced an earlier copy. If the agent runs in the background: $target service restart"
    say "Next time \`nightporter update\` does this with a backup and an automatic way back."
    return 0
  fi

  case ":$PATH:" in
    *":$dir:"*) ;;
    *) say "Add it to your PATH, for example in $([ "$os" = darwin ] && echo '~/.zprofile' || echo '~/.profile'): export PATH=\"$dir:\$PATH\"" ;;
  esac

  # Under `curl | bash` stdin is the script, so the questions read the terminal.
  if [ -z "${NIGHTPORTER_NO_INIT:-}" ] && { : </dev/tty; } 2>/dev/null; then
    "$target" init </dev/tty
  else
    say "Next: $target init"
  fi
}

main "$@"
