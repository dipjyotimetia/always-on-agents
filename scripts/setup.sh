#!/usr/bin/env bash
# One-command install of Nightporter with Docker Compose.
#
#   curl -fsSL https://raw.githubusercontent.com/dipjyotimetia/nightporter/main/scripts/setup.sh | bash
#   ./scripts/setup.sh [options]            # from a clone
#   ./scripts/setup.sh update               # backup, new image, undo if it does not start
#   ./scripts/setup.sh uninstall
#   ./scripts/setup.sh backup [--out FILE] [--passphrase-file FILE]
#
# It writes .env (mode 0600) with generated secrets and your model choice,
# records the chosen compose files and profiles in it, pulls or builds the
# image, starts the stack and waits until the agent reports ready. Re-running
# it is safe: existing values in .env are kept and only missing ones are added.
# See docs/setup/quickstart.md. Run with --help for the options.
#
# Everything is inside main(), which runs on the last line, so a partial
# download under `curl | bash` does nothing.

set -euo pipefail

NIGHTPORTER_REPO="${NIGHTPORTER_REPO:-dipjyotimetia/nightporter}"
# Set explicitly to pin the downloaded files; otherwise a versioned image
# (X.Y.Z or X.Y.Z-nobrowser) selects the matching vX.Y.Z files, latest those of
# the newest release, and anything else main.
NIGHTPORTER_REF_EXPLICIT="${NIGHTPORTER_REF:-}"
NIGHTPORTER_REF="${NIGHTPORTER_REF:-main}"
NIGHTPORTER_DEFAULT_IMAGE_REPO="ghcr.io/dipjyotimetia/nightporter"
NIGHTPORTER_LOCAL_IMAGE="nightporter:local"
# env_file with `required:` in compose.yaml needs Compose 2.24.0 or later.
MIN_COMPOSE_VERSION="2.24.0"
OTEL_LGTM_ENDPOINT="http://otel-lgtm:4318"

# Files an install directory needs; fetched from NIGHTPORTER_REF when there is no checkout.
NIGHTPORTER_FILES="compose.yaml compose.sandbox.yaml compose.langfuse.yaml .env.example
deploy/docker/tailscale-serve.json deploy/docker/tailscale-serve-funnel.json deploy/grafana/dashboards.yaml
deploy/grafana/dashboards/nightporter.json scripts/setup.sh"

# ----------------------------------------------------------------------------
# Output

if [ -t 2 ] && [ -z "${NO_COLOR:-}" ]; then
  C_BOLD=$'\033[1m' C_DIM=$'\033[2m' C_RED=$'\033[31m' C_YEL=$'\033[33m' C_GRN=$'\033[32m' C_OFF=$'\033[0m'
else
  C_BOLD="" C_DIM="" C_RED="" C_YEL="" C_GRN="" C_OFF=""
fi

say() { printf '%s\n' "$*" >&2; }
step() { printf '%s==>%s %s\n' "$C_BOLD" "$C_OFF" "$*" >&2; }
warn() { printf '%swarning:%s %s\n' "$C_YEL" "$C_OFF" "$*" >&2; }
die() { printf '%serror:%s %s\n' "$C_RED" "$C_OFF" "$*" >&2; exit 1; }

usage() {
  cat <<'EOF'
Usage: setup.sh [install] [options]
       setup.sh update [--dir DIR] [--image REF] [--skip-backup]
       setup.sh uninstall [--dir DIR] [--purge] [--yes]
       setup.sh backup [--dir DIR] [--out FILE] [--passphrase-file FILE]

Installs Nightporter with Docker Compose: writes .env with generated
secrets, starts the stack and waits until the agent is ready.

Options:
  --provider NAME        anthropic | openai | gemini | openrouter | mock (offline demo, no key).
                         The key is read from ANTHROPIC_API_KEY, OPENAI_API_KEY,
                         GEMINI_API_KEY or OPENROUTER_API_KEY in the environment,
                         or asked for (hidden). For openrouter you can leave it out
                         and sign in on the dashboard.
  --with-observability   Grafana, Tempo, Prometheus and Loki in one container
                         (otel-lgtm), with the agent's OpenTelemetry pointed at it.
  --with-langfuse        Self-hosted Langfuse (compose.langfuse.yaml, 6 containers).
  --with-sandbox         Add compose.sandbox.yaml (bubblewrap for run_command).
  --without-observability, --without-langfuse, --without-sandbox
                         Remove an option chosen by an earlier run.
  --no-browser           Use the image without Chromium (smaller; no browser_* tools).
  --build                Build the image from source instead of pulling it.
  --image REF            Use this image instead of the published one: a release
                         (REPO:0.1.0, REPO:0.1.0-nobrowser), a digest (REPO@sha256:...)
                         or the development channel (REPO:edge). The pin is saved
                         only after the image is available; a failed pull keeps
                         the previous pin and the running stack.
  --port PORT            Host port for the control UI (default 8787, loopback only).
  --dir DIR              Install directory (default: the checkout this script is
                         in, otherwise $NIGHTPORTER_HOME or ~/nightporter).
  --no-start             Write the configuration only.
  --yes, -y              Do not ask; use defaults (mock when no key is available).
  --show-secret          Print the generated operator secret and passwords at the end.
  --skip-backup          With update: do not back up first.
  --purge                With uninstall: also delete the data volumes.
  --out FILE             With backup: where to save the archive on this host
                         (default DIR/backups/nightporter-<time>.npbak, mode 0600).
  --passphrase-file FILE With backup: encrypt with the passphrase in FILE (or set
                         BACKUP_PASSPHRASE). Without one the vault key is left out.
  -h, --help             Show this help.

Without a terminal (or with --yes), a missing image never switches channels or
falls back to a source build: the run stops and says what to choose.

Environment: NIGHTPORTER_REF (git ref for downloaded files; default the vX.Y.Z tag of a
versioned --image, else main), NIGHTPORTER_REPO,
NIGHTPORTER_RAW_BASE (where to download them from instead of GitHub), NIGHTPORTER_HOME,
NIGHTPORTER_IMAGE, NIGHTPORTER_WAIT_SECONDS (default 180), GRAFANA_PORT, LANGFUSE_PORT,
LANGFUSE_INIT_USER_EMAIL, NO_COLOR.
EOF
}

# ----------------------------------------------------------------------------
# Small helpers

have() { command -v "$1" >/dev/null 2>&1; }

# Random lowercase hex, 2*$1 characters.
rand_hex() {
  if have openssl; then
    openssl rand -hex "$1"
  else
    od -An -N"$1" -tx1 /dev/urandom | tr -d ' \n'
  fi
}

# version_ge A B: true when version A >= B (numeric, dot-separated).
version_ge() {
  local a="${1#v}" b="${2#v}" i x y
  a="${a%%[-+]*}" b="${b%%[-+]*}"
  for i in 1 2 3; do
    x="$(printf '%s' "$a" | cut -d. -f"$i")"
    y="$(printf '%s' "$b" | cut -d. -f"$i")"
    x="${x:-0}" y="${y:-0}"
    case "$x$y" in *[!0-9]*) return 1 ;; esac
    if [ "$x" -gt "$y" ]; then return 0; fi
    if [ "$x" -lt "$y" ]; then return 1; fi
  done
  return 0
}

# A controlling terminal we can prompt on, also under `curl | bash`.
tty_ok() { [ "$ASSUME_YES" = false ] && { : </dev/tty; } 2>/dev/null; }

