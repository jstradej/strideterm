import XCTest

final class SettingsWebViewHarnessUITests: XCTestCase {
    func testSettingsKeyboardRotationAndSavedFontSize() throws {
        let fixtureURL = ProcessInfo.processInfo.environment["TEST_RUNNER_STRIDETERM_FIXTURE_URL"]
            ?? "http://127.0.0.1:59411/?token=test-token"
        XCTAssertTrue(fixtureURL.hasPrefix("http://127.0.0.1:59411/"), "Use only the dedicated iOS fixture server.")
        let app = XCUIApplication()
        app.launchEnvironment["STRIDETERM_FIXTURE_URL"] = fixtureURL
        app.launch()

        let webView = app.webViews.firstMatch
        XCTAssertTrue(webView.waitForExistence(timeout: 120), "The native WKWebView must load.")
        let probe = app.descendants(matching: .any).matching(identifier: "strideterm-probe").firstMatch
        XCTAssertTrue(probe.waitForExistence(timeout: 10), "The WKWebView state bridge must be available.")

        guard let workspace = waitForState(probe, timeout: 180, matching: { control($0, "☰") != nil }) else {
            XCTFail("The renderer did not expose its visible drawer control.\n\(app.debugDescription)")
            return
        }
        tap(control(workspace, "☰")!, state: workspace, webView: webView)

        guard let drawer = waitForState(probe, timeout: 15, matching: { control($0, "Settings") != nil }) else {
            XCTFail("The visible drawer did not expose Settings.\n\(app.debugDescription)")
            return
        }
        tap(control(drawer, "Settings")!, state: drawer, webView: webView)

        guard var state = waitForState(probe, timeout: 180, matching: { $0["settings"] as? Bool == true && $0["heading"] as? String == "Appearance" }) else {
            XCTFail("The Settings page did not mount.\n\(app.debugDescription)")
            return
        }
        attachScreenshot(named: "settings-portrait", app: app)
        assertNoHorizontalOverflow(state, orientation: "portrait")

        guard let picker = control(state, "Settings section") else {
            XCTFail("The visible mobile section picker was not found in the DOM state.")
            return
        }
        tap(picker, state: state, webView: webView)
        guard waitForState(probe, timeout: 10, matching: { option($0, "Terminal") != nil }) != nil else {
            XCTFail("Opening the section picker did not expose its Terminal option.")
            return
        }

        XCUIDevice.shared.orientation = .landscapeLeft
        XCTAssertTrue(waitForOrientation(webView, landscape: true), "The native WKWebView frame should settle into landscape before reading the picker.")
        guard let landscapePicker = waitForState(probe, timeout: 20, matching: { option($0, "Terminal") != nil }) else {
            XCTFail("The section picker closed during rotation.")
            return
        }
        assertOrientation(landscapePicker, landscape: true)
        attachScreenshot(named: "landscape-section-picker", app: app)
        tap(option(landscapePicker, "Terminal")!, state: landscapePicker, webView: webView)

        guard var terminal = waitForState(probe, timeout: 30, matching: { $0["heading"] as? String == "Terminal" && $0["field"] is [String: Any] }) else {
            XCTFail("The Terminal section did not open.")
            return
        }
        assertNoHorizontalOverflow(terminal, orientation: "landscape")
        assertOrientation(terminal, landscape: true)
        attachScreenshot(named: "settings-landscape", app: app)

        guard let field = terminal["field"] as? [String: Any], let fieldBox = field["box"] as? [String: Any] else {
            XCTFail("Terminal font size input is missing from the rendered section.")
            return
        }
        tap(fieldBox, state: terminal, webView: webView)
        XCTAssertTrue(app.keyboards.firstMatch.waitForExistence(timeout: 15), "Tapping the input should show the native iOS keyboard.")
        let existing = (field["value"] as? String ?? "")
        app.typeText(String(repeating: XCUIKeyboardKey.delete.rawValue, count: existing.count) + "16")

        guard let saved = waitForState(probe, timeout: 30, matching: {
            (($0["field"] as? [String: Any])?["value"] as? String) == "16" && ($0["status"] as? String) == "Saved"
        }) else {
            XCTFail("The edited font size did not save.")
            return
        }
        XCTAssertTrue(app.keyboards.firstMatch.exists, "The native keyboard should remain open after saving.")
        assertNoHorizontalOverflow(saved, orientation: "landscape keyboard")
        assertOrientation(saved, landscape: true)
        assertControlAboveKeyboard(saved, key: "picker", label: "Settings section", app: app, webView: webView, orientation: "landscape")
        assertControlAboveKeyboard(saved, key: "back", label: "← Back to workspace", app: app, webView: webView, orientation: "landscape")
        attachScreenshot(named: "landscape-keyboard", app: app)
        assertFieldAboveKeyboard(saved, app: app, webView: webView, orientation: "landscape")

        XCUIDevice.shared.orientation = .portrait
        XCTAssertTrue(waitForOrientation(webView, landscape: false), "The native WKWebView frame should settle into portrait before reading the edited field.")
        guard let portraitKeyboard = waitForState(probe, timeout: 20, matching: {
            (($0["field"] as? [String: Any])?["value"] as? String) == "16" &&
                ["Saved", "Changes save automatically"].contains($0["status"] as? String ?? "")
        }) else {
            XCTFail("The edit or save status was lost during rotation to portrait.")
            return
        }
        XCTAssertTrue(app.keyboards.firstMatch.exists, "The native keyboard should survive rotation to portrait.")
        assertNoHorizontalOverflow(portraitKeyboard, orientation: "portrait keyboard")
        assertOrientation(portraitKeyboard, landscape: false)
        XCTAssertTrue(((portraitKeyboard["field"] as? [String: Any])?["focused"] as? Bool) == true, "The focused font size field should remain focused after rotation.")
        assertControlAboveKeyboard(portraitKeyboard, key: "picker", label: "Settings section", app: app, webView: webView, orientation: "portrait")
        assertControlAboveKeyboard(portraitKeyboard, key: "back", label: "← Back to workspace", app: app, webView: webView, orientation: "portrait")
        assertFieldAboveKeyboard(portraitKeyboard, app: app, webView: webView, orientation: "portrait")
        attachScreenshot(named: "portrait-keyboard", app: app)

        guard let back = control(portraitKeyboard, "← Back to workspace") else {
            XCTFail("The Settings Back to workspace control is missing.")
            return
        }
        tap(back, state: portraitKeyboard, webView: webView)
        guard let returned = waitForState(probe, timeout: 20, matching: { $0["settings"] as? Bool == false && control($0, "☰") != nil }) else {
            XCTFail("Back to workspace did not close Settings cleanly.")
            return
        }
        tap(control(returned, "☰")!, state: returned, webView: webView)
        guard let reopenedDrawer = waitForState(probe, timeout: 15, matching: { control($0, "Settings") != nil }) else {
            XCTFail("The drawer did not reopen.")
            return
        }
        tap(control(reopenedDrawer, "Settings")!, state: reopenedDrawer, webView: webView)

        guard let reopened = waitForState(probe, timeout: 180, matching: { $0["settings"] as? Bool == true && control($0, "Settings section") != nil }) else {
            XCTFail("Settings did not reopen.")
            return
        }
        tap(control(reopened, "Settings section")!, state: reopened, webView: webView)
        guard let reopenedMenu = waitForState(probe, timeout: 10, matching: { option($0, "Terminal") != nil }) else {
            XCTFail("The section picker did not open after relaunching Settings.")
            return
        }
        tap(option(reopenedMenu, "Terminal")!, state: reopenedMenu, webView: webView)
        guard let persisted = waitForState(probe, timeout: 20, matching: {
            $0["heading"] as? String == "Terminal" && (($0["field"] as? [String: Any])?["value"] as? String) == "16"
        }) else {
            XCTFail("The saved font size did not persist after leaving and reopening Settings.")
            return
        }
        attachScreenshot(named: "settings-reopened", app: app)
        assertNoHorizontalOverflow(persisted, orientation: "reopened Settings")
    }

