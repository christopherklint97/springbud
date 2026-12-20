#!/usr/bin/env bash
# Smoke test of a built image: the bundled CLIs run, the server starts as its unprivileged user,
# serves the web recorder with its security headers, pairs a device and accepts a note. Then the
# household isolation: a legacy single-user agent home is adopted by user 1, a second user gets
# their own account, and neither user can read the other's home, the server's environment or the
# database, while the server cannot read either home.
# The agent accounts reach the internet and the apps proxy, but not the host, loopback or private
# addresses, and the server refuses to start without that limit.
# Usage: .github/scripts/smoke-image.sh <image>
set -euo pipefail
image=$1
name=springbud-smoke-$$
work=$(mktemp -d)
cleanup() {
	docker logs "$name" 2>&1 | tail -30 || true
	docker rm -f "$name" >/dev/null 2>&1 || true
	# The agent homes belong to the agent accounts' uids: remove them as root, in a container.
	docker run --rm --user 0 --entrypoint sh -v "$work:/w" "$image" -c 'rm -rf /w/agent-home /w/workspace' >/dev/null 2>&1 || true
	rm -rf "$work" || true
}
trap cleanup EXIT

fail() { echo "smoke: $*" >&2; exit 1; }

echo "== bundled CLIs"
docker run --rm --entrypoint /opt/agent-cli/claude "$image" --version
docker run --rm --entrypoint /opt/agent-cli/codex "$image" --version
# Outside an agent account the wrappers only explain how to run them.
if docker run --rm --entrypoint claude "$image" --version >/dev/null 2>&1; then fail "claude wrapper ran as the server user"; fi

mkdir -p "$work/data" "$work/config" "$work/agent-home" "$work/workspace"
# A single-user installation's agent home and workspaces, as the old image left them (uid 1001).
docker run --rm --user 0 --entrypoint sh -v "$work:/w" "$image" -c '
	mkdir -p /w/agent-home/.claude /w/agent-home/.codex /w/workspace/claude /w/workspace/codex
	echo "{\"legacy\":true}" > /w/agent-home/.claude.json
	chown -R 1001:1001 /w/agent-home /w/workspace
	chmod 700 /w/agent-home /w/agent-home/.claude /w/agent-home/.codex'

cat >"$work/config/targets.yaml" <<'YAML'
targets:
  - id: home
    kind: webhook
    description: Smoke-test webhook
    url: http://127.0.0.1:9/hook
    secretEnv: WEBHOOK_SECRET_HOME
YAML
chmod 777 "$work/data"

echo "== no network limit, no start"
# Without NET_ADMIN the agents' network limit cannot be applied, so the server must refuse to run.
if timeout 60 docker run --rm -e HOST=0.0.0.0 "$image" >"$work/nocap.log" 2>&1; then fail "server ran without the agent network limit"; fi
grep -q "could not be applied" "$work/nocap.log" || { cat "$work/nocap.log"; fail "no egress error without NET_ADMIN"; }

echo "== start"
docker run -d --name "$name" -p 127.0.0.1:3310:3310 --cap-add NET_ADMIN \
	-e HOST=0.0.0.0 -e PUBLIC_URL=http://127.0.0.1:3310 -e WEBHOOK_SECRET_HOME=smoke \
	-e SECRETS_KEY="$(openssl rand -hex 32)" \
	-v "$work/data:/data" -v "$work/config:/config:ro" \
	-v "$work/agent-home:/agent-home" -v "$work/workspace:/workspace" "$image" >/dev/null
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
[ "$(curl -s -o /dev/null -w '%{http_code}' 'http://127.0.0.1:3310/oauth/callback?code=x&state=unknown')" = 400 ] || fail "oauth callback"
curl -s -H 'Accept-Language: en' 'http://127.0.0.1:3310/oauth/callback?code=x&state=unknown' | grep -q 'sign-in link is not valid' || fail "oauth callback page"
[ "$(curl -s -o /dev/null -w '%{http_code}' -d 'flow=x&token=y' http://127.0.0.1:3310/oauth/confirm)" = 400 ] || fail "oauth confirm"
[ "$(curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:3310/oauth/callback)" = 400 ] || fail "oauth callback without state"
# The agents' endpoint listens on loopback inside the container and wants a run token.
proxy=$(docker exec "$name" bun -e 'const r = await fetch("http://127.0.0.1:3311/mcp", {method: "POST", body: "{}"}); console.log(r.status)')
[ "$proxy" = 401 ] || fail "apps proxy without a token returned $proxy"

