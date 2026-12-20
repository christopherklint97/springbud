#!/bin/sh
# Installed as /usr/local/bin/claude and /usr/local/bin/codex. The agent CLIs always run as the
# unprivileged "agent" user (HOME=/agent-home), whoever starts them: their sign-in and sessions
# belong to that user, and they cannot read the server's database, environment or memory.
set -eu
cli=/opt/agent-cli/$(basename "$0")
if [ "$(id -u)" = "$(id -u agent)" ]; then
	exec "$cli" "$@"
fi
exec sudo -n -u agent -H -- /usr/bin/env DISABLE_AUTOUPDATER=1 "$cli" "$@"
