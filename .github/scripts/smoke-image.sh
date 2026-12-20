#!/usr/bin/env bash
# Smoke test of a built image: the bundled CLIs run, the server starts as its unprivileged user,
# serves the web recorder with its security headers, pairs a device and accepts a note.
# Usage: .github/scripts/smoke-image.sh <image>
set -euo pipefail
image=$1
name=springbud-smoke-$$
work=$(mktemp -d)
trap 'docker logs "$name" 2>&1 | tail -30 || true; docker rm -f "$name" >/dev/null 2>&1 || true; rm -rf "$work"' EXIT

fail() { echo "smoke: $*" >&2; exit 1; }

echo "== bundled CLIs"
docker run --rm --entrypoint claude "$image" --version
docker run --rm --entrypoint codex "$image" --version

mkdir -p "$work/data" "$work/config"
cat >"$work/config/targets.yaml" <<'YAML'
targets:
  - id: home
    kind: webhook
    description: Smoke-test webhook
    url: http://127.0.0.1:9/hook
    secretEnv: WEBHOOK_SECRET_HOME
YAML
chmod 777 "$work/data"

echo "== start"
docker run -d --name "$name" -p 127.0.0.1:3310:3310 \
	-e HOST=0.0.0.0 -e PUBLIC_URL=http://127.0.0.1:3310 -e WEBHOOK_SECRET_HOME=smoke \
	-e SECRETS_KEY="$(openssl rand -hex 32)" \
	-v "$work/data:/data" -v "$work/config:/config:ro" "$image" >/dev/null
for _ in $(seq 1 30); do
	curl -sf http://127.0.0.1:3310/healthz >/dev/null && break
	sleep 1
done
curl -sf http://127.0.0.1:3310/healthz | grep -q '"ok":true' || fail "healthz"
[ "$(docker exec "$name" id -un)" = bun ] || fail "not running as the bun user"

echo "== web recorder"
headers=$(curl -sf -D - -o "$work/index.html" http://127.0.0.1:3310/)
grep -qi "content-security-policy: default-src 'none'" <<<"$headers" || fail "CSP header"
grep -q '<script' "$work/index.html" || fail "index.html"
script=$(grep -o 'src="[^"]*\.js"' "$work/index.html" | head -1 | sed 's/src="\.\{0,1\}\/\{0,1\}//; s/"$//')
curl -sf -o /dev/null "http://127.0.0.1:3310/$script" || fail "app script $script"

echo "== pair"
code=$(docker exec "$name" bun scripts/pair.ts --name smoke | sed -n 's/.*Pairing code: \([0-9A-Z-]*\).*/\1/p')
[ -n "$code" ] || fail "no pairing code"
token=$(curl -sf -X POST -H 'Content-Type: application/json' \
	-d "{\"code\":\"$code\",\"name\":\"smoke\"}" http://127.0.0.1:3310/v1/pair |
	sed -n 's/.*"token":"\([^"]*\)".*/\1/p')
[ -n "$token" ] || fail "pairing failed"
auth="Authorization: Bearer $token"
curl -sf -H "$auth" http://127.0.0.1:3310/v1/targets | grep -q '"home"' || fail "targets"

echo "== agent sign-in relay"
# The first paired device is the admin; the real CLIs report "not connected" through the relay,
# and the Claude CLI's own sign-in shows its link (cancelled again before anything is entered).
agents=$(curl -sf -H "$auth" http://127.0.0.1:3310/v1/connections/agents)
grep -q '"provider":"claude"[^}]*"connected":false' <<<"$agents" || fail "claude status: $agents"
grep -q '"provider":"codex"[^}]*"connected":false' <<<"$agents" || fail "codex status: $agents"
curl -sf -X POST -H "$auth" -H 'Content-Type: application/json' -d '{}' \
	http://127.0.0.1:3310/v1/connections/agents/claude/login >/dev/null || fail "start sign-in"
for _ in $(seq 1 30); do
	login=$(curl -sf -H "$auth" http://127.0.0.1:3310/v1/connections/agents/claude/login)
	grep -q '"state":"open_link"' <<<"$login" && break
	sleep 0.5
done
grep -q '"url":"https://claude.ai/' <<<"$login" || fail "no sign-in link: $(sed 's/"url":"[^"]*"/"url":"…"/' <<<"$login")"
curl -sf -X DELETE -H "$auth" http://127.0.0.1:3310/v1/connections/agents/claude/login | grep -q '"state":"cancelled"' || fail "cancel sign-in"

echo "== connected apps"
apps=$(curl -sf -H "$auth" http://127.0.0.1:3310/v1/apps/presets)
grep -q '"id":"familjen"' <<<"$apps" || fail "app presets: $apps"
curl -sf -H "$auth" http://127.0.0.1:3310/v1/apps | grep -q '"apps":\[\]' || fail "apps list"
[ "$(curl -s -o /dev/null -w '%{http_code}' 'http://127.0.0.1:3310/oauth/callback?code=x&state=unknown')" = 302 ] || fail "oauth callback"
[ "$(curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:3310/oauth/callback)" = 400 ] || fail "oauth callback without state"
# The agents' endpoint listens on loopback inside the container and wants a run token.
proxy=$(docker exec "$name" bun -e 'const r = await fetch("http://127.0.0.1:3311/mcp", {method: "POST", body: "{}"}); console.log(r.status)')
[ "$proxy" = 401 ] || fail "apps proxy without a token returned $proxy"

echo "== agent isolation"
# The server starts the CLIs as the agent user; the agent user cannot see the server's
# environment (secrets) or database, and the server cannot read the CLIs' home.
[ "$(docker exec "$name" sudo -n -u agent id -un)" = agent ] || fail "sudo to agent"
docker exec "$name" claude --version >/dev/null || fail "claude via wrapper"
leaked=$(docker exec "$name" sudo -n -u agent sh -c 'cat /proc/[0-9]*/environ 2>/dev/null' | tr '\0' '\n' | grep -c '^\(WEBHOOK_SECRET_HOME\|SECRETS_KEY\)=' || true)
[ "$leaked" = 0 ] || fail "agent user can read the server environment"
if docker exec "$name" sudo -n -u agent cat /data/springbud.db >/dev/null 2>&1; then fail "agent user can read the database"; fi
if docker exec "$name" ls /agent-home >/dev/null 2>&1; then fail "server user can read the agent home"; fi

echo "== note"
status=$(curl -s -o /dev/null -w '%{http_code}' -X POST -H "$auth" -H 'Content-Type: application/json' \
	-H 'Idempotency-Key: smoke-note-0001' -d '{"transcript":"Hello","language":"en"}' \
	http://127.0.0.1:3310/v1/notes)
[ "$status" = 202 ] || fail "upload returned $status"
# No OpenRouter key here, so routing fails cleanly.
for _ in $(seq 1 20); do
	body=$(curl -sf -H "$auth" http://127.0.0.1:3310/v1/notes)
	grep -q '"status":"failed"' <<<"$body" && break
	sleep 0.5
done
grep -q '"status":"failed"' <<<"$body" || fail "note did not settle: $body"
[ "$(curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:3310/v1/notes)" = 401 ] || fail "unauthenticated access"
echo "smoke: ok"