    private func waitForState(_ probe: XCUIElement, timeout: TimeInterval, matching predicate: ([String: Any]) -> Bool) -> [String: Any]? {
        let deadline = Date().addingTimeInterval(timeout)
        var previousStableValue: String?
        while Date() < deadline {
            if let raw = probe.value as? String,
               let data = raw.data(using: .utf8),
               let state = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
               predicate(state) {
                if raw == previousStableValue { return state }
                previousStableValue = raw
            } else {
                previousStableValue = nil
            }
            Thread.sleep(forTimeInterval: 0.25)
        }
        return nil
    }

    private func control(_ state: [String: Any], _ label: String) -> [String: Any]? {
        (state["buttons"] as? [[String: Any]])?.first { $0["label"] as? String == label }?["box"] as? [String: Any]
    }

    private func option(_ state: [String: Any], _ label: String) -> [String: Any]? {
        (state["options"] as? [[String: Any]])?.first { $0["label"] as? String == label }?["box"] as? [String: Any]
    }

    private func tap(_ box: [String: Any], state: [String: Any], webView: XCUIElement) {
        guard let x = box["x"] as? Double, let y = box["y"] as? Double,
              let width = box["width"] as? Double, let height = box["height"] as? Double,
              let viewportWidth = state["width"] as? Double, let viewportHeight = state["height"] as? Double else {
            XCTFail("Missing coordinates for a visible control.")
            return
        }
        webView.coordinate(withNormalizedOffset: CGVector(dx: (x + width / 2) / viewportWidth, dy: (y + height / 2) / viewportHeight)).tap()
    }

