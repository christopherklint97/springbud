#!/usr/bin/env bash
# Fails when a string the apps show has no Swedish translation: exports the project's
# localizations for Swedish (Xcode extracts every localizable string from the code) and lists
# the units without a translated target.
# Usage: apple/scripts/check-strings.sh [output dir]
set -euo pipefail
out=${1:-build/loc}
rm -rf "$out"
mkdir -p "$out"
# Each target builds for its own platform (no -sdk: that would build the watch app for iOS).
if ! xcodebuild -exportLocalizations -project Springbud.xcodeproj -localizationPath "$out" \
	-exportLanguage sv CODE_SIGNING_ALLOWED=NO >"$out/export.log" 2>&1; then
	grep -E "error:|warning: .*(unavailable|cannot)" "$out/export.log" | sort -u | head -40
	tail -20 "$out/export.log"
	exit 1
fi
python3 - "$out" <<'PY'
import glob, sys
import xml.etree.ElementTree as ET
ns = {"x": "urn:oasis:names:tc:xliff:document:1.2"}
missing = []
for path in glob.glob(sys.argv[1] + "/*.xcloc/Localized Contents/*.xliff"):
    for file in ET.parse(path).getroot().findall("x:file", ns):
        name = file.get("original")
        for unit in file.iter("{urn:oasis:names:tc:xliff:document:1.2}trans-unit"):
            source = (unit.findtext("x:source", default="", namespaces=ns) or "").strip()
            # Names that stay the same in every language.
            # CFBundleName is the product name; the visible name is CFBundleDisplayName.
            if unit.get("translate") == "no" or unit.get("id") == "CFBundleName" \
                    or source in ("Springbud", "AGPL-3.0", "") or source.startswith("$("):
                continue
            target = unit.find("x:target", ns)
            if target is None or (target.get("state") or "") in ("new", "needs-translation") or not (target.text or "").strip():
                missing.append(f"{name}: {unit.get('id')}")
if missing:
    print("Strings without a Swedish translation:")
    for m in sorted(set(missing)):
        print("  " + m)
    sys.exit(1)
print("Every string has a Swedish translation.")
PY