ask() { # ask PROMPT -> answer on stdout
  local reply=""
  printf '%s' "$1" >/dev/tty
  IFS= read -r reply </dev/tty || true
  printf '%s' "$reply"
}

ask_secret() { # ask_secret PROMPT -> answer on stdout, not echoed
  local reply=""
  printf '%s' "$1" >/dev/tty
  IFS= read -rs reply </dev/tty || true
  printf '\n' >/dev/tty
  printf '%s' "$reply"
}

port_in_use() { (exec 3<>"/dev/tcp/127.0.0.1/$1") 2>/dev/null; }

valid_port() {
  case "$1" in '' | *[!0-9]*) return 1 ;; esac
  [ "$1" -ge 1 ] && [ "$1" -le 65535 ]
}

# ----------------------------------------------------------------------------
# .env editing. Values never go on a command line: only shell builtins touch
# them, so they do not show up in `ps`.

ENV_FILE=""
ENV_BACKED_UP=false
ENV_CHANGED=""

env_get() { # env_get KEY -> value of the last KEY= line, unquoted
  local key="$1" line val="" found=false
  [ -f "$ENV_FILE" ] || return 0
  while IFS= read -r line || [ -n "$line" ]; do
    case "$line" in "$key="*) val="${line#"$key="}" found=true ;; esac
  done <"$ENV_FILE"
  [ "$found" = true ] || return 0
  case "$val" in
    \'*\') val="${val#\'}" val="${val%\'}" ;;
    \"*\") val="${val#\"}" val="${val%\"}" ;;
    *) val="${val%% \#*}" ;;
  esac
  printf '%s' "$val"
}

env_quote() {
  case "$1" in
    *[!A-Za-z0-9_./:@,+=-]*)
      case "$1" in *"'"* | *$'\n'*) return 1 ;; esac
      printf "'%s'" "$1"
      ;;
    *) printf '%s' "$1" ;;
  esac
}

env_backup() {
  if [ "$ENV_BACKED_UP" = false ] && [ -f "$ENV_FILE" ]; then
    local bak
    bak="$ENV_FILE.bak.$(date +%Y%m%d%H%M%S)"
    cp -p "$ENV_FILE" "$bak"
    chmod 600 "$bak"
    say "${C_DIM}Backed up .env to $bak${C_OFF}"
  fi
  ENV_BACKED_UP=true
}

# env_write KEY VALUE: replace every KEY= line, or append one.
env_write() {
  local key="$1" val tmp line found=false
  val="$(env_quote "$2")" || die "$key: the value cannot contain a single quote or a newline"
  env_backup
  tmp="$ENV_FILE.tmp.$$"
  (umask 077 && : >"$tmp")
  if [ -f "$ENV_FILE" ]; then
    while IFS= read -r line || [ -n "$line" ]; do
      case "$line" in
        "$key="*) printf '%s=%s\n' "$key" "$val" >>"$tmp" && found=true ;;
        *) printf '%s\n' "$line" >>"$tmp" ;;
      esac
    done <"$ENV_FILE"
  fi
  if [ "$found" = false ]; then printf '%s=%s\n' "$key" "$val" >>"$tmp"; fi
  chmod 600 "$tmp"
  mv "$tmp" "$ENV_FILE"
  ENV_CHANGED="$ENV_CHANGED $key"
}

# env_set KEY VALUE: write only when the value differs.
env_set() {
  if [ "$(env_get "$1")" != "$2" ]; then env_write "$1" "$2"; fi
}

# env_default KEY VALUE: write only when KEY is missing or empty. Existing
# values, secrets above all, are never replaced.
env_default() {
  if [ -z "$(env_get "$1")" ]; then env_write "$1" "$2"; fi
}

# env_unset_if KEY VALUE: drop KEY= lines that still hold VALUE (one we wrote).
env_unset_if() {
  local key="$1" want="$2" tmp line
  [ -f "$ENV_FILE" ] || return 0
  [ "$(env_get "$key")" = "$want" ] || return 0
  env_backup
  tmp="$ENV_FILE.tmp.$$"
  (umask 077 && : >"$tmp")
  while IFS= read -r line || [ -n "$line" ]; do
    case "$line" in "$key="*) ;; *) printf '%s\n' "$line" >>"$tmp" ;; esac
  done <"$ENV_FILE"
  chmod 600 "$tmp"
  mv "$tmp" "$ENV_FILE"
  ENV_CHANGED="$ENV_CHANGED -$key"
}

# Keys defined in .env, for `env -u` so the shell cannot override them.
env_keys() {
  local line
  [ -f "$ENV_FILE" ] || return 0
  while IFS= read -r line || [ -n "$line" ]; do
    case "$line" in
      [A-Za-z_]*=*) printf '%s\n' "${line%%=*}" ;;
    esac
  done <"$ENV_FILE"
}

# List helpers for COMPOSE_FILE (":") and COMPOSE_PROFILES (",").
list_has() { # list_has LIST SEP ITEM
  case "$2$1$2" in *"$2$3$2"*) return 0 ;; *) return 1 ;; esac
}
list_add() { # list_add LIST SEP ITEM -> new list
  if [ -z "$1" ]; then printf '%s' "$3"
  elif list_has "$1" "$2" "$3"; then printf '%s' "$1"
  else printf '%s%s%s' "$1" "$2" "$3"; fi
}
list_remove() { # list_remove LIST SEP ITEM -> new list
  local out="" item rest="$1$2"
  while [ -n "$rest" ]; do
    item="${rest%%"$2"*}"
    rest="${rest#*"$2"}"
    if [ -n "$item" ] && [ "$item" != "$3" ]; then out="$(list_add "$out" "$2" "$item")"; fi
  done
  printf '%s' "$out"
}

# ----------------------------------------------------------------------------
# Docker

COMPOSE_ENV_UNSET=""

dc() { # docker compose in the install directory, with .env authoritative
  local args="" k
  for k in $COMPOSE_ENV_UNSET; do args="$args -u $k"; done
  # shellcheck disable=SC2086 # word splitting of the -u list is intended
  (cd "$NIGHTPORTER_DIR" && env $args docker compose "$@")
}

refresh_compose_env() { COMPOSE_ENV_UNSET="$(env_keys | sort -u | tr '\n' ' ')"; }

service_running() {
  [ -n "$(dc ps --status running -q "$1" 2>/dev/null </dev/null || true)" ]
}

preflight_docker() {
  have docker || die "Docker is not installed. Install Docker Engine or Docker Desktop first: https://docs.docker.com/get-docker/"
  local v
  v="$(docker compose version --short 2>/dev/null || true)"
  [ -n "$v" ] || die "Docker Compose v2 is missing ('docker compose' failed). Install the compose plugin: https://docs.docker.com/compose/install/"
  version_ge "$v" "$MIN_COMPOSE_VERSION" || die "Docker Compose $v is too old; $MIN_COMPOSE_VERSION or later is needed."
  if ! docker info >/dev/null 2>&1; then
    local err
    err="$(docker info 2>&1 || true)"
    case "$err" in *"ermission denied"*)
      die "Cannot talk to the Docker daemon: permission denied. Add yourself to the docker group (sudo usermod -aG docker \$USER, then log in again) or use rootless Docker." ;;
    esac
    die "The Docker daemon is not reachable. Start Docker (Docker Desktop, or: sudo systemctl start docker) and run this again."
  fi
  say "${C_DIM}Docker Compose $v${C_OFF}"
}

