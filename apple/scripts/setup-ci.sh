#!/usr/bin/env bash
# CI setup on a GitHub macOS runner: selects the newest stable Xcode and installs a pinned,
# checksum-verified XcodeGen. Run from the repository root.
set -euo pipefail

XCODEGEN_VERSION=2.49.1
XCODEGEN_SHA256=85a9fc411a8d0c1679093b9cd56f6cc4d6b360758eb8a0819cc730e10730f63b

# Newest Xcode that is not a beta or release candidate.
xcode=$(ls -d /Applications/Xcode_*.app | grep -v -i -E 'beta|release_candidate|_rc' |
	sed -E 's#.*/Xcode_([0-9.]+)\.app#\1 &#' | sort -t. -k1,1n -k2,2n -k3,3n | tail -1 | cut -d' ' -f2)
echo "Using $xcode"
sudo xcode-select -s "$xcode/Contents/Developer"
xcodebuild -version

dir="${RUNNER_TEMP:-/tmp}/xcodegen"
mkdir -p "$dir"
curl -sSfL -o "$dir/xcodegen.zip" \
	"https://github.com/yonaskolb/XcodeGen/releases/download/${XCODEGEN_VERSION}/xcodegen.zip"
echo "${XCODEGEN_SHA256}  $dir/xcodegen.zip" | shasum -a 256 -c -
unzip -q -o "$dir/xcodegen.zip" -d "$dir"
echo "$dir/xcodegen/bin" >>"${GITHUB_PATH:-/dev/null}"
"$dir/xcodegen/bin/xcodegen" --version
