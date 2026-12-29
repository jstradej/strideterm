# Development Guide

This guide is for contributors building strIDEterm from source. Most users should install a [pre-built release](https://github.com/jstradej/strideterm/releases/latest).

## Requirements

The versions below are the ranges currently supported by the project:

- Node.js 22.22.2 or later in the Node 22 series, 24.15 or later in the Node 24 series, or Node 26 or later
- npm 10 or later
- Native build tools for `node-pty`: Visual Studio Build Tools with the C++ workload on Windows; Xcode Command Line Tools on macOS; or `build-essential` and Python 3 on Linux

Install Git for source checkout and Git features. Docker CLI, `lazygit`, `cloudflared`, and supported AI coding CLIs are optional and enable their corresponding features. Each AI tool must also be signed in before you can use it from strIDEterm.

## Get the source and install dependencies

```bash
git clone https://github.com/jstradej/strideterm.git
cd strideterm
npm ci
```

`npm ci` installs the exact dependency versions recorded in the lockfile. If installation of `node-pty` fails, install the native build tools for your platform and rerun `npm ci`.

On macOS, node-pty starts terminals through its `spawn-helper` binary, which must be executable. The `postinstall` script sets that bit; if you install with `--ignore-scripts` (or terminals fail with `posix_spawnp failed.`), run `chmod +x node_modules/node-pty/prebuilds/*/spawn-helper`. `./dev.sh` refuses to start while it is not executable.

## Start the development app

### Windows

From an interactive PowerShell in the repository directory, run:

```powershell
.\dev.ps1
```

The launcher uses a separate `~/.strideterm-dev` data directory, so your development workspaces and settings do not mix with a normal installation. Use `-DataDir <path>` to choose another development data directory. Stop the development session with Ctrl+C in the same PowerShell.

### macOS and Linux

Run the launcher from a terminal:

```bash
./dev.sh
```

The launcher uses `~/.strideterm-dev`, starts Vite and the backend, preload, and frontend build watchers, and restarts Electron after successful backend rebuilds. Stop all child processes with Ctrl+C. Paths are derived from the launcher location, so it can also be invoked from another directory. Run `./dev.sh --help` for options, including `--data-dir`, `--port`, `--timeout-seconds`, `--no-auto-restart`, and `--mobile-firebase-config-path`.

### Browser sharing port

The installed app defaults to port `43123` for browser sharing and `43124` for desktop hosting. Both `./dev.sh` and `.\dev.ps1` default to `43133` for browser sharing so the two copies can run together.

If **Settings → Remote access → Browser → LAN** reports a port conflict, set `STRIDETERM_REMOTE_PORT` to a free port before starting the affected copy. This overrides its saved browser sharing port. For a development instance, stop and restart the entire launcher. The `--port` option on `./dev.sh` controls Vite.

### Local account and mobile features

Both launchers select local development mode by default. It looks for the local demo Firebase client configuration in a companion `strideterm-mobile` checkout beside strIDEterm. If it is not present, the desktop app can still start and be developed normally, but account and mobile commands that need that configuration are unavailable. Passwordless sign-in also needs the companion project's local authentication emulator setup; it is not enabled by the basic desktop checkout. Do not point a local build at a production account or service.

## Checks and tests

Run these from the project directory:

```bash
npm run lint
npm run typecheck
npm test
npm run test:e2e
```

`npm test` runs the UI and backend unit tests plus packaging configuration tests. `npm run test:e2e` runs the browser end-to-end suite against a mock backend. `npm run test:e2e:electron` runs the desktop Electron end-to-end suite and builds the app first. Use `npm run test:e2e:electron:visual` for visual regression checks; `npm run test:e2e:electron:update` refreshes their reference images.

For a quick local check, `npm run test:changed` asks Vitest to find tests affected by changes since `HEAD` and always runs the Node packaging and startup tests. Vitest can miss dependencies loaded through dynamic paths or file reads. Run `npm test` before submitting changes.

On macOS, run `bash test/ios-webview-settings/run.sh` to exercise Settings with an iPhone simulator, the native keyboard, and device rotation. See the [iOS WebView test guide](../test/ios-webview-settings/README.md) for setup and screenshots.

## Build and package

`npm run build` type-checks and compiles the renderer and desktop application into build output; it does not create an installer. `npm start` builds and launches the app from that output outside the Vite development server; it is useful for checking packaged-mode behavior, but does not create a distributable installer. To create a distributable package, run the platform-specific command on the target operating system:

| Command              | Output                                        |
| -------------------- | --------------------------------------------- |
| `npm run dist:win`   | Windows installer and portable app            |
| `npm run dist:mac`   | macOS disk images for Intel and Apple silicon |
| `npm run dist:linux` | Linux AppImage and Debian package for x64     |

`npm run dist` packages for the current platform. Packaging requires the native build tools listed above; Windows, macOS, and Linux packages are built on their respective platforms. The first build can take several minutes while dependencies compile.

### Stable release updates

For the desktop update steps and supported installations, see the [user guide](updating.md).

The release workflow builds a draft GitHub release. Tags in the form `vMAJOR.MINOR.PATCH` must match the version in `package.json`. Release CI verifies the update manifests and their asset checksums before uploading. Publishing the draft makes the signed NSIS installer, macOS ZIPs for both architectures, and Linux AppImage available to supported copies of the app. Keep each manifest and its referenced assets together when publishing the release.

- Windows requires the existing `CSC_LINK` and `CSC_KEY_PASSWORD` Authenticode signing secrets to include `latest.yml`.
- macOS requires `MAC_CSC_LINK` and `MAC_CSC_KEY_PASSWORD` for a Developer ID Application certificate, plus `APPLE_ID`, `APPLE_APP_SPECIFIC_PASSWORD`, and `APPLE_TEAM_ID` for notarization. CI adds the two architecture-specific ZIPs and `latest-mac.yml` alongside the DMGs. Without these secrets it builds the ad-hoc signed DMGs for manual installation.
- Linux generates `latest-linux.yml` for the x64 AppImage. Local, nightly, Store, and Snap builds use their normal packaging configurations.

Before announcing in-app updates for a platform, test with two consecutive updater-enabled builds on a disposable machine for that platform. Verify the initial install, check and download, cancelling and confirming restart with a workspace open, the new version after restart, and restored windows. Exercise Intel and Apple Silicon separately for macOS, and verify the AppImage restarts from the same path on Linux.

## Contributing

Run the relevant checks before opening a pull request. Keep changes focused, describe their purpose, and include any user-visible behavior or limitations. See [Contributing](../CONTRIBUTING.md) for the project's pull-request conventions.
