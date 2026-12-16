#!/bin/bash
# Real ad-hoc app bundles and DMGs on the native Mac runner, all inside one temporary directory.
set -euo pipefail
[[ $(uname -s) == Darwin ]] || { echo "Requires macOS" >&2; exit 1; }
cpu=$(uname -m)
case "$cpu" in
  arm64) arch=arm64; other=x64 ;;
  x86_64) arch=x64; other=arm64 ;;
  *) exit 1 ;;
esac
lab=$(mktemp -d "${TMPDIR:-/tmp}/Patchy test.XXXXXXXX")
trap 'rm -rf -- "$lab"' EXIT
source_file=apps/desktop/src/patchy/patchyMacInstaller.swift
swift=(xcrun swiftc -O -target "$cpu-apple-macosx13.0")
"${swift[@]}" "$source_file" -o "$lab/installer"

# The parent must be the installed bundle's executable. It forwards the helper's diagnostic
# stream to the test's pipe, so each command substitution below waits for both processes.
cat > "$lab/parent.swift" <<'SWIFT'
import Foundation
let args = CommandLine.arguments
if args.count == 1 { exit(0) } // LaunchServices opened the fixture.
let app = Bundle.main.bundleURL
let child = Process()
let input = Pipe(), output = Pipe()
child.executableURL = app.appendingPathComponent("Contents/Resources/patchy-mac-installer")
child.arguments = Array(args.dropFirst(2))
child.standardInput = input
child.standardOutput = output
// File descriptor 1 is redirected to the readiness pipe during spawn.
child.standardError = FileHandle(fileDescriptor: dup(STDOUT_FILENO), closeOnDealloc: true)
try child.run()
let ready = output.fileHandleForReading.readData(ofLength: 6)
if args[1] == "refuse" {
  try input.fileHandleForWriting.close()
  child.waitUntilExit()
  guard ready.isEmpty, child.terminationStatus != 0 else { exit(11) }
  exit(0)
}
guard ready == Data("READY\n".utf8) else { exit(12) }
if args[1] == "cancel" {
  try input.fileHandleForWriting.close()
  child.waitUntilExit()
  exit(child.terminationStatus)
}
try input.fileHandleForWriting.write(contentsOf: Data("INSTALL\n".utf8))
try input.fileHandleForWriting.close()
exit(0)
SWIFT
"${swift[@]}" "$lab/parent.swift" -o "$lab/Patchy"

# Inject only the failure to reopen, after the real atomic swap. No runtime test flags.
cp "$source_file" "$lab/fail.swift"
cat >> "$lab/fail.swift" <<'SWIFT'
do {
  try install { app in
    if try validate(app) == [2, 0, 0] {
      FileHandle.standardError.write(Data("failed launch, ".utf8))
      throw InstallError.failed("fixture")
    }
    if try validate(app) == [1, 0, 0] {
      FileHandle.standardError.write(Data("relaunched old app".utf8))
    }
  }
  exit(13)
} catch {
  exit(1)
}
SWIFT
"${swift[@]}" -D PATCHY_INSTALLER_TEST "$lab/fail.swift" -o "$lab/fail"

make_app() {
  local bundle=$1 version=$2 installer=$3
  mkdir -p "$bundle/Contents/"{MacOS,Resources}
  cp "$lab/Patchy" "$bundle/Contents/MacOS/Patchy"
  cp "$installer" "$bundle/Contents/Resources/patchy-mac-installer"
  printf original > "$bundle/Contents/Resources/fixture.txt"
  cat > "$bundle/Contents/Info.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
  <key>CFBundleExecutable</key><string>Patchy</string>
  <key>CFBundleIdentifier</key><string>com.patchyhq.patchydesktop</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleShortVersionString</key><string>$version</string>
  <key>CFBundleVersion</key><string>$version</string>
  <key>LSUIElement</key><true/>
</dict></plist>
PLIST
  codesign --force --sign - "$bundle/Contents/Resources/patchy-mac-installer"
  codesign --force --sign - "$bundle"
}
app="$lab/Applications/Patchy.app"
parent="$app/Contents/MacOS/Patchy"
dmg="$lab/Update.dmg"
make_app "$lab/Update/Patchy.app" 2.0.0 "$lab/installer"
hdiutil create -quiet -fs HFS+ -volname "Patchy Test" -srcfolder "$lab/Update" "$dmg"
digest=$(shasum -a 256 "$dmg" | cut -d ' ' -f1)

