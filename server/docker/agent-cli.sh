#!/bin/sh
# Installed as /usr/local/bin/claude and /usr/local/bin/codex, for people at a shell. The CLIs
# belong to a Springbud user's own account, so run them as that account:
#
#   docker compose exec -it -u sb-u1 app claude auth login
#
# (`bun scripts/users.ts list` shows each user's account.) The server itself never uses these:
# it starts the CLIs through /usr/local/libexec/springbud-agent.
set -eu
name=$(basename "$0")
me=$(id -un)
case $me in
sb-u[1-9]*)
	export HOME="/agent-home/u${me#sb-u}" DISABLE_AUTOUPDATER=1
	exec "/opt/agent-cli/$name" "$@"
	;;
esac
echo "$name belongs to a Springbud user's account. Run it as that account, e.g.:" >&2
echo "  docker compose exec -it -u sb-u1 app $name $*" >&2
echo "(bun scripts/users.ts list shows each user's account.)" >&2
exit 1
