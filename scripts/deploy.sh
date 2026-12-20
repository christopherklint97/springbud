#!/usr/bin/env bash
# Deploy the CI-built image of the current main commit on this host. Nothing is built here.
#
#   ./scripts/deploy.sh               git pull, deploy origin/main's green image
#   ./scripts/deploy.sh --wait        same, but wait (up to 20 min) for CI to publish it
#   ./scripts/deploy.sh --no-pull     deploy the checked-out HEAD without git pull
#   ./scripts/deploy.sh --snapshot    snapshot the DB even when no migration is pending
#   ./scripts/deploy.sh --rollback [tag]   put a rollback image back (default: newest)
#
# Steps: git pull → find ghcr.io/<owner>/<repo>:sha-<HEAD> (CI publishes it only when lint, typecheck,
# unit tests passed) → pull it → snapshot the DB if the image brings new
# migrations → tag the running image springbud:rollback-deploy-<time> → tag the new one
# springbud:latest → docker compose up -d → wait for /healthz.
# One-time: `docker login ghcr.io` (see README "Deploy").
set -euo pipefail
cd "$(dirname "$0")/.."

# ghcr.io/<owner>/<repo> from the origin remote (override with SPRINGBUD_IMAGE).
origin=$(git remote get-url origin 2>/dev/null || true)
slug=$(printf '%s' "$origin" | sed -E 's#^.*github\.com[:/]##; s#\.git$##' | tr '[:upper:]' '[:lower:]')
REPO=${SPRINGBUD_IMAGE:-ghcr.io/$slug}
[ -n "${SPRINGBUD_IMAGE:-}" ] || [ -n "$slug" ] || { echo "deploy: no origin remote; set SPRINGBUD_IMAGE=ghcr.io/<owner>/<repo>" >&2; exit 1; }
LOCAL=springbud:latest
CONTAINER=springbud
HEALTH_URL=http://127.0.0.1:${PORT:-3310}/healthz
KEEP_ROLLBACKS=5

wait_ci=0 git_pull=1 force_snapshot=0 rollback=""
while [ $# -gt 0 ]; do
	case "$1" in
	--wait) wait_ci=1 ;;
	--no-pull) git_pull=0 ;;
	--snapshot) force_snapshot=1 ;;
	--rollback)
		rollback=latest-rollback
		case "${2:-}" in "" | -*) ;; *) rollback=$2; shift ;; esac
		;;
	-h | --help) sed -n '2,15p' "$0"; exit 0 ;;
	*) echo "unknown option: $1" >&2; exit 2 ;;
	esac
	shift
done

say() { printf '\033[1m==> %s\033[0m\n' "$*"; }
die() { printf '\033[31mdeploy: %s\033[0m\n' "$*" >&2; exit 1; }

# Production runs from the main checkout; a worktree would get its own compose project + data dir.
[ "$(git rev-parse --git-dir)" = "$(git rev-parse --git-common-dir)" ] || die "run from the main checkout, not a worktree"
[ -f .env.production ] || die ".env.production missing: not the production checkout?"

health() {
	say "waiting for $HEALTH_URL"
	for _ in $(seq 1 60); do
		if body=$(curl -sf --max-time 3 "$HEALTH_URL"); then
			echo "healthy: $body"
			return 0
		fi
		sleep 2
	done
	docker logs --tail 30 "$CONTAINER" >&2 || true
	return 1
}

up() {
	docker compose up -d --no-build --pull never app
}

