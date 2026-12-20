#!/usr/bin/env bash
# Archives the iPhone app (with the watch app inside), signs it with automatic provisioning and
# uploads it to TestFlight, all with an App Store Connect API key. Run from apple/ after
# `xcodegen generate`.
# Env: ASC_KEY_ID, ASC_ISSUER_ID, ASC_KEY_PATH (the .p8 file), APPLE_TEAM_ID, BUILD_NUMBER,
#      optional BUNDLE_PREFIX (defaults to the xcconfig's).
set -euo pipefail

work="${RUNNER_TEMP:-$(mktemp -d)}/testflight"
mkdir -p "$work"
archive="$work/Springbud.xcarchive"

auth=(
	-allowProvisioningUpdates
	-authenticationKeyPath "$ASC_KEY_PATH"
	-authenticationKeyID "$ASC_KEY_ID"
	-authenticationKeyIssuerID "$ASC_ISSUER_ID"
)
overrides=(SPRINGBUD_TEAM_ID="$APPLE_TEAM_ID" CURRENT_PROJECT_VERSION="$BUILD_NUMBER")
if [ -n "${BUNDLE_PREFIX:-}" ]; then overrides+=(SPRINGBUD_BUNDLE_PREFIX="$BUNDLE_PREFIX"); fi

set -o pipefail
xcodebuild archive \
	-project Springbud.xcodeproj -scheme Springbud -configuration Release \
	-destination 'generic/platform=iOS' -archivePath "$archive" \
	"${auth[@]}" "${overrides[@]}" | xcbeautify --renderer github-actions

cat >"$work/ExportOptions.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>method</key><string>app-store-connect</string>
	<key>destination</key><string>upload</string>
	<key>teamID</key><string>${APPLE_TEAM_ID}</string>
	<key>signingStyle</key><string>automatic</string>
	<key>uploadSymbols</key><true/>
	<key>manageAppVersionAndBuildNumber</key><false/>
	<key>testFlightInternalTestingOnly</key><false/>
</dict>
</plist>
PLIST

# With destination=upload, the export signs for distribution and uploads to App Store Connect.
xcodebuild -exportArchive -archivePath "$archive" -exportOptionsPlist "$work/ExportOptions.plist" \
	-exportPath "$work/export" "${auth[@]}" | xcbeautify --renderer github-actions
echo "Uploaded build $BUILD_NUMBER to App Store Connect; it shows in TestFlight after processing."
