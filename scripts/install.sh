#!/usr/bin/env bash
# Install the always-on executable for this user. No root, Bun or Docker needed.
#
#   curl -fsSL https://raw.githubusercontent.com/dipjyotimetia/always-on-agents/main/scripts/install.sh | bash
#
# It downloads the newest release for this machine, checks it against the
# release's SHA256SUMS, puts it in ~/.local/bin and starts `always-on init`.
#
#   AOA_VERSION=0.2.0       install this version instead of the newest
#   AOA_BIN_DIR=DIR         install into DIR instead of ~/.local/bin
#   AOA_NO_INIT=1           do not start the setup questions
#
# Everything is inside main(), which runs on the last line, so a partial
# download under `curl | bash` does nothing.

set -euo pipefail

REPO="dipjyotimetia/always-on-agents"
BASE="${AOA_RELEASE_BASE:-https://github.com/$REPO/releases}"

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
  case "$(uname -s)" in Linux) os=linux ;; Darwin) os=darwin ;; *) die "there is no release for $(uname -s); see docs/setup/quickstart.md for Docker" ;; esac
  case "$(uname -m)" in x86_64 | amd64) arch=amd64 ;; aarch64 | arm64) arch=arm64 ;; *) die "there is no release for $(uname -m)" ;; esac

  version="${AOA_VERSION:-}"
  version="${version#v}"
  if [ -z "$version" ]; then
    version="$(latest_version)" || die "no release was found. Until the first one is published, use Docker (scripts/setup.sh) or a checkout; see https://github.com/$REPO"
  fi
  case "$version" in *[!0-9A-Za-z.-]* | "") die "unexpected version: $version" ;; esac

  asset="always-on-$version-$os-$arch"
  dir="${AOA_BIN_DIR:-$HOME/.local/bin}"
  target="$dir/always-on"
  [ ! -e "$target" ] || existed=true
  mkdir -p "$dir"
  TMP="$(mktemp -d "$dir/.always-on.XXXXXX")"
  trap 'rm -rf "$TMP"' EXIT

  say "Downloading always-on $version for $os/$arch..."
  curl -fsSL --retry 3 -o "$TMP/SHA256SUMS" "$BASE/download/v$version/SHA256SUMS" || die "could not download the checksums of $version"
  curl -fL --retry 3 --progress-bar -o "$TMP/always-on" "$BASE/download/v$version/$asset" || die "could not download $asset"
  expected="$(awk -v name="$asset" '{ file = $2; sub(/^\*/, "", file); if (file == name) print $1 }' "$TMP/SHA256SUMS")"
  [ -n "$expected" ] || die "the release has no checksum for $asset"
  [ "$(sha256 "$TMP/always-on")" = "$expected" ] || die "$asset does not match its checksum; nothing was installed"
  chmod 755 "$TMP/always-on"
  [ "$("$TMP/always-on" --version)" = "$version" ] || die "the downloaded program does not run on this machine; nothing was installed"
  mv "$TMP/always-on" "$target"
  say "Installed $target"

  if [ "$existed" = true ]; then
    say "This replaced an earlier copy. If the agent runs in the background: $target service restart"
    say "Next time \`always-on update\` does this with a backup and an automatic way back."
    return 0
  fi

  case ":$PATH:" in
    *":$dir:"*) ;;
    *) say "Add it to your PATH, for example in ~/.profile: export PATH=\"$dir:\$PATH\"" ;;
  esac

  # Under `curl | bash` stdin is the script, so the questions read the terminal.
  if [ -z "${AOA_NO_INIT:-}" ] && { : </dev/tty; } 2>/dev/null; then
    "$target" init </dev/tty
  else
    say "Next: $target init"
  fi
}

main "$@"