make_app "$app" 1.0.0 "$lab/fail"
output=$("$parent" install "$dmg" "$digest" 2.0.0 "$arch")
[[ $output == "failed launch, relaunched old app" ]]
[[ $(plutil -extract CFBundleShortVersionString raw "$app/Contents/Info.plist") == 1.0.0 ]]

rm -rf -- "$app"
make_app "$app" 1.0.0 "$lab/installer"
if "$app/Contents/Resources/patchy-mac-installer" "$dmg" "$digest" 2.0.0 "$arch" </dev/null; then
  echo "Installer accepted a request outside Patchy" >&2
  exit 1
fi
"$parent" refuse "$dmg" "$(printf '%064d' 0)" 2.0.0 "$arch"
"$parent" refuse "$dmg" "$digest" 1.0.0 "$arch"
"$parent" refuse "$dmg" "$digest" 3.0.0 "$arch"
"$parent" refuse "$dmg" "$digest" 2.0.0 "$other"

# A good digest cannot make a broken signature or a different app acceptable.
update="$lab/Update/Patchy.app"
printf changed > "$update/Contents/Resources/fixture.txt"
hdiutil create -quiet -fs HFS+ -srcfolder "$lab/Update" "$lab/tampered.dmg"
"$parent" refuse "$lab/tampered.dmg" "$(shasum -a 256 "$lab/tampered.dmg" | cut -d ' ' -f1)" 2.0.0 "$arch"
plutil -replace CFBundleIdentifier -string com.example.Different "$update/Contents/Info.plist"
codesign --force --sign - "$update"
hdiutil create -quiet -fs HFS+ -srcfolder "$lab/Update" "$lab/wrong-app.dmg"
"$parent" refuse "$lab/wrong-app.dmg" "$(shasum -a 256 "$lab/wrong-app.dmg" | cut -d ' ' -f1)" 2.0.0 "$arch"

"$parent" cancel "$dmg" "$digest" 2.0.0 "$arch"
[[ $(plutil -extract CFBundleShortVersionString raw "$app/Contents/Info.plist") == 1.0.0 ]]
output=$("$parent" install "$dmg" "$digest" 2.0.0 "$arch")
[[ -z $output ]]
codesign --verify --deep --strict "$app"
[[ $(plutil -extract CFBundleShortVersionString raw "$app/Contents/Info.plist") == 2.0.0 ]]

# Swap in the exact release, starting its packaged server in version-only mode. The full
# GUI must never launch against a real profile, even when running this outside CI.
if [[ $# -eq 2 ]]; then
  cp "$source_file" "$lab/apply.swift"
  cat >> "$lab/apply.swift" <<'SWIFT'
do {
  try install { app in
    try run(app.appendingPathComponent("Contents/MacOS/Patchy").path, [
      app.appendingPathComponent("Contents/Resources/app.asar/apps/server/dist/bin.mjs").path,
      "--version",
    ])
    FileHandle.standardError.write(Data("started packaged server".utf8))
  }
} catch {
  FileHandle.standardError.write(Data("failed: \(error)".utf8))
  exit(1)
}
SWIFT
  "${swift[@]}" -D PATCHY_INSTALLER_TEST "$lab/apply.swift" -o "$lab/apply"
  rm -rf -- "$app"
  make_app "$app" 0.0.0 "$lab/apply"
  mkdir "$lab/home"
  output=$(HOME="$lab/home" PATCHY_DESKTOP_HOME="$lab/home" PATCHY_DESKTOP_INSTANCE=none ELECTRON_RUN_AS_NODE=1 \
    "$parent" install "$1" "$(shasum -a 256 "$1" | cut -d ' ' -f1)" "$2" "$arch")
  [[ $output == "started packaged server" ]] || { echo "$output" >&2; exit 1; }
  codesign --verify --deep --strict "$app"
  [[ $(plutil -extract CFBundleShortVersionString raw "$app/Contents/Info.plist") == "$2" ]]
  for key in NSAudioCaptureUsageDescription NSScreenCaptureUsageDescription; do
    [[ -n $(plutil -extract "$key" raw "$app/Contents/Info.plist") ]]
  done
  echo "Replaced the fixture with Patchy $2 and started the packaged server."
fi
[[ -z $(find "$lab/Applications" -name '.patchy-update-*' -print) ]]
echo "Verified Mac update, cancellation, refusal and rollback on $cpu."