    private func assertNoHorizontalOverflow(_ state: [String: Any], orientation: String, file: StaticString = #filePath, line: UInt = #line) {
        let width = state["clientWidth"] as? Double ?? 0
        let scrollWidth = state["scrollWidth"] as? Double ?? .greatestFiniteMagnitude
        XCTAssertGreaterThan(width, 0, "The WebView width should be available in \(orientation).", file: file, line: line)
        XCTAssertLessThanOrEqual(scrollWidth, width + 1, "Settings should not overflow horizontally in \(orientation).", file: file, line: line)
    }

    private func assertOrientation(_ state: [String: Any], landscape: Bool, file: StaticString = #filePath, line: UInt = #line) {
        let width = state["width"] as? Double ?? 0
        let height = state["height"] as? Double ?? 0
        if landscape {
            XCTAssertGreaterThan(width, height, "The WebView should be landscape.", file: file, line: line)
        } else {
            XCTAssertLessThan(width, height, "The WebView should be portrait.", file: file, line: line)
        }
    }

    private func waitForOrientation(_ webView: XCUIElement, landscape: Bool, timeout: TimeInterval = 15) -> Bool {
        let deadline = Date().addingTimeInterval(timeout)
        while Date() < deadline {
            let frame = webView.frame
            if landscape ? frame.width > frame.height : frame.width < frame.height {
                Thread.sleep(forTimeInterval: 0.75)
                return true
            }
            Thread.sleep(forTimeInterval: 0.25)
        }
        return false
    }

    private func assertFieldAboveKeyboard(_ state: [String: Any], app: XCUIApplication, webView: XCUIElement, orientation: String, file: StaticString = #filePath, line: UInt = #line) {
        guard let field = state["field"] as? [String: Any], let box = field["box"] as? [String: Any],
              let bottom = box["y"] as? Double, let height = box["height"] as? Double else {
            XCTFail("The focused font size field must stay visible with the keyboard open in \(orientation).", file: file, line: line)
            return
        }
        let fieldBottom = webView.frame.minY + bottom + height
        let keyboardTop = app.keyboards.firstMatch.frame.minY
        XCTAssertLessThan(fieldBottom, keyboardTop, "The font size input must remain above the native keyboard in \(orientation).", file: file, line: line)
    }

    private func assertControlAboveKeyboard(_ state: [String: Any], key: String, label: String, app: XCUIApplication, webView: XCUIElement, orientation: String, file: StaticString = #filePath, line: UInt = #line) {
        guard let geometry = state["navigationGeometry"] as? [String: Any],
              let box = geometry[key] as? [String: Any],
              let top = box["y"] as? Double, let height = box["height"] as? Double,
              let visual = state["visualViewport"] as? [String: Any],
              let pageTop = visual["pageTop"] as? Double,
              let scrollY = state["scrollY"] as? Double,
              let visualHeight = visual["height"] as? Double else {
            XCTFail("The \(label) geometry and visual viewport must be available with the keyboard open in \(orientation). State: \(state)", file: file, line: line)
            return
        }
        let dialog = state["settingsDialog"] ?? NSNull()
        let sidebar = state["settingsSidebar"] ?? NSNull()
        let back = geometry["back"] ?? NSNull()
        let picker = geometry["picker"] ?? NSNull()
        let mainInner = geometry["mainInner"] ?? NSNull()
        print("iOS \(orientation) keyboard geometry: visualViewport=\(visual), scrollY=\(scrollY), dialog=\(dialog), sidebar=\(sidebar), back=\(back), picker=\(picker), mainInner=\(mainInner)")
        let visualTop = max(0, pageTop - scrollY)
        let bottom = top + height
        XCTAssertTrue(box["visible"] as? Bool == true, "\(label) should be visible in \(orientation). State: \(state)", file: file, line: line)
        XCTAssertGreaterThanOrEqual(top, visualTop - 1, "\(label) should begin within the visible viewport in \(orientation). State: \(state)", file: file, line: line)
        XCTAssertLessThanOrEqual(bottom, visualTop + visualHeight + 1, "\(label) should fit within the visual viewport in \(orientation). State: \(state)", file: file, line: line)
        let screenBottom = webView.frame.minY + bottom
        let keyboardTop = app.keyboards.firstMatch.frame.minY
        XCTAssertLessThan(screenBottom, keyboardTop, "\(label) must remain above the native keyboard in \(orientation). State: \(state)", file: file, line: line)
    }

    private func attachScreenshot(named name: String, app: XCUIApplication) {
        let attachment = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
        attachment.name = name
        attachment.lifetime = .keepAlways
        add(attachment)
    }
}
