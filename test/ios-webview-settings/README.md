# iOS Settings WebView smoke test

This opt-in XCTest opens the renderer in a native `WKWebView` on an iPhone simulator. The test host implements the companion's `StridetermHost` bridge and reports keyboard geometry. A separate `multi-workspace` mock server supplies the desktop state.

With the project's npm dependencies, Xcode, and an iOS simulator runtime installed on macOS, run this command from the repository root.

```sh
bash test/ios-webview-settings/run.sh
```

The runner needs local ports 1443 and 59411. By default it selects an installed iOS runtime and creates a simulator for this run. Set `IOS_SIMULATOR_ID` to reuse an existing simulator or `KEEP_SIMULATOR=1` to keep the one it creates.

The test opens Settings through the workspace drawer, selects Terminal, edits the font size with the iOS keyboard, rotates with the field focused, and returns to the workspace. It reopens Settings to check that the saved value is still there.

Each test run writes an Xcode result bundle under `test-results/ios-settings-*.xcresult`. Successful runs also write `ios-portrait.png`, `ios-landscape.png`, and `ios-keyboard.png` under `test-results/settings-webview-review/`. Set `KEEP_DERIVED_DATA=1` to retain the Xcode build files and local server logs.
