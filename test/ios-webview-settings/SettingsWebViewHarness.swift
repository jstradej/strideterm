import UIKit
import WebKit

@main
final class AppDelegate: UIResponder, UIApplicationDelegate {
    func application(_ application: UIApplication, didFinishLaunchingWithOptions options: [UIApplication.LaunchOptionsKey: Any]? = nil) -> Bool { true }
    func application(_ application: UIApplication, configurationForConnecting session: UISceneSession, options: UIScene.ConnectionOptions) -> UISceneConfiguration {
        let configuration = UISceneConfiguration(name: "Harness", sessionRole: session.role)
        configuration.delegateClass = SceneDelegate.self
        return configuration
    }
}

final class SceneDelegate: UIResponder, UIWindowSceneDelegate {
    var window: UIWindow?
    func scene(_ scene: UIScene, willConnectTo session: UISceneSession, options connectionOptions: UIScene.ConnectionOptions) {
        guard let scene = scene as? UIWindowScene else { return }
        let window = UIWindow(windowScene: scene)
        window.rootViewController = HarnessViewController()
        window.makeKeyAndVisible()
        self.window = window
    }
}

final class HarnessViewController: UIViewController, WKScriptMessageHandler {
    private var webView: WKWebView!
    private let probeView = UIView(frame: CGRect(x: 0, y: 0, width: 1, height: 1))
    private var lastProbeValue = ""
    private var keyboardFrame: CGRect?
    private var keyboardVisible = false
    override var supportedInterfaceOrientations: UIInterfaceOrientationMask { .allButUpsideDown }
    override var prefersStatusBarHidden: Bool { false }

    override func viewDidLoad() {
        super.viewDidLoad()
        let userContent = WKUserContentController()
        userContent.add(self, name: "host")
        userContent.add(self, name: "viewport")
        userContent.addUserScript(WKUserScript(source: Self.bridgeScript, injectionTime: .atDocumentStart, forMainFrameOnly: false))
        userContent.add(self, name: "probe")
        userContent.addUserScript(WKUserScript(source: Self.probeScript, injectionTime: .atDocumentEnd, forMainFrameOnly: true))
        let configuration = WKWebViewConfiguration()
        configuration.userContentController = userContent
        webView = WKWebView(frame: .zero, configuration: configuration)
        webView.scrollView.contentInsetAdjustmentBehavior = .never
        webView.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(webView)
        probeView.accessibilityIdentifier = "strideterm-probe"
        probeView.accessibilityLabel = "Strideterm WebView state"
        probeView.isAccessibilityElement = true
        probeView.isUserInteractionEnabled = false
        probeView.alpha = 0.02
        view.addSubview(probeView)
        NSLayoutConstraint.activate([
            webView.leadingAnchor.constraint(equalTo: view.safeAreaLayoutGuide.leadingAnchor),
            webView.trailingAnchor.constraint(equalTo: view.safeAreaLayoutGuide.trailingAnchor),
            webView.topAnchor.constraint(equalTo: view.safeAreaLayoutGuide.topAnchor),
            webView.bottomAnchor.constraint(equalTo: view.safeAreaLayoutGuide.bottomAnchor),
        ])
        NotificationCenter.default.addObserver(self, selector: #selector(keyboardFrameChanged(_:)), name: UIResponder.keyboardWillChangeFrameNotification, object: nil)
        NotificationCenter.default.addObserver(self, selector: #selector(keyboardFrameChanged(_:)), name: UIResponder.keyboardWillHideNotification, object: nil)

        let url = ProcessInfo.processInfo.environment["STRIDETERM_FIXTURE_URL"] ?? "http://127.0.0.1:59411/?token=test-token"
        guard let url = URL(string: url) else { fatalError("Invalid fixture URL: \(url)") }
        webView.load(URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData))
    }

    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        if message.name == "probe", let value = message.body as? String, value != lastProbeValue {
            lastProbeValue = value
            probeView.accessibilityValue = value
            return
        }
        if message.name == "viewport" {
            if (message.body as? String) == "ready" { sendNativeViewport(bottom: 0) }
            return
        }
    }