# ----------------------------------------------------------------------------
# Files

REFRESHED_FILES="" # "<rel>:<stamp>" of the files install_files replaced, for restore_files
CHECKOUT=""
SCRIPT_HOME="" # an install directory holding this script (scripts/setup.sh)
NIGHTPORTER_DIR=""
MODE="" # in-place | copy | download

detect_checkout() {
  local src="${BASH_SOURCE[0]:-}" d
  if [ -n "$src" ] && [ -f "$src" ]; then
    d="$(cd "$(dirname "$src")/.." && pwd -P)"
    if [ -f "$d/compose.yaml" ] && [ -f "$d/Dockerfile" ] && [ -d "$d/src" ]; then CHECKOUT="$d"
    elif [ -f "$d/compose.yaml" ]; then SCRIPT_HOME="$d"; fi
  fi
}

fetch_file() { # fetch_file REL DEST
  local url="${NIGHTPORTER_RAW_BASE:-https://raw.githubusercontent.com/$NIGHTPORTER_REPO/$NIGHTPORTER_REF}/$1"
  mkdir -p "$(dirname "$2")"
  if have curl; then
    curl -fsSL --retry 3 -o "$2" "$url" </dev/null
  elif have wget; then
    wget -q -O "$2" "$url" </dev/null
  else
    die "curl or wget is needed to download $1"
  fi
}

# install_files REFRESH: copy (from a checkout) or download the compose files
# into NIGHTPORTER_DIR. Existing files are kept unless REFRESH is true; a refreshed
# file that changed is backed up first.
install_files() {
  local refresh="$1" rel dest tmp stamp
  [ "$MODE" = in-place ] && return 0
  stamp="$(date +%Y%m%d%H%M%S)"
  for rel in $NIGHTPORTER_FILES; do
    dest="$NIGHTPORTER_DIR/$rel"
    if [ -f "$dest" ] && [ "$refresh" != true ]; then continue; fi
    tmp="$dest.new.$$"
    mkdir -p "$(dirname "$dest")"
    if [ "$MODE" = copy ]; then
      cp "$CHECKOUT/$rel" "$tmp"
    else
      fetch_file "$rel" "$tmp" || { rm -f "$tmp"; die "Could not download $rel from $NIGHTPORTER_REPO@$NIGHTPORTER_REF"; }
    fi
    if [ -f "$dest" ]; then
      if cmp -s "$tmp" "$dest"; then rm -f "$tmp" && continue; fi
      cp -p "$dest" "$dest.bak.$stamp"
      REFRESHED_FILES="$REFRESHED_FILES $rel:$stamp"
      say "${C_DIM}Updated $rel (previous copy: $rel.bak.$stamp)${C_OFF}"
    fi
    mv "$tmp" "$dest"
  done
  chmod +x "$NIGHTPORTER_DIR/scripts/setup.sh" 2>/dev/null || true
}

# Put back the compose files that install_files replaced in this run.
restore_files() {
  local item rel
  for item in $REFRESHED_FILES; do
    rel="${item%:*}"
    mv "$NIGHTPORTER_DIR/$rel.bak.${item##*:}" "$NIGHTPORTER_DIR/$rel"
  done
  REFRESHED_FILES=""
}

