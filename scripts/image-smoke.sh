#!/usr/bin/env bash
# Release check for a container image (docs/release-and-distribution.md).
#
#   scripts/image-smoke.sh IMAGE_REF full|nobrowser [EXPECTED_VERSION]
#
# Starts the image with the documented hardened settings and the mock provider,
# without a checkout: UID 10001, read-only root, all capabilities dropped,
# loopback port, readiness, the built dashboard and a missing asset, sign-in,
# a mock interaction, the stamped version, and Chromium only in the full variant.
set -euo pipefail

ref="${1:?image reference}"
variant="${2:?full or nobrowser}"
expect_version="${3:-}"
name="nightporter-smoke-$$"
port="${NIGHTPORTER_SMOKE_PORT:-28787}"
password="image-smoke-password-0123456789"
approval="$(openssl rand -hex 32)"
base="http://127.0.0.1:$port"

fail() { echo "FAIL $*" >&2; exit 1; }
ok() { echo "ok   $*"; }
cleanup() {
  if [ "${keep:-false}" != true ]; then
    docker logs "$name" >"${RUNNER_TEMP:-/tmp}/$name.log" 2>&1 || true
    docker rm -f "$name" >/dev/null 2>&1 || true
    docker volume rm "$name" >/dev/null 2>&1 || true
  fi
}
trap cleanup EXIT

webhook="$(openssl rand -hex 32)"

# The documented hardened settings, with state in a named volume that outlives the container.
start() {
  docker run -d --name "$name" --init \
    --read-only --cap-drop ALL --security-opt no-new-privileges:true \
    --tmpfs /tmp:size=512m,mode=1777 \
    --tmpfs /home/nightporter:size=64m,uid=10001,gid=10001,mode=0700 \
    --shm-size 1g --pids-limit 512 \
    -p "127.0.0.1:$port:8787" \
    -v "$name:/var/lib/nightporter" \
    -e BRAIN=mock -e APPROVAL_SECRET="$approval" -e WEBHOOK_SECRET="$webhook" \
    -e DOCKER_LOOPBACK=true "$ref" >/dev/null
  curl -fsS --retry 30 --retry-delay 2 --retry-all-errors "$base/ready" >/dev/null
}

login() { # -> session token on stdout
  curl -fsS -H 'content-type: application/json' -H 'x-nightporter-csrf: 1' \
    -d "{\"password\":\"$password\",\"client\":\"cli\"}" "$base/api/auth/login" | grep -oE '[0-9a-f]{64}' | head -n 1
}

event_status() { # TOKEN -> status of the newest event, e.g. "status":"done"
  curl -fsS -H "authorization: Bearer $1" "$base/api/events" | grep -oE '"status":"[a-z]+"' | head -n 1 || true
}

start || fail "/ready"
ok "/ready"
curl -fsS "$base/health" >/dev/null || fail "/health"
ok "/health"

[ "$(docker exec "$name" id -u)" = 10001 ] || fail "runs as UID 10001"
ok "UID 10001"
[ "$(docker inspect -f '{{.HostConfig.ReadonlyRootfs}}' "$name")" = true ] || fail "read-only root"
if docker exec "$name" sh -c 'touch /app/probe' 2>/dev/null; then fail "root filesystem is writable"; fi
ok "read-only root"
docker exec "$name" sh -c 'grep -q "^CapEff:[[:space:]]*0*$" /proc/self/status' || fail "capabilities dropped"
ok "no effective capabilities"

docker exec "$name" sh -c 'command -v bwrap && command -v git && command -v rg && command -v socat' >/dev/null || fail "bwrap, git, rg and socat are installed"
ok "programs the tools run"

info="$(docker exec "$name" bun dist/cli.js version)"
echo "$info"
if [ -n "$expect_version" ]; then
  grep -q "\"version\": \"$expect_version\"" <<<"$info" || fail "version $expect_version"
  ok "version $expect_version"
fi

html="$(curl -fsS "$base/ui")"
grep -q '/ui/assets/' <<<"$html" || fail "/ui is the built dashboard"
while IFS= read -r asset; do
  curl -fsS -o /dev/null "$base$asset" || fail "asset $asset"
done < <(grep -oE '/ui/assets/[A-Za-z0-9._-]+' <<<"$html" | sort -u)
ok "dashboard assets"
code="$(curl -s -o /dev/null -w '%{http_code}' "$base/ui/assets/missing-0000.js")"
[ "$code" = 404 ] || fail "missing asset returned $code"
ok "missing asset is 404"

printf '%s\n' "$password" | docker exec -i "$name" bun dist/cli.js auth setup --password-stdin >/dev/null
token="$(login)"
[ -n "$token" ] || fail "sign in"
ok "sign in"

curl -fsS -H 'content-type: application/json' -H "x-approval-secret: $approval" \
  -d '{"sourceId":"image-smoke","sessionKey":"image-smoke","payload":{"text":"Hello from the release check"}}' \
  "$base/events" >/dev/null || fail "event accepted"
status=""
for _ in $(seq 1 30); do
  status="$(event_status "$token")"
  [ "$status" = '"status":"done"' ] && break
  sleep 1
done
[ "$status" = '"status":"done"' ] || fail "mock interaction ($status)"
ok "mock interaction"

launch="require('playwright-core').chromium.launch().then((b) => b.close()).then(() => process.exit(0), () => process.exit(3))"
if [ "$variant" = full ]; then
  docker exec "$name" bun -e "$launch" || fail "Chromium launches in the full image"
  ok "Chromium launches"
else
  [ "$(docker exec "$name" printenv BROWSER)" = false ] || fail "BROWSER=false in the browser-free image"
  if docker exec "$name" bun -e "$launch" 2>/dev/null; then fail "the browser-free image contains Chromium"; fi
  ok "no Chromium"
fi

docker exec "$name" bun dist/cli.js doctor >/dev/null || fail "doctor"
ok "doctor"

# Replace the container with the same volume after a graceful stop (the
# documented upgrade path): state and login survive.
docker stop -t 30 "$name" >/dev/null && docker rm "$name" >/dev/null
start || fail "/ready after replacement"
token="$(login)"
[ -n "$token" ] || fail "sign in after replacement"
[ "$(event_status "$token")" = '"status":"done"' ] || fail "event survives replacement"
ok "state survives container replacement"

echo "image smoke test passed: $ref ($variant)"
