import AppKit
import WebKit

/// The /home receiver page in a WKWebView, so no browser tab is needed. The window exists from launch and closing
/// it only hides it: the page stays connected, answers calls and plays Voice Intercom while hidden.
@MainActor
final class ReceiverWindow: NSObject, WKUIDelegate, WKNavigationDelegate, NSWindowDelegate {
  private let window: NSWindow
  private let webView: WKWebView
  private var loadedBase: String?
  private var permissions: [String: String] = [:]
  /// Gives a fresh receiver URL (with a one-time pairing code) after the web content process died.
  var onReload: (() async -> URL?)?

  override init() {
    let config = WKWebViewConfiguration()
    // Ringtone, the caller's audio and Voice Intercom play without a click, like Chrome after "Activate receiver".
    config.mediaTypesRequiringUserActionForPlayback = []
    config.websiteDataStore = .default() // keeps the receiver's device token (localStorage) across launches
    Self.keepRunningWhileHidden(config.preferences)
    webView = WKWebView(frame: NSRect(x: 0, y: 0, width: 960, height: 680), configuration: config)
    webView.allowsBackForwardNavigationGestures = false
    window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 960, height: 680), styleMask: [.titled, .closable, .miniaturizable, .resizable], backing: .buffered, defer: false)
    super.init()
    webView.uiDelegate = self
    webView.navigationDelegate = self
    window.title = L("rx.title")
    window.contentView = webView
    window.isReleasedWhenClosed = false
    window.delegate = self
    window.setFrameAutosaveName("HomeCallReceiver")
    if !window.setFrameUsingName("HomeCallReceiver") { window.center() }
  }

  /// WebKit suspends the web content process of a hidden view a few seconds after it goes idle (RunningBoard
  /// throttling). The receiver page then handles nothing until its window is shown: a Voice Intercom, which never brings
  /// the window forward, rings the chime but never connects. WebKit's feature flag for that throttling (SPI, the one
  /// Safari's Feature Flags menu shows) is turned off for this view only.
  private static func keepRunningWhileHidden(_ preferences: WKPreferences) {
    let key = "BackgroundWebContentRunningBoardThrottlingEnabled"
    let setEnabled = Selector(("_setEnabled:forFeature:"))
    let features = (WKPreferences.self as AnyObject).perform(Selector(("_features")))?.takeUnretainedValue() as? [NSObject] ?? []
    guard let feature = features.first(where: { $0.value(forKey: "key") as? String == key }), preferences.responds(to: setEnabled) else {
      NSLog("HomeCall Host: WebKit has no feature %@; the hidden receiver page may be suspended and miss Voice Intercom", key)
      return
    }
    typealias SetEnabled = @convention(c) (AnyObject, Selector, Bool, AnyObject) -> Void
    unsafeBitCast(preferences.method(for: setEnabled), to: SetEnabled.self)(preferences, setEnabled, false, feature)
  }

  func load(_ url: URL) {
    loadedBase = url.absoluteString.components(separatedBy: "#").first
    webView.load(URLRequest(url: url))
  }

  func unload() {
    loadedBase = nil
    webView.loadHTMLString("", baseURL: nil)
  }

  func show() {
    NSApp.activate(ignoringOtherApps: true)
    window.makeKeyAndOrderFront(nil)
  }

  /// macOS's microphone and camera permission for HomeCall Host as web permission states (granted, denied, prompt),
  /// which the page reads as `window.homecallHost.permissions`. The app grants the page's requests itself (below), so
  /// macOS's answer is the page's real state. WebKit's own permission query says "prompt" until a capture succeeds
  /// while this window is visible: requests from a hidden page wait until it is shown.
  func setPermissions(_ p: [String: String]) {
    guard p != permissions else { return }
    permissions = p
    let js = "window.homecallHost = \(String(decoding: try! JSONSerialization.data(withJSONObject: ["permissions": p]), as: UTF8.self));"
    let scripts = webView.configuration.userContentController
    scripts.removeAllUserScripts()
    scripts.addUserScript(WKUserScript(source: js, injectionTime: .atDocumentStart, forMainFrameOnly: true))
    webView.evaluateJavaScript(js + " window.dispatchEvent(new Event('homecallhost')); 0")
  }

  // MARK: WKUIDelegate

  /// Microphone and camera for the local receiver page only (macOS still asks once for HomeCall Host).
  func webView(_ webView: WKWebView, requestMediaCapturePermissionFor origin: WKSecurityOrigin, initiatedByFrame frame: WKFrameInfo, type: WKMediaCaptureType, decisionHandler: @escaping (WKPermissionDecision) -> Void) {
    decisionHandler(["127.0.0.1", "localhost"].contains(origin.host) ? .grant : .deny)
  }

  // MARK: WKNavigationDelegate

  /// "Activate receiver" needs a click in a browser. Here the app clicks it once the page is up: script run by
  /// the app counts as a user gesture, so audio unlocks and the microphone permission is asked for.
  func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
    Task { [weak self] in
      for _ in 0..<30 {
        try? await Task.sleep(for: .seconds(1))
        guard let self, self.loadedBase != nil else { return }
        let r = try? await self.webView.evaluateJavaScript("(() => { const b = document.getElementById('rx-activate'); if (!b) return 'none'; if (!b.disabled) b.click(); return 'clicked'; })()")
        if r as? String == "clicked" { return }
      }
    }
  }

  /// Links out of the receiver (e.g. help) open in the default browser.
  func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction, decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
    if let url = action.request.url, let base = loadedBase, action.navigationType == .linkActivated, !url.absoluteString.hasPrefix(base) {
      NSWorkspace.shared.open(url)
      return decisionHandler(.cancel)
    }
    decisionHandler(.allow)
  }

  func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
    Task { [weak self] in
      if let url = await self?.onReload?() { self?.load(url) }
    }
  }

  // MARK: NSWindowDelegate

  func windowShouldClose(_ sender: NSWindow) -> Bool {
    window.orderOut(nil)
    return false
  }
}