resolve_dir() {
  detect_checkout
  local d="${OPT_DIR:-${NIGHTPORTER_HOME:-}}"
  if [ -z "$d" ]; then
    if [ -n "$CHECKOUT" ]; then d="$CHECKOUT"
    elif [ -n "$SCRIPT_HOME" ]; then d="$SCRIPT_HOME"
    else d="$HOME/nightporter"; fi
  fi
  case "$d" in "~"/*) d="$HOME/${d#"~/"}" ;; esac
  mkdir -p "$d"
  NIGHTPORTER_DIR="$(cd "$d" && pwd -P)"
  if [ -n "$CHECKOUT" ] && [ "$NIGHTPORTER_DIR" = "$CHECKOUT" ]; then MODE=in-place
  elif [ -n "$CHECKOUT" ]; then MODE=copy
  elif [ -f "$NIGHTPORTER_DIR/Dockerfile" ] && [ -d "$NIGHTPORTER_DIR/src" ]; then CHECKOUT="$NIGHTPORTER_DIR" MODE=in-place
  else MODE=download; fi
  ENV_FILE="$NIGHTPORTER_DIR/.env"
}

# Where `docker compose build` finds the source.
build_context() {
  case "$MODE" in
    in-place) printf '.' ;;
    copy) printf '%s' "$CHECKOUT" ;;
    download) printf 'https://github.com/%s.git#%s' "$NIGHTPORTER_REPO" "$NIGHTPORTER_REF" ;;
  esac
}

# ----------------------------------------------------------------------------
# Configuration

provider_key_var() {
  case "$1" in
    anthropic) printf 'ANTHROPIC_API_KEY' ;;
    openai) printf 'OPENAI_API_KEY' ;;
    gemini) printf 'GEMINI_API_KEY' ;;
    openrouter) printf 'OPENROUTER_API_KEY' ;;
    *) printf '' ;;
  esac
}

# The key from the caller's environment, without echoing it anywhere.
provider_key_from_env() {
  case "$1" in
    anthropic) printf '%s' "${ANTHROPIC_API_KEY:-}" ;;
    openai) printf '%s' "${OPENAI_API_KEY:-}" ;;
    gemini) printf '%s' "${GEMINI_API_KEY:-${GOOGLE_API_KEY:-}}" ;;
    openrouter) printf '%s' "${OPENROUTER_API_KEY:-}" ;;
  esac
}

choose_provider() {
  local p="$OPT_PROVIDER" brain answer
  PROVIDER_EXPLICIT=false
  if [ -n "$p" ]; then PROVIDER_EXPLICIT=true; fi
  if [ -z "$p" ]; then
    brain="$(env_get BRAIN)"
    case "$brain" in anthropic | openai | gemini | openrouter | mock) p="$brain" ;; esac
  fi
  if [ -z "$p" ]; then
    for answer in anthropic openai gemini openrouter; do
      if [ -n "$(env_get "$(provider_key_var "$answer")")" ] || [ -n "$(provider_key_from_env "$answer")" ]; then
        p="$answer"
        break
      fi
    done
  fi
  if [ -z "$p" ]; then
    if tty_ok; then
      say ""
      say "Which model provider should the agent use?"
      say "  1) Anthropic   2) OpenAI   3) Gemini   4) OpenRouter   5) mock (offline demo, no key)"
      answer="$(ask "Choose [1-5, default 1]: ")"
      case "$answer" in
        "" | 1 | anthropic) p=anthropic ;;
        2 | openai) p=openai ;;
        3 | gemini) p=gemini ;;
        4 | openrouter) p=openrouter ;;
        5 | mock) p=mock ;;
        *) die "Unknown choice: $answer" ;;
      esac
      PROVIDER_EXPLICIT=true
    else
      p=mock
      warn "No model key found and no terminal to ask on: using the offline mock model. Re-run with --provider anthropic|openai|gemini|openrouter and the key in the environment to use a real model."
    fi
  fi
  case "$p" in anthropic | openai | gemini | openrouter | mock) ;; *) die "--provider must be anthropic, openai, gemini, openrouter or mock" ;; esac
  PROVIDER="$p"
}

# An explicit choice sets BRAIN; otherwise an existing value (auto, say) stays.
save_provider() {
  if [ "$PROVIDER_EXPLICIT" = true ]; then env_set BRAIN "$PROVIDER"; else env_default BRAIN "$PROVIDER"; fi
}

# BRAIN is saved last: without its key the agent would not start, and a refused choice must leave a working setup alone.
configure_provider() {
  local var key
  var="$(provider_key_var "$PROVIDER")"
  if [ "$PROVIDER" = mock ] || [ -n "$(env_get "$var")" ]; then
    save_provider
    return 0
  fi
  key="$(provider_key_from_env "$PROVIDER")"
  if [ -z "$key" ] && tty_ok; then
    key="$(ask_secret "Paste your $var (input hidden): ")"
  fi
  # Strip surrounding whitespace from a pasted key.
  key="${key#"${key%%[![:space:]]*}"}"
  key="${key%"${key##*[![:space:]]}"}"
  if [ -z "$key" ] && [ "$PROVIDER" = openrouter ]; then
    say "No key given. Sign in to OpenRouter on the dashboard's Models screen once the agent is up."
    save_provider
    return 0
  fi
  [ -n "$key" ] || die "$var is not set. Export it before running this script, or run it in a terminal to be asked."
  case "$key" in *[[:space:]]*) die "$var contains whitespace; check the value." ;; esac
  env_write "$var" "$key"
  save_provider
}

configure() {
  local new=false files profiles img port gport lport
  if [ ! -f "$ENV_FILE" ]; then
    new=true
    ENV_BACKED_UP=true # nothing to back up yet
    (umask 077 && cat >"$ENV_FILE" <<'EOF'
# Nightporter settings for Docker Compose, written by scripts/setup.sh.
# Compose reads this file for ${VAR} interpolation and passes it to the agent
# container (env_file). .env.example lists every other setting.
# Keep it private: it holds the operator secret and, if set, your model key.
EOF
    )
  fi
  chmod 600 "$ENV_FILE"

  # Secrets the runtime requires when it listens inside a container.
  env_default APPROVAL_SECRET "$(rand_hex 32)"
  env_default WEBHOOK_SECRET "$(rand_hex 32)"

  choose_provider
  configure_provider

  # Host port of the control UI.
  if [ -n "$OPT_PORT" ]; then
    valid_port "$OPT_PORT" || die "--port must be a number between 1 and 65535"
    env_set PORT "$OPT_PORT"
  fi
  port="$(env_get PORT)"
  port="${port:-8787}"
  valid_port "$port" || die "PORT in .env is not a valid port: $port"
  if [ "$port" != 8787 ]; then
    # The runtime checks the Host header; a different published port must be listed.
    local hosts
    hosts="$(env_get ALLOWED_HOSTS)"
    hosts="$(list_add "$hosts" , "localhost:$port")"
    hosts="$(list_add "$hosts" , "127.0.0.1:$port")"
    env_set ALLOWED_HOSTS "$hosts"
  fi
  UI_PORT="$port"

  # Compose files and profiles, kept in .env so plain `docker compose` uses them.
  files="$(env_get COMPOSE_FILE)"
  files="${files:-compose.yaml}"
  list_has "$files" : compose.yaml || files="compose.yaml:$files"
  profiles="$(env_get COMPOSE_PROFILES)"

  case "$OPT_SANDBOX" in
    on) files="$(list_add "$files" : compose.sandbox.yaml)" ;;
    off) files="$(list_remove "$files" : compose.sandbox.yaml)" ;;
  esac
  case "$OPT_LANGFUSE" in
    on)
      files="$(list_add "$files" : compose.langfuse.yaml)"
      env_set LANGFUSE_ENABLED true
      ;;
    off)
      files="$(list_remove "$files" : compose.langfuse.yaml)"
      # Keep the project keys for reuse without falling back to Langfuse Cloud.
      env_set LANGFUSE_ENABLED false
      ;;
  esac
  case "$OPT_OBSERVABILITY" in
    on) profiles="$(list_add "$profiles" , observability)" ;;
    off) profiles="$(list_remove "$profiles" , observability)" ;;
  esac
  if [ -f "$NIGHTPORTER_DIR/compose.override.yaml" ]; then files="$(list_add "$files" : compose.override.yaml)"; fi
  env_set COMPOSE_FILE "$files"
  if [ -n "$profiles" ] || [ -n "$(env_get COMPOSE_PROFILES)" ]; then env_set COMPOSE_PROFILES "$profiles"; fi

  WITH_SANDBOX=false WITH_LANGFUSE=false WITH_OBSERVABILITY=false
  if list_has "$files" : compose.sandbox.yaml; then WITH_SANDBOX=true; fi
  if list_has "$files" : compose.langfuse.yaml; then WITH_LANGFUSE=true; fi
  if list_has "$profiles" , observability; then WITH_OBSERVABILITY=true; fi

  # Observability: otel-lgtm on the Compose network.
  gport="${GRAFANA_PORT:-}"
  if [ "$WITH_OBSERVABILITY" = true ]; then
    if [ -n "$gport" ]; then env_set GRAFANA_PORT "$gport"; fi
    gport="$(env_get GRAFANA_PORT)"
    gport="${gport:-3000}"
    env_default GRAFANA_ADMIN_PASSWORD "$(rand_hex 16)"
    env_default OTEL_EXPORTER_OTLP_ENDPOINT "$OTEL_LGTM_ENDPOINT"
    if [ "$(env_get OTEL_EXPORTER_OTLP_ENDPOINT)" != "$OTEL_LGTM_ENDPOINT" ]; then
      warn "OTEL_EXPORTER_OTLP_ENDPOINT in .env points at $(env_get OTEL_EXPORTER_OTLP_ENDPOINT), not the bundled otel-lgtm; leaving it."
    fi
    env_default TRACE_URL_TEMPLATE "$(grafana_trace_url "$gport")"
  elif [ "$OPT_OBSERVABILITY" = off ]; then
    gport="$(env_get GRAFANA_PORT)"
    env_unset_if OTEL_EXPORTER_OTLP_ENDPOINT "$OTEL_LGTM_ENDPOINT"
    env_unset_if TRACE_URL_TEMPLATE "$(grafana_trace_url "${gport:-3000}")"
  fi
  GRAFANA_UI_PORT="${gport:-3000}"

  # Langfuse: every secret generated once, then kept.
  lport="${LANGFUSE_PORT:-}"
  if [ "$WITH_LANGFUSE" = true ]; then
    if [ -n "$lport" ]; then env_set LANGFUSE_PORT "$lport"; fi
    env_default LANGFUSE_POSTGRES_PASSWORD "$(rand_hex 16)"
    env_default LANGFUSE_CLICKHOUSE_PASSWORD "$(rand_hex 16)"
    env_default LANGFUSE_REDIS_PASSWORD "$(rand_hex 16)"
    env_default LANGFUSE_MINIO_PASSWORD "$(rand_hex 16)"
    env_default LANGFUSE_SALT "$(rand_hex 16)"
    env_default LANGFUSE_ENCRYPTION_KEY "$(rand_hex 32)"
    env_default LANGFUSE_NEXTAUTH_SECRET "$(rand_hex 32)"
    env_default LANGFUSE_PUBLIC_KEY "pk-lf-$(rand_hex 16)"
    env_default LANGFUSE_SECRET_KEY "sk-lf-$(rand_hex 16)"
    env_default LANGFUSE_INIT_USER_EMAIL "${LANGFUSE_INIT_USER_EMAIL:-admin@nightporter.local}"
    # Letters, digits and a symbol, as Langfuse's password rules ask.
    env_default LANGFUSE_INIT_USER_PASSWORD "$(rand_hex 12)-Lf1"
    # Self-hosted, so traces stay on this machine: capture prompts and tool output.
    # Untrusted content stays withheld (TELEMETRY_CAPTURE_UNTRUSTED). An existing value,
    # such as false, is kept.
    env_default LANGFUSE_CAPTURE_CONTENT true
    case "$(env_get LANGFUSE_BASE_URL)" in
      "" | http://langfuse-web:3000) ;;
      *) warn "LANGFUSE_BASE_URL in .env is replaced by http://langfuse-web:3000 while compose.langfuse.yaml is in use." ;;
    esac
  fi
  lport="$(env_get LANGFUSE_PORT)"
  LANGFUSE_UI_PORT="${lport:-3100}"

  # Image: published by default; the slim variant without Chromium on request.
  if [ "$OPT_NO_BROWSER" = true ]; then
    env_default INSTALL_BROWSER false
    env_default BROWSER false
    [ "$(env_get BROWSER)" = false ] || warn "BROWSER=$(env_get BROWSER) in .env, but the no-browser image has no Chromium."
  fi
  img="${OPT_IMAGE:-}"
  if [ -n "$img" ]; then
    # Saved by ensure_image once the image is on this machine, so a failed pull
    # leaves the previous pin. Without a start there is nothing to verify.
    if [ "$OPT_START" = false ]; then env_set NIGHTPORTER_IMAGE "$img"; fi
  elif [ "$OPT_NO_BROWSER" = true ] && [ -z "$(env_get NIGHTPORTER_IMAGE)" ]; then
    env_set NIGHTPORTER_IMAGE "$NIGHTPORTER_DEFAULT_IMAGE_REPO:latest-nobrowser"
  fi
  if [ "$MODE" != in-place ]; then env_default NIGHTPORTER_BUILD_CONTEXT "$(build_context)"; fi

  if [ "$new" = true ]; then
    say "Wrote $ENV_FILE (mode 0600)."
  elif [ -n "$ENV_CHANGED" ]; then
    say "Updated $ENV_FILE:$(printf '%s' "$ENV_CHANGED" | tr ' ' '\n' | sort -u | tr '\n' ' ')"
  else
    say "$ENV_FILE is up to date."
  fi
}

grafana_trace_url() { # Grafana Explore on the Tempo datasource, with {traceId} left for the runtime
  printf 'http://localhost:%s/explore?schemaVersion=1&orgId=1&panes=%s' "$1" \
    '%7B%22trace%22%3A%7B%22datasource%22%3A%22tempo%22%2C%22queries%22%3A%5B%7B%22refId%22%3A%22A%22%2C%22datasource%22%3A%7B%22type%22%3A%22tempo%22%2C%22uid%22%3A%22tempo%22%7D%2C%22queryType%22%3A%22traceql%22%2C%22query%22%3A%22{traceId}%22%7D%5D%2C%22range%22%3A%7B%22from%22%3A%22now-24h%22%2C%22to%22%3A%22now%22%7D%7D%7D'
}

default_image() {
  if [ "$(env_get INSTALL_BROWSER)" = false ]; then
    printf '%s:latest-nobrowser' "$NIGHTPORTER_DEFAULT_IMAGE_REPO"
  else
    printf '%s:latest' "$NIGHTPORTER_DEFAULT_IMAGE_REPO"
  fi
}

current_image() {
  local img
  if [ -n "$OPT_IMAGE" ]; then printf '%s' "$OPT_IMAGE" && return; fi
  img="$(env_get NIGHTPORTER_IMAGE)"
  if [ -n "$img" ]; then printf '%s' "$img"; else default_image; fi
}

# The release version in a published image reference (0.1.0 for REPO:0.1.0-nobrowser).
image_release() {
  local tag
  case "$1" in "$NIGHTPORTER_DEFAULT_IMAGE_REPO":*) ;; *) return 0 ;; esac
  case "$1" in *@*) return 0 ;; esac
  tag="${1#"$NIGHTPORTER_DEFAULT_IMAGE_REPO":}"
  tag="${tag%-nobrowser}"
  if [[ "$tag" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]; then printf '%s' "$tag"; fi
}

# The release that `latest` images belong to; nothing before the first one, or offline.
latest_release() {
  local url
  have curl || return 0
  url="$(curl -fsSL -o /dev/null -w '%{url_effective}' "https://github.com/$NIGHTPORTER_REPO/releases/latest" </dev/null 2>/dev/null)" || return 0
  if [[ "$url" =~ /tag/v([0-9]+\.[0-9]+\.[0-9]+)$ ]]; then printf '%s' "${BASH_REMATCH[1]}"; fi
}

# Download the compose files of the selected release rather than main, so a
# released runtime never runs with unreviewed files from the development branch.
select_files_ref() {
  local release image
  [ -z "$NIGHTPORTER_REF_EXPLICIT" ] || return 0
  image="$(current_image)"
  release="$(image_release "$image")"
  if [ -z "$release" ] && [ "$MODE" = download ] && [ "$OPT_BUILD" = false ] && is_stable_alias "$image"; then
    release="$(latest_release)"
  fi
  if [ -n "$release" ]; then NIGHTPORTER_REF="v$release"; fi
}

# Moving stable aliases chosen by default (not an explicit --image).
is_stable_alias() {
  case "$1" in
    "$NIGHTPORTER_DEFAULT_IMAGE_REPO:latest" | "$NIGHTPORTER_DEFAULT_IMAGE_REPO:latest-nobrowser") return 0 ;;
  esac
  return 1
}

is_edge() {
  case "$1" in "$NIGHTPORTER_DEFAULT_IMAGE_REPO:edge" | "$NIGHTPORTER_DEFAULT_IMAGE_REPO:edge-nobrowser") return 0 ;; esac
  return 1
}

image_cached() { docker image inspect "$1" >/dev/null 2>&1 </dev/null; }

PULL_ERROR=""
pull_image() { # pull_image REF -> 0 when pulled; the error is in PULL_ERROR
  local out
  if out="$(docker pull "$1" </dev/null 2>&1)"; then
    PULL_ERROR=""
    return 0
  fi
  PULL_ERROR="$(printf '%s\n' "$out" | grep -v '^[[:space:]]*$' | tail -n 3)"
  return 1
}

# Save the image that is now available locally as the installation's pin.
pin_image() {
  env_set NIGHTPORTER_IMAGE "$1"
  refresh_compose_env
}

# The default stable alias could not be pulled (not published yet, or the
# registry is unreachable). Ask what to do; never switch channels unattended.
stable_unavailable() {
  local img="$1" edge choice cached=false
  edge="$NIGHTPORTER_DEFAULT_IMAGE_REPO:edge${img#"$NIGHTPORTER_DEFAULT_IMAGE_REPO:latest"}"
  if image_cached "$img"; then cached=true; fi
  if ! tty_ok; then
    if [ "$cached" = true ]; then
      warn "Could not pull $img; using the copy already on this machine."
      warn "$PULL_ERROR"
      pin_image "$img"
      return 0
    fi
    say "$PULL_ERROR"
    die "Could not pull $img and there is no copy on this machine. The saved image and any running containers are unchanged. Retry later, or choose explicitly: --image $edge (development builds) or --build (from source)."
  fi
  while :; do
    warn "Could not pull $img:"
    say "$PULL_ERROR"
    say "  1) Retry the pull"
    if [ "$cached" = true ]; then say "  2) Use the copy of $img already on this machine"; fi
    say "  3) Use the development channel ($edge)"
    say "  4) Build from source"
    say "  5) Stop without changes"
    choice="$(ask 'Choose [1-5]: ')"
    case "$choice" in
      1) if pull_image "$img"; then pin_image "$img" && return 0; fi ;;
      2) if [ "$cached" = true ]; then pin_image "$img" && return 0; fi ;;
      3)
        if pull_image "$edge"; then
          pin_image "$edge"
          say "Following the development channel. Return to stable releases with: ./scripts/setup.sh update --image $img"
          return 0
        fi
        ;;
      4) build_image && return 0 ;;
      5) die "Stopped. The saved image and any running containers are unchanged." ;;
    esac
  done
}

# ----------------------------------------------------------------------------
# Start

check_ports() {
  if ! service_running agent && port_in_use "$UI_PORT"; then
    die "Port $UI_PORT is already in use on 127.0.0.1. Pick another with --port."
  fi
  if [ "$WITH_OBSERVABILITY" = true ] && ! service_running otel-lgtm && port_in_use "$GRAFANA_UI_PORT"; then
    die "Port $GRAFANA_UI_PORT (Grafana) is in use. Run again with GRAFANA_PORT=<free port> in the environment."
  fi
  if [ "$WITH_LANGFUSE" = true ] && ! service_running langfuse-web && port_in_use "$LANGFUSE_UI_PORT"; then
    die "Port $LANGFUSE_UI_PORT (Langfuse) is in use. Run again with LANGFUSE_PORT=<free port> in the environment."
  fi
}

build_image() {
  local ctx previous rev=""
  ctx="$(env_get NIGHTPORTER_BUILD_CONTEXT)"
  if [ -n "$CHECKOUT" ] && have git; then
    rev="$(git -C "$CHECKOUT" rev-parse HEAD 2>/dev/null || true)"
    if [ -n "$rev" ] && [ -n "$(git -C "$CHECKOUT" status --porcelain 2>/dev/null || true)" ]; then rev="$rev-dirty"; fi
  fi
  case "${ctx:-}" in *"#"*) [ -n "$rev" ] || rev="${ctx##*#}" ;; esac
  # Record what the local tag was built from: the source revision and browser choice.
  env_set NIGHTPORTER_BUILD_REVISION "${rev:-unknown}"
  env_default INSTALL_BROWSER true
  # Compose tags the build with NIGHTPORTER_IMAGE, so point it at the local tag first:
  # a source build must never be tagged as a published image.
  previous="$(env_get NIGHTPORTER_IMAGE)"
  pin_image "$NIGHTPORTER_LOCAL_IMAGE"
  step "Building $NIGHTPORTER_LOCAL_IMAGE from ${ctx:-$NIGHTPORTER_DIR} at ${rev:-an unknown revision}, browser $(env_get INSTALL_BROWSER) (several minutes the first time)"
  if ! dc build agent </dev/null; then
    if [ -n "$previous" ]; then pin_image "$previous"; else env_unset_if NIGHTPORTER_IMAGE "$NIGHTPORTER_LOCAL_IMAGE"; refresh_compose_env; fi
    die "The image build failed. See the output above; docs/setup/docker.md#build-from-source has the details."
  fi
}

# Make sure the agent image exists locally: pull it, or build it when asked.
# What happens when the default image cannot be pulled is in stable_unavailable.
ensure_image() {
  local img saved
  img="$(current_image)"
  if [ "$OPT_BUILD" = true ]; then build_image; return; fi
  if [ "$img" = "$NIGHTPORTER_LOCAL_IMAGE" ]; then
    # An earlier run built locally. Outside a checkout, switch to the published
    # image once it can be pulled; in a checkout keep building from source.
    if [ "$MODE" != in-place ] && [ -z "$OPT_IMAGE" ]; then
      img="$(default_image)"
      say "Checking whether $img is published now"
      if pull_image "$img"; then
        pin_image "$img"
        return
      fi
    fi
    step "Rebuilding $NIGHTPORTER_LOCAL_IMAGE from source"
    build_image
    return
  fi
  case "$img" in
    */*) ;;
    *) # A bare local name such as nightporter:ci: nothing to pull.
      if image_cached "$img"; then
        say "Using the local image $img"
        pin_image "$img"
        return
      fi
      ;;
  esac
  if is_edge "$img" && [ -z "$OPT_IMAGE" ]; then
    say "This installation follows the development channel ($img). For stable releases run: ./scripts/setup.sh update --image $NIGHTPORTER_DEFAULT_IMAGE_REPO:latest${img#"$NIGHTPORTER_DEFAULT_IMAGE_REPO:edge"}"
  fi
  step "Pulling $img"
  if pull_image "$img"; then pin_image "$img" && return; fi
  if is_stable_alias "$img" && [ -z "$OPT_IMAGE" ]; then
    stable_unavailable "$img"
    return
  fi
  # An explicit version, digest, channel or custom image: never substitute
  # another one, never fall through to a source build, and keep the old pin.
  saved="$(env_get NIGHTPORTER_IMAGE)"
  say "$PULL_ERROR"
  die "Could not pull $img. The saved image (${saved:-the default}) and any running containers are unchanged. Retry when the registry is reachable, or choose another image with --image."
}

