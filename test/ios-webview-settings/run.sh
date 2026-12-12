#!/usr/bin/env bash
set -euo pipefail

repo_root="$(cd "$(dirname "$0")/../.." && pwd)"
port_web=1443
port_fixture=59411
device_name="Codex Settings WebView E2E $(date +%s)"
if [[ -n "${IOS_DERIVED_DATA:-}" ]]; then
  derived_data="$IOS_DERIVED_DATA"
  owns_derived_data=0
else
  derived_data="$(mktemp -d "${TMPDIR:-/tmp}/strideterm-ios-settings.XXXXXX")"
  owns_derived_data=1
fi
mkdir -p "$derived_data"
mkdir -p "$repo_root/test-results"
vite_log="$derived_data/vite.log"
fixture_log="$derived_data/fixture.log"
vite_pid=""
fixture_pid=""
device_id="${IOS_SIMULATOR_ID:-}"
created_device=0
cleanup() {
  kill_tree() {
    local pid="$1" child
    while IFS= read -r child; do [[ -n "$child" ]] && kill_tree "$child"; done < <(pgrep -P "$pid" 2>/dev/null || true)
    kill "$pid" 2>/dev/null || true
  }
  [[ -n "$fixture_pid" ]] && kill_tree "$fixture_pid" || true
  [[ -n "$vite_pid" ]] && kill_tree "$vite_pid" || true
  if [[ "$created_device" == 1 && -n "$device_id" && "${KEEP_SIMULATOR:-0}" != 1 ]]; then
    xcrun simctl shutdown "$device_id" >/dev/null 2>&1 || true
    xcrun simctl delete "$device_id" >/dev/null 2>&1 || true
  fi
  if [[ "$owns_derived_data" == 1 && "${KEEP_DERIVED_DATA:-0}" != 1 ]]; then rm -rf "$derived_data"; else echo "Derived data: $derived_data"; fi
}
trap cleanup EXIT INT TERM

cd "$repo_root"
for port in "$port_web" "$port_fixture"; do
  if lsof -nP -iTCP:"$port" -sTCP:LISTEN >/dev/null 2>&1; then
    echo "The iOS Settings fixture needs port $port, which already has a listener." >&2
    exit 1
  fi
done
STRIDETERM_RENDERER_PORT=$port_web STRIDETERM_RENDERER_HOST=127.0.0.1 npm run dev:web -- --host 127.0.0.1 --port "$port_web" --strictPort --bypass-lock >"$vite_log" 2>&1 &
vite_pid=$!
VITE_DEV_ORIGIN="http://127.0.0.1:$port_web" npx tsx test/mock-server.ts multi-workspace --port "$port_fixture" >"$fixture_log" 2>&1 &
fixture_pid=$!
for _ in $(seq 1 90); do
  if ! kill -0 "$vite_pid" 2>/dev/null || ! kill -0 "$fixture_pid" 2>/dev/null; then
    cat "$vite_log" "$fixture_log" >&2
    exit 1
  fi
  if curl -fsS "http://127.0.0.1:$port_fixture/api/state?token=test-token" >/dev/null 2>&1 && curl -fsS "http://127.0.0.1:$port_web/" >/dev/null 2>&1; then break; fi
  sleep 1
done
curl -fsS "http://127.0.0.1:$port_fixture/api/state?token=test-token" >/dev/null
curl -fsS "http://127.0.0.1:$port_web/" >/dev/null

if [[ -z "$device_id" ]]; then
  simulator_profile="$(xcrun simctl list -j runtimes | node -e '
    const fs = require("node:fs");
    const { runtimes } = JSON.parse(fs.readFileSync(0, "utf8"));
    const available = runtimes.filter(runtime => runtime.isAvailable && runtime.name.startsWith("iOS "));
    available.sort((a, b) => b.version.localeCompare(a.version, "en", { numeric: true }));
    const requested = process.env.IOS_SIM_RUNTIME;
    const runtime = requested ? available.find(item => item.identifier === requested) : available[0];
    const phones = runtime?.supportedDeviceTypes.filter(device => device.productFamily === "iPhone") || [];
    const requestedPhone = process.env.IOS_SIM_DEVICE_TYPE;
    const device = requestedPhone ? phones.find(item => item.identifier === requestedPhone) : phones[0];
    if (!device) {
      console.error("Install a compatible iPhone simulator runtime or set IOS_SIMULATOR_ID to an existing device.");
      process.exit(1);
    }
    console.log(runtime.identifier, device.identifier);
  ')"
  read -r runtime device_type <<< "$simulator_profile"
  device_id="$(xcrun simctl create "$device_name" "$device_type" "$runtime")"
  created_device=1
fi
xcrun simctl boot "$device_id" 2>/dev/null || true
xcrun simctl bootstatus "$device_id" -b

result_bundle="$repo_root/test-results/ios-settings-$(date +%Y%m%d-%H%M%S).xcresult"
xcodebuild test \
  -project test/ios-webview-settings/SettingsWebViewHarness.xcodeproj \
  -scheme SettingsWebViewHarness \
  -destination "platform=iOS Simulator,id=$device_id" \
  -derivedDataPath "$derived_data/build" \
  -resultBundlePath "$result_bundle" \
  -only-testing:SettingsWebViewHarnessUITests/SettingsWebViewHarnessUITests/testSettingsKeyboardRotationAndSavedFontSize \
  CODE_SIGNING_ALLOWED=NO
attachments="$(mktemp -d "$derived_data/attachments.XXXXXX")"
screenshots="$repo_root/test-results/settings-webview-review"
mkdir -p "$screenshots"
xcrun xcresulttool export attachments --path "$result_bundle" --output-path "$attachments" --filter '*.png'
node - "$attachments/manifest.json" "$attachments" "$screenshots" <<'NODE'
const fs = require('node:fs');
const path = require('node:path');
const [manifestPath, sourceDir, outputDir] = process.argv.slice(2);
const records = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
const names = new Map([
  ['settings-portrait', 'ios-portrait.png'],
  ['settings-landscape', 'ios-landscape.png'],
  ['landscape-keyboard', 'ios-keyboard.png'],
]);
const files = new Map();
for (const test of records) {
  for (const attachment of test.attachments || []) {
    const suggested = attachment.suggestedHumanReadableName || '';
    for (const [prefix, target] of names) {
      if (suggested.startsWith(prefix)) files.set(target, path.join(sourceDir, attachment.exportedFileName));
    }
  }
}
for (const target of names.values()) {
  if (!files.has(target) || !fs.existsSync(files.get(target))) throw new Error(`Missing iOS screenshot from this run: ${target}`);
}
for (const [target, source] of files) fs.copyFileSync(source, path.join(outputDir, target));
NODE
