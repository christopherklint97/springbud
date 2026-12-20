#!/usr/bin/env bash
# Decides whether the CI run needs to install and run lint/typecheck/unit tests: changes that
# only touch docs or the Apple apps don't (the check still reports success, so nothing is left
# pending). Anything unexpected (missing history, empty diff) means "run everything".
# Writes code=true|false to $GITHUB_OUTPUT.
# Env: EVENT, SHA, BEFORE (push).
set -euo pipefail

# True when no path is read by the server's build or tests: documentation (top-level Markdown,
# LICENSE and docs/) and the Apple apps (apple/ and their own workflow, apple.yml). Markdown
# elsewhere (e.g. vendored data notices) counts as code. Sets $kinds to what it saw.
kinds=""
server_untouched() {
	local f docs=false apple=false
	while IFS= read -r f; do
		[ -n "$f" ] || continue
		case "$f" in
		apple/* | .github/workflows/apple.yml) apple=true ;;
		*/*.md) case "$f" in docs/*) docs=true ;; *) return 1 ;; esac ;;
		*.md | LICENSE | LICENSE.* | docs/*) docs=true ;;
		*) return 1 ;;
		esac
	done
	if $docs && $apple; then
		kinds="docs and Apple apps"
	elif $apple; then
		kinds="Apple apps"
	elif $docs; then
		kinds="docs"
	else
		return 1
	fi
}

changed=""
case "$EVENT" in
pull_request)
	# The PR merge commit: parent 1 is the base, so this is exactly the PR's diff.
	changed=$(git diff --name-only HEAD^1 HEAD) || changed=""
	;;
push)
	if [[ "${BEFORE:-}" =~ ^0+$ ]] || ! git cat-file -e "${BEFORE:-x}^{commit}" 2>/dev/null; then
		changed=""
	else
		changed=$(git diff --name-only "$BEFORE" "$SHA") || changed=""
	fi
	;;
esac

code=true reason="code change"
if [ -n "$changed" ] && server_untouched <<<"$changed"; then
	code=false reason="$kinds only"
fi
echo "code=$code" >>"${GITHUB_OUTPUT:-/dev/stdout}"
echo "CI plan: code=$code ($reason)" | tee -a "${GITHUB_STEP_SUMMARY:-/dev/null}"