wait_ready() {
  local deadline cid secs="${NIGHTPORTER_WAIT_SECONDS:-180}"
  deadline=$(($(date +%s) + secs))
  step "Waiting for the agent to report ready (up to ${secs}s)"
  while [ "$(date +%s)" -lt "$deadline" ]; do
    if have curl; then
      if curl -fs -o /dev/null "http://127.0.0.1:$UI_PORT/ready" </dev/null; then return 0; fi
    else
      cid="$(dc ps -q agent 2>/dev/null </dev/null || true)"
      if [ -n "$cid" ] && [ "$(docker inspect -f '{{if .State.Health}}{{.State.Health.Status}}{{end}}' "$cid" 2>/dev/null)" = healthy ]; then
        return 0
      fi
    fi
    sleep 2
  done
  return 1
}

wait_http() { # wait_http URL SECONDS -> 0 when it answers 2xx/3xx
  local deadline
  have curl || return 1
  deadline=$(($(date +%s) + $2))
  while [ "$(date +%s)" -lt "$deadline" ]; do
    if curl -fs -o /dev/null "$1" </dev/null; then return 0; fi
    sleep 3
  done
  return 1
}

# The image an update replaces; empty outside an update of a running agent.
OLD_IMAGE_ID="" OLD_PIN="" UPDATE_BACKUP=""

