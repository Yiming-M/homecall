import AppKit
import SwiftUI

@main
struct HomeCallHostApp: App {
  @NSApplicationDelegateAdaptor(AppDelegate.self) private var delegate

  var body: some Scene {
    MenuBarExtra {
      MenuView(model: delegate.model, windows: delegate.windows)
    } label: {
      MenuBarIcon(model: delegate.model)
    }
    .menuBarExtraStyle(.window)
  }
}

private struct MenuBarIcon: View {
  let model: HostModel
  var body: some View {
    let symbol =
      switch model.serverState {
      case .running: model.status?.activeCall != nil ? "phone.fill" : "house.fill"
      case .starting: "house"
      case .stopped, .failed, .portBusy: "house.slash"
      }
    Image(systemName: symbol)
  }
}

@MainActor
final class AppDelegate: NSObject, NSApplicationDelegate {
  let model = HostModel()
  lazy var windows = Windows(model: model)

  func applicationDidFinishLaunching(_ notification: Notification) {
    model.launch()
  }

  /// Opening the app again (Finder, Spotlight, `open`) shows the receiver window.
  func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
    model.receiver.show()
    return false
  }

  /// Quitting stops the server (SIGTERM: it ends calls, releases keep-awake and stops TURN) before the app exits.
  func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
    Task {
      await model.stopForQuit()
      sender.reply(toApplicationShouldTerminate: true)
    }
    return .terminateLater
  }
}

/// The pairing and settings windows (AppKit windows hosting SwiftUI, so the menu bar panel can open them).
@MainActor
final class Windows {
  private let model: HostModel
  private var open: [String: NSWindow] = [:]

  init(model: HostModel) { self.model = model }

  func showPairing() {
    show("pair", title: L("host.pair.title"), PairingView(model: model))
    Task { await model.newPairingCode() }
  }

  func showSettings() { show("settings", title: L("host.settings.title"), HostSettingsView(model: model)) }

  private func show(_ id: String, title: String, _ view: some View) {
    let window =
      open[id]
      ?? {
        let content = NSHostingController(rootView: view)
        let w = NSWindow(contentViewController: content)
        w.title = title
        w.styleMask = [.titled, .closable]
        w.isReleasedWhenClosed = false
        // SwiftUI sizes the window only once it is shown; size it now so center() centres the real window.
        w.setContentSize(content.view.fittingSize)
        w.center()
        open[id] = w
        return w
      }()
    // The menu bar panel (the key window while its buttons are clicked) floats above other windows and would cover
    // this one: close it.
    if let panel = NSApp.keyWindow, panel !== window { panel.close() }
    NSApp.activate(ignoringOtherApps: true)
    window.makeKeyAndOrderFront(nil)
  }
}