if [ -n "$rollback" ]; then
	if [ "$rollback" = latest-rollback ]; then
		rollback=$(docker image ls springbud --format '{{.Tag}}' | grep '^rollback-deploy-' | sort -r | head -1 || true)
		[ -n "$rollback" ] || die "no rollback-deploy-* image found; pass a tag (docker image ls springbud)"
	fi
	rollback=${rollback#springbud:}
	docker image inspect "springbud:$rollback" >/dev/null || die "no image springbud:$rollback"
	say "rolling back to springbud:$rollback"
	echo "Note: migrations are not reversed. If the schema changed, restore the pre-deploy DB snapshot (README, Backups)."
	docker tag "springbud:$rollback" "$LOCAL"
	up
	health || die "rollback is not healthy"
	exit 0
fi

if [ "$git_pull" = 1 ]; then
	[ "$(git branch --show-current)" = main ] || die "checkout is on $(git branch --show-current), not main"
	git diff --quiet HEAD || die "tracked files have local changes"
	say "git pull"
	git pull --ff-only -q
fi
sha=$(git rev-parse HEAD)
remote="$REPO:sha-$sha"
say "deploying $(git log -1 --format='%h %s')"

if ! docker buildx imagetools inspect "$remote" >/dev/null 2>&1; then
	if [ "$wait_ci" = 0 ]; then
		echo "No green image for ${sha:0:7} yet. CI is still running, failed, or you are not logged in to ghcr.io:"
		gh run list --workflow ci.yml --commit "$sha" --limit 1 2>/dev/null || true
		die "retry with --wait, or check the run above"
	fi
	say "waiting for CI to publish $remote"
	for i in $(seq 1 80); do
		docker buildx imagetools inspect "$remote" >/dev/null 2>&1 && break
		[ "$i" = 80 ] && die "timed out waiting for $remote"
		sleep 15
	done
fi

say "pull"
docker pull -q "$remote"

# Migrations run on container start. Snapshot first when the new image brings new ones.
running=$(docker inspect -f '{{.Image}}' "$CONTAINER" 2>/dev/null || true)
is_running=$(docker inspect -f '{{.State.Running}}' "$CONTAINER" 2>/dev/null || echo false)
if [ -n "$running" ] && [ "$is_running" != true ]; then
	echo "warning: $CONTAINER is stopped, so no DB snapshot is possible; take one by hand if migrations are pending"
fi
snapshot=$force_snapshot
if [ "$snapshot" = 0 ]; then
	if [ "$is_running" != true ]; then
		snapshot=1
	else
		new_journal=$(docker run --rm --entrypoint sh --memory=64m "$remote" -c 'cat /app/migrations/*.sql' | sha256sum)
		old_journal=$(docker exec "$CONTAINER" sh -c 'cat /app/migrations/*.sql' | sha256sum)
		[ "$new_journal" = "$old_journal" ] || snapshot=1
	fi
fi
stamp=$(date +%Y%m%d-%H%M%S)
if [ "$snapshot" = 1 ] && [ "$is_running" = true ]; then
	file="pre-deploy-$stamp-${sha:0:7}.db"
	say "migration pending: snapshot → data/backups/$file"
	# Inside the container, as its user. Keeps the 10 newest pre-deploy snapshots.
	docker exec "$CONTAINER" bun -e "
		const { Database } = require('bun:sqlite');
		const fs = require('node:fs');
		fs.mkdirSync('/data/backups', { recursive: true, mode: 0o700 });
		fs.chmodSync('/data/backups', 0o700);
		new Database('/data/springbud.db').exec(\"VACUUM INTO '/data/backups/$file'\");
		fs.chmodSync('/data/backups/$file', 0o600);
		const old = fs.readdirSync('/data/backups').filter((f) => f.startsWith('pre-deploy-')).sort().slice(0, -10);
		for (const f of old) fs.rmSync('/data/backups/' + f);
	"
	docker exec "$CONTAINER" ls -l "/data/backups/$file"
else
	echo "no new migrations"
fi

if [ -n "$running" ]; then
	say "rollback tag springbud:rollback-deploy-$stamp"
	docker tag "$running" "springbud:rollback-deploy-$stamp"
	docker image ls springbud --format '{{.Tag}}' | grep '^rollback-deploy-' | sort -r |
		tail -n +$((KEEP_ROLLBACKS + 1)) | sed 's/^/springbud:/' | xargs -r docker image rm -f >/dev/null
fi

docker tag "$remote" "$LOCAL"
docker image rm "$remote" >/dev/null # untag only; the image stays as $LOCAL
say "docker compose up -d"
up

if health && [ "$(docker inspect -f '{{.Image}}' "$CONTAINER")" = "$(docker image inspect -f '{{.Id}}' "$LOCAL")" ]; then
	printf '\033[32mdeployed %s\033[0m\n' "$(git log -1 --format='%h %s')"
	if [ -n "$running" ]; then echo "rollback: ./scripts/deploy.sh --rollback rollback-deploy-$stamp"; fi
else
	echo "rollback: ./scripts/deploy.sh --rollback rollback-deploy-$stamp" >&2
	die "new container is not healthy"
fi