# The new version did not start: run the old image with the old files again.
# Data needs no restore, because a build refuses a database of another format
# instead of changing it. Exits; returns only when there is nothing to undo.
undo_update() {
  local ref where=""
  [ -n "$OLD_IMAGE_ID" ] || return 0
  step "The new version did not start. Going back to the previous one"
  restore_files
  ref="${OLD_PIN:-$(default_image)}"
  # A tag such as latest now names the new image; a digest still names the old one.
  case "$ref" in *@*) ;; *) docker tag "$OLD_IMAGE_ID" "$ref" </dev/null || true ;; esac
  pin_image "$ref"
  OLD_IMAGE_ID=""
  if [ -n "$UPDATE_BACKUP" ]; then where=" A backup from before the update is in the data volume: $UPDATE_BACKUP."; fi
  if dc up -d --no-build </dev/null && wait_ready; then
    die "The update did not start, so the previous version is running again. The log above says why.$where"
  fi
  die "The update did not start, and the previous version did not come back either. See: cd $NIGHTPORTER_DIR && docker compose logs agent.$where"
}

start_stack() {
  refresh_compose_env
  dc config -q </dev/null || die "docker compose rejected the configuration in $NIGHTPORTER_DIR (see above)."
  check_ports
  ensure_image
  step "Pulling the other images"
  dc pull --ignore-buildable --quiet </dev/null || warn "Some images could not be pulled; Compose will try again on start."
  step "Starting the stack"
  if ! dc up -d --no-build --remove-orphans </dev/null; then
    undo_update
    die "docker compose up failed (see above)."
  fi
  # Without a version to go back to, the new files belong to what runs now.
  if [ -z "$OLD_IMAGE_ID" ]; then REFRESHED_FILES=""; fi
  # --remove-orphans leaves services of a profile that was switched off.
  if [ "$WITH_OBSERVABILITY" = false ] && [ "$OPT_OBSERVABILITY" = off ]; then
    dc --profile observability rm --stop --force otel-lgtm </dev/null >/dev/null 2>&1 || true
  fi
  if ! wait_ready; then
    say ""
    dc ps </dev/null >&2 || true
    say ""
    dc logs --tail 80 agent </dev/null >&2 || true
    undo_update
    die "The agent did not report ready in time. Check the logs above, then: cd $NIGHTPORTER_DIR && docker compose logs -f agent"
  fi
  REFRESHED_FILES=""
  say "${C_GRN}The agent is ready.${C_OFF}"
  if [ "$WITH_OBSERVABILITY" = true ] && ! wait_http "http://127.0.0.1:$GRAFANA_UI_PORT/api/health" 90; then
    warn "Grafana is not answering yet on port $GRAFANA_UI_PORT; it may still be starting (docker compose logs otel-lgtm)."
  fi
  if [ "$WITH_LANGFUSE" = true ]; then
    step "Waiting for Langfuse (database migrations take a minute or two on first start)"
    wait_http "http://127.0.0.1:$LANGFUSE_UI_PORT/api/public/health" 300 ||
      warn "Langfuse is not answering yet on port $LANGFUSE_UI_PORT (docker compose logs langfuse-web)."
  fi
}