    @objc private func keyboardFrameChanged(_ notification: Notification) {
        let frame = notification.userInfo?[UIResponder.keyboardFrameEndUserInfoKey] as? CGRect ?? .zero
        keyboardFrame = frame
        keyboardVisible = notification.name != UIResponder.keyboardWillHideNotification
        refreshNativeViewport()
    }

    override func viewDidLayoutSubviews() {
        super.viewDidLayoutSubviews()
        refreshNativeViewport()
    }

    private func refreshNativeViewport() {
        let bottom: CGFloat
        if keyboardVisible, let keyboardFrame {
            let keyboardInWebView = webView.convert(keyboardFrame, from: nil)
            bottom = webView.bounds.intersection(keyboardInWebView).height
        } else {
            bottom = 0
        }
        sendNativeViewport(bottom: max(0, bottom))
    }

    private func sendNativeViewport(bottom: CGFloat) {
        guard webView != nil else { return }
        let payload = "{width:\(webView.bounds.width),height:\(webView.bounds.height),bottom:\(bottom)}"
        webView.evaluateJavaScript("window.__stridetermViewport && window.__stridetermViewport.update(\(payload))")
    }

    private static let bridgeScript = #"""
    window.StridetermHost = { postMessage: function(message) { window.webkit.messageHandlers.host.postMessage(message); } };
    window.StridetermViewport = { postMessage: function(message) { window.webkit.messageHandlers.viewport.postMessage(message); } };
    """#

    // Expose geometry and rendered values to XCTest. All taps, typing, and rotation use the native UI.
    private static let probeScript = #"""
    (() => {
      function visible(element) {
        const rect = element.getBoundingClientRect();
        const style = getComputedStyle(element);
        return rect.width > 0 && rect.height > 0 && rect.bottom > 0 && rect.right > 0
          && rect.top < innerHeight && rect.left < innerWidth
          && style.display !== "none" && style.visibility !== "hidden" && Number(style.opacity) > 0;
      }

      function box(element) {
        const { x, y, width, height } = element.getBoundingClientRect();
        return { x, y, width, height };
      }

      function measured(selector) {
        const element = document.querySelector(selector);
        if (!element) return null;
        const rect = box(element);
        const style = getComputedStyle(element);
        return {
          ...rect,
          visible: visible(element),
          display: style.display,
          visibility: style.visibility,
        };
      }

      function controls(selector) {
        return Array.from(document.querySelectorAll(selector)).filter(visible).map(element => {
          const label = element.getAttribute("aria-label") || element.innerText || element.title || "";
          return { label: label.trim().replace(/\s+/g, " ").slice(0, 100), box: box(element) };
        });
      }

      function report() {
        const input = document.getElementById("terminal-font-size");
        const field = input && visible(input)
          ? { box: box(input), value: input.value, focused: document.activeElement === input }
          : null;
        const visual = window.visualViewport;
        const state = {
          width: innerWidth,
          height: innerHeight,
          visualViewport: visual ? {
            offsetTop: visual.offsetTop,
            pageTop: visual.pageTop,
            height: visual.height,
            width: visual.width,
          } : null,
          scrollY: window.scrollY,
          clientWidth: document.documentElement.clientWidth,
          scrollWidth: document.documentElement.scrollWidth,
          settings: Boolean(document.querySelector(".settings-dialog")),
          settingsDialog: document.querySelector(".settings-dialog") ? box(document.querySelector(".settings-dialog")) : null,
          settingsSidebar: document.querySelector(".settings-sidebar") ? box(document.querySelector(".settings-sidebar")) : null,
          navigationGeometry: {
            back: measured(".settings-sidebar__back"),
            picker: measured(".settings-mobile-picker button"),
            mainInner: measured(".settings-main__inner"),
          },
          heading: document.querySelector(".settings-page-heading h1")?.innerText.trim() || "",
          status: document.querySelector(".settings-save-status")?.innerText.trim() || "",
          buttons: controls("button"),
          options: controls('[role="option"]'),
          field,
        };
        window.webkit.messageHandlers.probe.postMessage(JSON.stringify(state));
      }

      document.addEventListener("input", report, true);
      // A periodic read also observes CSS transitions and native rotation after their final layout.
      setInterval(report, 250);
      report();
    })();
    """#
}
