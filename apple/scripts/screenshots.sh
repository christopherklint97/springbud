#!/usr/bin/env bash
# Takes simulator screenshots of the key screens in English and Swedish.
# The apps render each screen from demo data when launched with `-SpringbudDemo <screen>`
# (no server, microphone or pairing needed).
# Usage: apple/scripts/screenshots.sh <derived data dir> <output dir>
set -euo pipefail

dd=$(cd "$1" && pwd)
out=$2
mkdir -p "$out"
products="$dd/Build/Products"
ios_app="$products/Debug-iphonesimulator/Springbud.app"
watch_app="$products/Debug-watchsimulator/SpringbudWatch.app"
bundle_id() { /usr/libexec/PlistBuddy -c "Print :CFBundleIdentifier" "$1/Info.plist"; }
ios_id=$(bundle_id "$ios_app")

# The newest runtime's device with this exact name.
device() {
	xcrun simctl list devices available -j | python3 -c '
import json, sys
name = sys.argv[1]
runtimes = json.load(sys.stdin)["devices"]
best = None
for runtime, devices in runtimes.items():
    for d in devices:
        if d["name"] == name:
            version = tuple(int(p) for p in runtime.rsplit("-", 2)[-2:] if p.isdigit())
            if best is None or version > best[0]:
                best = (version, d["udid"])
print(best[1] if best else "")
' "$1"
}

ios_dev=$(device "iPhone 17")
watch_dev=$(device "Apple Watch SE 3 (44mm)")
[ -n "$ios_dev" ] || { echo "No iPhone 17 simulator"; exit 1; }

boot() {
	xcrun simctl boot "$1" 2>/dev/null || true
	xcrun simctl bootstatus "$1" -b >/dev/null
}

shoot() { # device bundle-id lang screen file
	local dev=$1 id=$2 lang=$3 screen=$4 file=$5 region
	region=$([ "$lang" = sv ] && echo SE || echo US)
	xcrun simctl terminate "$dev" "$id" 2>/dev/null || true
	xcrun simctl launch "$dev" "$id" -AppleLanguages "($lang)" -AppleLocale "${lang}_${region}" \
		-SpringbudDemo "$screen" >/dev/null
	# Wait for the screen to settle: the simulator sometimes still shows the blank launch
	# screen after a few seconds. Two equal shots, bigger than a blank screen, or 30 s.
	local prev="" size i
	sleep 3
	for i in $(seq 1 15); do
		xcrun simctl io "$dev" screenshot --type=png "$file" >/dev/null 2>&1
		size=$(stat -f %z "$file")
		if [ "$(md5 -q "$file")" = "$prev" ] && [ "$size" -gt "${MIN_BYTES:-0}" ]; then break; fi
		prev=$(md5 -q "$file")
		sleep 2
	done
	echo "  $file"
}

echo "iPhone ($ios_dev)"
boot "$ios_dev"
xcrun simctl status_bar "$ios_dev" override --time 9:41 --batteryState charged --batteryLevel 100 \
	--cellularBars 4 --wifiBars 3 || true
xcrun simctl install "$ios_dev" "$ios_app"
for lang in en sv; do
	export MIN_BYTES=80000 # a blank iPhone screen is about 70 kB
	for screen in ${IOS_SCREENS:-onboarding idle recording status history approval privacy}; do
		shoot "$ios_dev" "$ios_id" "$lang" "$screen" "$out/iphone-$lang-$screen.png"
	done
done

if [ -n "$watch_dev" ] && [ -d "$watch_app" ]; then
	echo "Watch ($watch_dev)"
	boot "$watch_dev"
	watch_id=$(bundle_id "$watch_app")
	xcrun simctl install "$watch_dev" "$watch_app"
	export MIN_BYTES=0
	for lang in en sv; do
		for screen in ${WATCH_SCREENS:-idle recording status history}; do
			shoot "$watch_dev" "$watch_id" "$lang" "$screen" "$out/watch-$lang-$screen.png"
		done
	done
else
	echo "No watch simulator or watch app; skipping watch screenshots"
fi