summary() {
  local started="$1" cdcmd
  cdcmd="cd $NIGHTPORTER_DIR"
  say ""
  say "${C_BOLD}nightporter${C_OFF} in $NIGHTPORTER_DIR"
  say ""
  say "  Control UI     http://localhost:$UI_PORT/ui"
  say "  Sign in with   Your operator password, or APPROVAL_SECRET from $ENV_FILE if no password is set"
  say "  Set password   docker compose exec agent bun dist/cli.js auth setup"
  say "  Model          $(env_get BRAIN)"
  if [ "$WITH_OBSERVABILITY" = true ]; then
    say "  Grafana        http://localhost:$GRAFANA_UI_PORT  (user admin, password GRAFANA_ADMIN_PASSWORD in .env)"
  fi
  if [ "$WITH_LANGFUSE" = true ]; then
    say "  Langfuse       http://localhost:$LANGFUSE_UI_PORT  (user $(env_get LANGFUSE_INIT_USER_EMAIL), password LANGFUSE_INIT_USER_PASSWORD in .env)"
  fi
  if [ "$WITH_SANDBOX" = true ]; then say "  Sandbox        bubblewrap (compose.sandbox.yaml)"; fi
  if [ "$OPT_SHOW_SECRET" = true ]; then
    say ""
    say "  APPROVAL_SECRET=$(env_get APPROVAL_SECRET)"
    if [ "$WITH_OBSERVABILITY" = true ]; then say "  GRAFANA_ADMIN_PASSWORD=$(env_get GRAFANA_ADMIN_PASSWORD)"; fi
    if [ "$WITH_LANGFUSE" = true ]; then say "  LANGFUSE_INIT_USER_PASSWORD=$(env_get LANGFUSE_INIT_USER_PASSWORD)"; fi
  else
    say "  Show secrets   grep -E '^(APPROVAL_SECRET|GRAFANA_ADMIN_PASSWORD|LANGFUSE_INIT_USER_PASSWORD)=' $ENV_FILE"
  fi
  say ""
  if [ "$started" = false ]; then
    say "Not started (--no-start). Start it with:"
    say "  $cdcmd && docker compose up -d"
    say ""
  fi
  say "Next:"
  say "  $cdcmd"
  say "  docker compose exec agent bun dist/cli.js doctor          # check the setup"
  say "  docker compose exec agent bun dist/cli.js telemetry test  # send a test trace"
  say "  docker compose logs -f agent                               # follow the logs"
  say "  docker compose stop                                        # stop (docker compose up -d starts it again)"
  say "  ./scripts/setup.sh update                                  # back up, get the new image and restart"
  say "  ./scripts/setup.sh backup --passphrase-file FILE           # encrypted backup saved on this host"
  say "  ./scripts/setup.sh uninstall                               # remove the containers (asks before deleting data)"
  say ""
  say "Docs: https://github.com/$NIGHTPORTER_REPO/blob/main/docs/setup/quickstart.md"
}

# ----------------------------------------------------------------------------
# Commands

cmd_install() {
  select_files_ref
  step "Installing into $NIGHTPORTER_DIR ($MODE)"
  if [ "$OPT_START" = true ]; then preflight_docker; fi
  install_files false
  configure
  if [ "$WITH_SANDBOX" = true ] && [ "$(cat /proc/sys/kernel/apparmor_restrict_unprivileged_userns 2>/dev/null || echo 0)" = 1 ]; then
    warn "This host restricts unprivileged user namespaces, so bubblewrap cannot start. Allow them with: sudo sysctl kernel.apparmor_restrict_unprivileged_userns=0 (see docs/setup/docker.md#command-sandbox)"
  fi
  if [ "$OPT_START" = true ]; then
    start_stack
    if tty_ok && grep -q '"passwordConfigured":false' <<<"$(dc exec -T agent bun dist/cli.js auth status </dev/null 2>/dev/null || true)"; then
      case "$(ask 'Create an operator password now (15+ characters)? [Y/n] ')" in
        n|N|no|NO) ;;
        *) dc exec agent bun dist/cli.js auth setup </dev/tty >/dev/tty || warn "Password setup incomplete. Run auth setup to retry." ;;
      esac
    fi
    summary true
  else
    if have docker && docker compose version >/dev/null 2>&1; then
      refresh_compose_env
      dc config -q </dev/null || die "docker compose rejected the configuration in $NIGHTPORTER_DIR (see above)."
    fi
    summary false
  fi
}

