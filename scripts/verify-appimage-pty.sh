#!/usr/bin/env bash
set -euo pipefail

artifact_dir="${1:-release}"
shopt -s nullglob
artifacts=("$artifact_dir"/*.AppImage)
if (( ${#artifacts[@]} != 1 )); then
  printf 'Expected exactly one AppImage in %s, found %d.\n' "$artifact_dir" "${#artifacts[@]}" >&2
  exit 1
fi

appimage="$(realpath "${artifacts[0]}")"
temp_dir="$(mktemp -d)"
cleanup() {
  rm -rf -- "$temp_dir"
}
trap cleanup EXIT

cd "$temp_dir"
if ! "$appimage" --appimage-extract >/dev/null; then
  printf 'Could not extract AppImage: %s\n' "$appimage" >&2
  exit 1
fi

app_dir="$temp_dir/squashfs-root"
electron="$app_dir/strideterm"
pty_entry="$app_dir/resources/app.asar.unpacked/node_modules/node-pty"
if [[ ! -x "$electron" ]]; then
  printf 'Packaged Electron binary is missing or not executable: %s\n' "$electron" >&2
  exit 1
fi
if [[ ! -f "$pty_entry/lib/index.js" || ! -f "$pty_entry/build/Release/pty.node" ]]; then
  printf 'Packaged node-pty files are missing from the extracted AppImage.\n' >&2
  exit 1
fi

if ! timeout 20s env \
  ELECTRON_RUN_AS_NODE=1 \
  NODE_PTY_ENTRY="$pty_entry" \
  "$electron" -e '
    const { join } = require("node:path");
    try {
      require(join(process.env.NODE_PTY_ENTRY, "build/Release/pty.node"));
    } catch (error) {
      console.error(error.message);
      process.exit(1);
    }
    const pty = require(process.env.NODE_PTY_ENTRY);
    const terminal = pty.spawn("/bin/sh", ["-c", "printf appimage-pty-ok"], {
      cwd: "/tmp",
      env: process.env,
    });
    let output = "";
    terminal.onData((data) => { output += data; });
    terminal.onExit(({ exitCode }) => {
      if (exitCode !== 0 || !output.includes("appimage-pty-ok")) {
        console.error(`PTY smoke failed (exit ${exitCode}): ${output}`);
        process.exitCode = 1;
      } else {
        console.log("Packaged node-pty loaded and spawned a shell successfully.");
      }
    });
  '; then
  printf 'Packaged node-pty failed to load or spawn a shell from %s.\n' "$appimage" >&2
  exit 1
fi