echo "== agent network"
# A listener on the host, reachable from the container through the Docker gateway.
gw=$(docker inspect -f '{{range .NetworkSettings.Networks}}{{.Gateway}}{{end}}' "$name")
python3 -m http.server 8099 --bind 0.0.0.0 --directory "$work/config" >/dev/null 2>&1 &
http_pid=$!
sleep 1
probe() { # <user> <url> → the HTTP status, or "blocked"/"error: ..."
	docker exec -u "$1" -e HOME=/tmp "$name" bun -e '
		try { const r = await fetch(process.argv[1], { signal: AbortSignal.timeout(8000) }); console.log(r.status) }
		catch (e) { console.log(/EHOSTUNREACH|EACCES|EPERM|unreachable/i.test(String(e)) ? "blocked" : "error: " + e) }' "$2"
}
host_by_server=$(probe bun "http://$gw:8099/")
host_by_agent=$(probe sb-u1 "http://$gw:8099/")
kill "$http_pid" 2>/dev/null || true
echo "host listener: server $host_by_server, agent $host_by_agent"
[ "$host_by_agent" = blocked ] || fail "an agent account reached the host: $host_by_agent"
[ "$(probe sb-u1 http://127.0.0.1:3310/healthz)" = blocked ] || fail "an agent account reached the server port"
[ "$(probe sb-u1 http://192.168.0.1/)" = blocked ] || fail "an agent account reached a private address"
[ "$(docker exec -u sb-u1 -e HOME=/tmp "$name" bun -e 'const r = await fetch("http://127.0.0.1:3311/mcp", {method: "POST", body: "{}"}); console.log(r.status)')" = 401 ] || fail "an agent account cannot reach the apps proxy"
internet=$(probe sb-u1 https://example.com/)
[ "$internet" = 200 ] || fail "an agent account cannot reach the internet: $internet"
# Neither an agent account nor the server's user can change the rules.
if docker exec -u sb-u1 "$name" nft flush ruleset >/dev/null 2>&1; then fail "an agent account changed the firewall"; fi
if docker exec "$name" nft flush ruleset >/dev/null 2>&1; then fail "the server user changed the firewall"; fi
if docker exec -u sb-u1 "$name" sudo -n /usr/local/sbin/springbud-egress 3311 >/dev/null 2>&1; then fail "an agent account ran the egress helper"; fi

echo "== user 1 adopted the single-user agent home"
as_root() { docker exec -u 0 "$name" "$@"; }
[ "$(as_root stat -c '%U %a' /agent-home/u1)" = "sb-u1 700" ] || fail "u1 home: $(as_root stat -c '%U %a' /agent-home/u1)"
[ "$(as_root stat -c '%u' /agent-home/u1)" = 20001 ] || fail "u1 uid"
as_root grep -q legacy /agent-home/u1/.claude.json || fail "legacy sign-in not moved to u1"
[ "$(as_root stat -c '%U' /agent-home/u1/.claude.json)" = sb-u1 ] || fail "legacy files not owned by sb-u1"
[ "$(as_root stat -c '%U %a' /workspace/u1)" = "sb-u1 700" ] || fail "u1 workspace: $(as_root stat -c '%U %a' /workspace/u1)"
[ "$(as_root stat -c '%U' /workspace/u1/claude)" = sb-u1 ] || fail "legacy workspace not moved to u1"
[ "$(as_root stat -c '%U %a' /agent-home)" = "root 711" ] || fail "agent-home root: $(as_root stat -c '%U %a' /agent-home)"

echo "== a second household member"
docker exec "$name" bun scripts/users.ts create smoke2 | grep -q 'sb-u2' || fail "create user"
code2=$(docker exec "$name" bun scripts/pair.ts --user smoke2 --name smoke2 | sed -n 's/.*Pairing code: \([0-9A-Z-]*\).*/\1/p')
token2=$(curl -sf -X POST -H 'Content-Type: application/json' \
	-d "{\"code\":\"$code2\",\"name\":\"smoke2\"}" http://127.0.0.1:3310/v1/pair |
	sed -n 's/.*"token":"\([^"]*\)".*/\1/p')
[ -n "$token2" ] || fail "pairing user 2 failed"
auth2="Authorization: Bearer $token2"
curl -sf -H "$auth2" http://127.0.0.1:3310/v1/me | grep -q '"name":"smoke2"' || fail "me as user 2"
[ "$(curl -s -o /dev/null -w '%{http_code}' -H "$auth2" http://127.0.0.1:3310/v1/users)" = 403 ] || fail "user 2 reached the admin API"
[ "$(curl -sf -H "$auth" http://127.0.0.1:3310/v1/users | grep -o '"account":"sb-u[0-9]*"' | sort | tr '\n' ' ')" = '"account":"sb-u1" "account":"sb-u2" ' ] || fail "admin user list"
[ "$(as_root stat -c '%U %a' /agent-home/u2)" = "sb-u2 700" ] || fail "u2 home"
agents2=$(curl -sf -H "$auth2" http://127.0.0.1:3310/v1/connections/agents)
grep -q '"provider":"claude"[^}]*"connected":false' <<<"$agents2" || fail "user 2 claude status: $agents2"

echo "== agent isolation"
for u in sb-u1 sb-u2; do
	other=$([ "$u" = sb-u1 ] && echo u2 || echo u1)
	if docker exec -u "$u" "$name" ls "/agent-home/$other" >/dev/null 2>&1; then fail "$u can list /agent-home/$other"; fi
	if docker exec -u "$u" "$name" ls "/workspace/$other" >/dev/null 2>&1; then fail "$u can list /workspace/$other"; fi
	if docker exec -u "$u" "$name" ls /agent-home >/dev/null 2>&1; then fail "$u can list /agent-home"; fi
	if docker exec -u "$u" "$name" cat /data/springbud.db >/dev/null 2>&1; then fail "$u can read the database"; fi
	# env -i: `docker exec` itself would hand the container's environment to this shell.
	leaked=$(docker exec -u "$u" "$name" env -i sh -c 'cat /proc/[0-9]*/environ 2>/dev/null' | tr '\0' '\n' | grep -c '^\(WEBHOOK_SECRET_HOME\|SECRETS_KEY\)=' || true)
	[ "$leaked" = 0 ] || fail "$u can read the server environment"
done
if docker exec -u sb-u2 "$name" cat /agent-home/u1/.claude.json >/dev/null 2>&1; then fail "user 2 can read user 1's sign-in"; fi
# The server's user cannot read any agent home either.
if docker exec "$name" ls /agent-home/u1 >/dev/null 2>&1; then fail "server user can read u1's home"; fi
if docker exec "$name" cat /agent-home/u1/.claude.json >/dev/null 2>&1; then fail "server user can read u1's sign-in"; fi
# sudo: the launcher as an agent account, the account helper as root, and nothing else.
if docker exec "$name" sudo -n -u sb-u1 id >/dev/null 2>&1; then fail "sudo allows any command as sb-u1"; fi
if docker exec "$name" sudo -n id >/dev/null 2>&1; then fail "sudo allows any command as root"; fi
if docker exec "$name" sudo -n -u bun /usr/local/libexec/springbud-agent claude 30 UTC - --version </dev/null >/dev/null 2>&1; then fail "launcher runs as a non-agent user"; fi
printf '\n' | docker exec -i "$name" sudo -n -u sb-u1 -- /usr/local/libexec/springbud-agent claude 30 UTC - --version >/dev/null || fail "launcher as sb-u1"
if printf '\n' | docker exec -i "$name" sudo -n -u sb-u2 -- /usr/local/libexec/springbud-agent claude 30 UTC /workspace/u1 --version >/dev/null 2>&1; then fail "sb-u2 ran in u1's workspace"; fi
# The launcher takes the user from the account it runs as, never from the environment.
if printf '\n' | docker exec -i -e SPRINGBUD_ACCOUNT_ID=1 "$name" sudo -n -u sb-u2 -- /usr/local/libexec/springbud-agent claude 30 UTC /workspace/u1 --version >/dev/null 2>&1; then fail "env override reached u1's workspace"; fi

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
# User 2 sees none of user 1's notes.
curl -sf -H "$auth2" http://127.0.0.1:3310/v1/notes | grep -q '"notes":\[\]' || fail "user 2 sees user 1's notes"

echo "== delete user 2"
docker exec "$name" bun scripts/users.ts delete smoke2 --yes | grep -q 'Deleted' || fail "delete user 2"
[ "$(curl -s -o /dev/null -w '%{http_code}' -H "$auth2" http://127.0.0.1:3310/v1/me)" = 401 ] || fail "user 2's token still works"
if as_root test -e /agent-home/u2; then fail "u2 home left behind"; fi
if as_root id sb-u2 >/dev/null 2>&1; then fail "sb-u2 account left behind"; fi

echo "== invite list CLI"
docker exec "$name" bun scripts/invites.ts add smoke@example.com | grep -q 'Invited' || fail "invite add"
docker exec "$name" bun scripts/invites.ts list | grep -q 'smoke@example.com' || fail "invite list"
docker exec "$name" bun scripts/invites.ts remove smoke@example.com >/dev/null || fail "invite remove"

echo "== restart keeps the accounts and uids"
docker restart "$name" >/dev/null
for _ in $(seq 1 30); do
	curl -sf http://127.0.0.1:3310/healthz >/dev/null && break
	sleep 1
done
[ "$(as_root id -u sb-u1)" = 20001 ] || fail "sb-u1 uid after restart"
as_root grep -q legacy /agent-home/u1/.claude.json || fail "u1 home after restart"
curl -sf -H "$auth" http://127.0.0.1:3310/v1/me | grep -q '"isAdmin":true' || fail "user 1 token after restart"
echo "smoke: ok"