cmd_update() {
  [ -f "$ENV_FILE" ] || die "No .env in $NIGHTPORTER_DIR. Run the install first."
  preflight_docker
  refresh_compose_env
  if service_running agent; then
    OLD_IMAGE_ID="$(docker inspect -f '{{.Image}}' "$(dc ps -q agent </dev/null)" 2>/dev/null </dev/null || true)"
    OLD_PIN="$(env_get NIGHTPORTER_IMAGE)"
    if [ "$OPT_SKIP_BACKUP" = false ]; then
      step "Backing up first"
      UPDATE_BACKUP="$(dc exec -T agent bun dist/cli.js backup --managed </dev/null)" ||
        die "The backup failed (see above), so nothing was changed. To update anyway: ./scripts/setup.sh update --skip-backup"
      UPDATE_BACKUP="$(sed -n 's/^ *"out": "\(.*\)",*$/\1/p' <<<"$UPDATE_BACKUP" | head -n 1)"
      say "Saved ${UPDATE_BACKUP:-a backup} in the data volume."
    fi
  else
    warn "The agent is not running, so there is no backup and no automatic way back."
  fi
  if [ "$MODE" = in-place ]; then
    say "Running from a checkout: update the source with git pull first; the compose files here are used as they are."
  else
    select_files_ref
    step "Refreshing the compose files from $NIGHTPORTER_REPO@$NIGHTPORTER_REF"
    # Until the new version starts, a failure such as an image that cannot be pulled
    # must not leave the running one with files of another release.
    trap restore_files EXIT
    install_files true
  fi
  # Re-read options from .env without changing them.
  OPT_PROVIDER="" OPT_SANDBOX="" OPT_LANGFUSE="" OPT_OBSERVABILITY=""
  configure
  start_stack
  summary true
}

cmd_backup() {
  local out tmp
  [ -f "$ENV_FILE" ] || die "No .env in $NIGHTPORTER_DIR. Run the install first."
  preflight_docker
  refresh_compose_env
  service_running agent || die "The agent container is not running. Start it with: cd $NIGHTPORTER_DIR && docker compose up -d"
  out="${OPT_OUT:-$NIGHTPORTER_DIR/backups/nightporter-$(date -u +%Y%m%dT%H%M%SZ).npbak}"
  [ ! -e "$out" ] || die "$out already exists"
  if [ -n "$OPT_PASSPHRASE_FILE" ]; then
    [ -r "$OPT_PASSPHRASE_FILE" ] || die "Cannot read $OPT_PASSPHRASE_FILE"
    BACKUP_PASSPHRASE="$(cat "$OPT_PASSPHRASE_FILE")"
  fi
  # Passed to `docker compose exec` by name only, never on a command line.
  export BACKUP_PASSPHRASE="${BACKUP_PASSPHRASE:-}"
  [ -n "$BACKUP_PASSPHRASE" ] || warn "No passphrase: the archive is not encrypted and leaves out the vault key. Use --passphrase-file or BACKUP_PASSPHRASE."
  mkdir -p "$(dirname "$out")"
  tmp="$out.partial"
  step "Writing $out"
  if ! (umask 077 && dc exec -T -e BACKUP_PASSPHRASE agent bun dist/cli.js backup --out - >"$tmp" </dev/null); then
    rm -f "$tmp"
    die "The backup failed (see above)."
  fi
  chmod 600 "$tmp"
  mv "$tmp" "$out"
  step "Verifying the archive"
  dc exec -T -e BACKUP_PASSPHRASE agent bun dist/cli.js backup verify - <"$out" >/dev/null ||
    die "$out did not verify (see above)."
  say ""
  say "Saved $out (mode 0600). Copy it off this machine; see docs/backup-and-restore.md to restore."
}

cmd_uninstall() {
  local answer purge="$OPT_PURGE"
  [ -f "$ENV_FILE" ] || die "No .env in $NIGHTPORTER_DIR; nothing to uninstall."
  preflight_docker
  refresh_compose_env
  if [ "$purge" = false ] && tty_ok; then
    answer="$(ask "Also delete the data volumes (agent memory, sessions, workspace, Grafana and Langfuse data)? This cannot be undone. [y/N] ")"
    case "$answer" in y | Y | yes | YES) purge=true ;; esac
  fi
  if [ "$purge" = true ]; then
    step "Removing the containers and their volumes"
    dc --profile observability --profile tailscale down --volumes --remove-orphans </dev/null
  else
    step "Removing the containers (volumes kept)"
    dc --profile observability --profile tailscale down --remove-orphans </dev/null
  fi
  say ""
  say "Removed. $ENV_FILE and the files in $NIGHTPORTER_DIR are still there; delete them yourself if you no longer need them."
  if [ "$purge" = false ]; then say "The data volumes are kept; remove them later with: cd $NIGHTPORTER_DIR && docker compose down --volumes"; fi
}

# ----------------------------------------------------------------------------

main() {
  COMMAND=install
  OPT_PROVIDER="" OPT_SANDBOX="" OPT_LANGFUSE="" OPT_OBSERVABILITY=""
  OPT_NO_BROWSER=false OPT_BUILD=false OPT_IMAGE="${NIGHTPORTER_IMAGE:-}" OPT_PORT="" OPT_DIR=""
  OPT_START=true OPT_SHOW_SECRET=false OPT_PURGE=false OPT_SKIP_BACKUP=false ASSUME_YES=false
  OPT_OUT="" OPT_PASSPHRASE_FILE=""
  PROVIDER="" PROVIDER_EXPLICIT=false UI_PORT=8787 GRAFANA_UI_PORT=3000 LANGFUSE_UI_PORT=3100
  WITH_SANDBOX=false WITH_LANGFUSE=false WITH_OBSERVABILITY=false

  local arg val
  while [ $# -gt 0 ]; do
    arg="$1"
    val=""
    case "$arg" in
      --*=*) val="${arg#*=}" arg="${arg%%=*}" ;;
    esac
    case "$arg" in
      --provider | --image | --port | --dir | --out | --passphrase-file)
        if [ -z "$val" ]; then
          [ $# -ge 2 ] || die "$arg needs a value"
          val="$2"
          shift
        fi
        ;;
    esac
    case "$arg" in
      install | update | uninstall | backup) COMMAND="$arg" ;;
      --provider) OPT_PROVIDER="$val" ;;
      --image) OPT_IMAGE="$val" ;;
      --port) OPT_PORT="$val" ;;
      --dir) OPT_DIR="$val" ;;
      --out) OPT_OUT="$val" ;;
      --passphrase-file) OPT_PASSPHRASE_FILE="$val" ;;
      --with-observability) OPT_OBSERVABILITY=on ;;
      --without-observability) OPT_OBSERVABILITY=off ;;
      --with-langfuse) OPT_LANGFUSE=on ;;
      --without-langfuse) OPT_LANGFUSE=off ;;
      --with-sandbox) OPT_SANDBOX=on ;;
      --without-sandbox) OPT_SANDBOX=off ;;
      --no-browser) OPT_NO_BROWSER=true ;;
      --build) OPT_BUILD=true ;;
      --no-start) OPT_START=false ;;
      --show-secret) OPT_SHOW_SECRET=true ;;
      --purge) OPT_PURGE=true ;;
      --skip-backup) OPT_SKIP_BACKUP=true ;;
      -y | --yes) ASSUME_YES=true ;;
      -h | --help) usage && return 0 ;;
      *) usage >&2 && die "Unknown argument: $1" ;;
    esac
    shift
  done

  resolve_dir
  case "$COMMAND" in
    install) cmd_install ;;
    update) cmd_update ;;
    uninstall) cmd_uninstall ;;
    backup) cmd_backup ;;
  esac
}

main "$@"
