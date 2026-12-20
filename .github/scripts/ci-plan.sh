#!/usr/bin/env bash
# Decides whether the CI run needs to install and run lint/typecheck/unit tests: docs-only changes
# don't (the check still reports success, so nothing is left pending). Anything unexpected
# (missing history, empty diff) means "run everything".
# Writes code=true|false to $GITHUB_OUTPUT.
# Env: EVENT, SHA, BEFORE (push).
set -euo pipefail

# True when every path is documentation that neither the app build nor any test reads: top-level
# Markdown, LICENSE and docs/. Markdown elsewhere (e.g. vendored data notices) counts as code.
docs_only() {
	local f any=false
	while IFS= read -r f; do
		[ -n "$f" ] || continue
		any=true
		case "$f" in
		*/*.md) case "$f" in docs/*) ;; *) return 1 ;; esac ;;
		*.md | LICENSE | LICENSE.* | docs/*) ;;
		*) return 1 ;;
		esac
	done
	$any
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
if [ -n "$changed" ] && docs_only <<<"$changed"; then
	code=false reason="docs-only change"
fi
echo "code=$code" >>"${GITHUB_OUTPUT:-/dev/stdout}"
echo "CI plan: code=$code ($reason)" | tee -a "${GITHUB_STEP_SUMMARY:-/dev/null}"
