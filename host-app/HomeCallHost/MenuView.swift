import AppKit
import CoreImage.CIFilterBuiltins
import SwiftUI

/// The menu bar panel: server state, address, devices, the current call, and the actions.
struct MenuView: View {
  let model: HostModel
  let windows: Windows

  var body: some View {
    VStack(alignment: .leading, spacing: 10) {
      header
      Divider()
      tailscaleSection
      if model.serverState == .running, let st = model.status { statusSection(st) }
      if model.micStatus != .authorized {
        Notice(text: L("host.mic.needed"), button: L("host.mic.allow")) { model.allowMicrophone() }
      }
      if let err = model.actionError { Text(err).font(.caption).foregroundStyle(.red) }
      Divider()
      VStack(alignment: .leading, spacing: 2) {
        MenuButton(L("host.showReceiver"), "macwindow") { model.receiver.show() }.disabled(model.serverState != .running)
        MenuButton(L("host.pairDevice"), "qrcode") { windows.showPairing() }.disabled(model.serverState != .running)
        MenuButton(L("host.settings"), "gearshape") { windows.showSettings() }.disabled(model.serverState != .running)
        MenuButton(L("host.openWeb"), "safari") { model.openWebApp() }.disabled(model.serverState != .running)
        MenuButton(L("host.openLogs"), "doc.text") { model.openLogs() }
      }
      Divider()
      MenuButton(L("host.quit"), "power") { model.quit() }
    }
    .padding(14)
    .frame(width: 320)
  }

  private var header: some View {
    HStack(alignment: .top) {
      VStack(alignment: .leading, spacing: 3) {
        Text(model.hostName).font(.headline)
        HStack(spacing: 6) {
          Circle().fill(stateColor).frame(width: 8, height: 8)
          Text(stateText).font(.subheadline).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
        }
        Text(L("host.version", ["version": model.status?.home.backend.version ?? "—", "app": model.appVersion]))
          .font(.caption).foregroundStyle(.tertiary)
      }
      Spacer()
      switch model.serverState {
      case .running, .starting: Button(L("host.stop")) { Task { await model.stop() } }
      case .stopped, .failed, .portBusy: Button(L("host.start")) { model.start() }
      }
    }
  }

  private var stateColor: Color {
    switch model.serverState {
    case .running: .green
    case .starting: .yellow
    case .stopped: .secondary
    case .failed, .portBusy: .red
    }
  }

  private var stateText: String {
    switch model.serverState {
    case .running: L("host.running")
    case .starting: L("host.starting")
    case .stopped: L("host.stopped")
    case .failed(let e): L("host.failed", ["error": e])
    case .portBusy: L("host.portBusy", ["port": String(model.settings?.port ?? 0)])
    }
  }

  @ViewBuilder private var tailscaleSection: some View {
    switch model.tailscale {
    case .checking:
      Label(L("host.ts.checking"), systemImage: "network").font(.callout).foregroundStyle(.secondary)
    case .notInstalled:
      Notice(text: L("host.ts.missing"), button: L("host.ts.download")) { NSWorkspace.shared.open(URL(string: "https://tailscale.com/download/mac")!) }
    case .notConnected:
      Notice(text: L("host.ts.loggedOut"), button: L("host.ts.open")) { NSWorkspace.shared.open(URL(fileURLWithPath: "/Applications/Tailscale.app")) }
    case .connected(_, .other):
      Label(L("host.ts.portTaken", ["port": String(model.settings?.httpsPort ?? 0)]), systemImage: "exclamationmark.triangle")
        .font(.callout).fixedSize(horizontal: false, vertical: true)
    case .connected(_, .none):
      VStack(alignment: .leading, spacing: 6) {
        Notice(text: L("host.ts.notServed", ["port": String(model.settings?.httpsPort ?? 0)]), button: model.settingUpServe ? L("host.ts.settingUp") : L("host.ts.setUp")) {
          Task { await model.setUpServe() }
        }
        .disabled(model.settingUpServe)
        if let e = model.serveError { Text(L("host.ts.failed", ["error": e])).font(.caption).foregroundStyle(.red) }
      }
    case .connected(_, .ours):
      if let url = model.httpsURL {
        HStack {
          Image(systemName: "lock.fill").foregroundStyle(.secondary)
          Text(url).font(.callout).textSelection(.enabled).lineLimit(1).truncationMode(.middle)
          Spacer()
          Button {
            NSPasteboard.general.clearContents()
            NSPasteboard.general.setString(url, forType: .string)
          } label: { Image(systemName: "doc.on.doc") }
          .buttonStyle(.borderless).help(L("host.copy"))
        }
      }
    }
  }

  private func statusSection(_ st: AdminStatus) -> some View {
    VStack(alignment: .leading, spacing: 6) {
      let d = st.devices
      Label(d.total == 0 ? L("host.noDevices") : L("host.devicesOnline", ["online": String(d.online), "total": String(d.total)]), systemImage: "iphone")
      Label(callText(st), systemImage: st.activeCall == nil ? "phone" : "phone.fill")
      Label(st.home.receiver.connected && st.home.receiver.activated ? L("host.receiverReady") : L("host.receiverWaiting"), systemImage: "speaker.wave.2")
    }
    .font(.callout)
  }

  private func callText(_ st: AdminStatus) -> String {
    guard let c = st.activeCall else { return L("host.callNone") }
    let p = ["caller": c.callerName, "callee": c.calleeName]
    if c.mode == "intercom" { return L("host.callIntercom", p) }
    return c.phase == "ringing" ? L("host.callRinging", p) : L("host.callActive", p)
  }
}

private struct MenuButton: View {
  let title: String
  let symbol: String
  let action: () -> Void
  @Environment(\.isEnabled) private var isEnabled
  @State private var hovering = false
  init(_ title: String, _ symbol: String, action: @escaping () -> Void) {
    self.title = title
    self.symbol = symbol
    self.action = action
  }
  /// Drawn like a menu item: primary colour, dimmed only when disabled, highlighted under the pointer. (The borderless
  /// button style drew every item dimmed, so enabled items looked disabled.)
  var body: some View {
    Button(action: action) {
      Label(title, systemImage: symbol)
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.vertical, 3)
        .padding(.horizontal, 6)
        .contentShape(Rectangle())
    }
    .buttonStyle(.plain)
    .foregroundStyle(isEnabled ? .primary : .tertiary)
    .background(hovering && isEnabled ? Color.primary.opacity(0.1) : .clear, in: RoundedRectangle(cornerRadius: 5))
    .onHover { hovering = $0 }
    .padding(.horizontal, -6)
  }
}

private struct Notice: View {
  let text: String
  let button: String
  let action: () -> Void
  var body: some View {
    VStack(alignment: .leading, spacing: 6) {
      Label(text, systemImage: "exclamationmark.triangle").font(.callout).fixedSize(horizontal: false, vertical: true)
      Button(button, action: action).controlSize(.small)
    }
  }
}

// MARK: - pairing

struct PairingView: View {
  let model: HostModel

  var body: some View {
    VStack(spacing: 14) {
      if let p = model.pairing {
        if let link = p.link, let qr = qrImage(link) {
          Image(nsImage: qr).interpolation(.none).resizable().frame(width: 220, height: 220)
        }
        Text(p.code).font(.system(size: 34, weight: .semibold, design: .monospaced)).textSelection(.enabled)
        Text(L("host.pair.expires", ["time": p.expiresAt.formatted(date: .omitted, time: .shortened)])).font(.callout).foregroundStyle(.secondary)
        if let url = model.deviceURL {
          Text(L("host.pair.hint", ["url": url])).font(.callout).multilineTextAlignment(.center).fixedSize(horizontal: false, vertical: true)
        } else {
          Text(L("host.pair.noUrl")).font(.callout).foregroundStyle(.orange).multilineTextAlignment(.center).fixedSize(horizontal: false, vertical: true)
        }
      } else if let e = model.actionError {
        Text(e).foregroundStyle(.red)
      } else {
        ProgressView()
      }
      Button(L("host.pair.new")) { Task { await model.newPairingCode() } }
    }
    .padding(24)
    .frame(width: 360)
  }

  private func qrImage(_ text: String) -> NSImage? {
    let f = CIFilter.qrCodeGenerator()
    f.message = Data(text.utf8)
    f.correctionLevel = "M"
    guard let out = f.outputImage?.transformed(by: CGAffineTransform(scaleX: 8, y: 8)),
      let cg = CIContext().createCGImage(out, from: out.extent)
    else { return nil }
    return NSImage(cgImage: cg, size: NSSize(width: out.extent.width, height: out.extent.height))
  }
}

// MARK: - settings

struct HostSettingsView: View {
  let model: HostModel
  @State private var name = ""
  @State private var loaded = false

  var body: some View {
    let home = model.hostName
    Form {
      Section {
        TextField(L("hm.name"), text: $name, prompt: Text(L("home.generic")))
          .onSubmit { Task { await model.rename(name) } }
        Text(L("hm.nameHint", ["default": L("home.generic")])).font(.caption).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
        HStack {
          Spacer()
          Button(L("hm.nameSave")) { Task { await model.rename(name) } }
            .disabled(name.trimmingCharacters(in: .whitespaces) == (model.status?.home.settings.hostName ?? ""))
        }
      }
      Section {
        Toggle(
          L("hm.keepAwake", ["home": home]),
          isOn: Binding(get: { model.status?.home.settings.keepAwake ?? true }, set: { on in Task { await model.setKeepAwake(on) } }))
        Text(L("hm.keepAwakeDetail")).font(.caption).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
      }
      Section {
        Toggle(L("host.settings.login"), isOn: Binding(get: { model.opensAtLogin }, set: { model.setOpensAtLogin($0) }))
        Text(model.loginItemNeedsApproval ? L("host.settings.loginApproval") : L("host.settings.loginDetail"))
          .font(.caption).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
      }
      if let e = model.actionError { Text(e).foregroundStyle(.red) }
    }
    .formStyle(.grouped)
    .frame(width: 420)
    // A grouped Form scrolls, so its minimum height is 0 and the window it is hosted in shrank to its title bar.
    .fixedSize(horizontal: false, vertical: true)
    .onAppear {
      guard !loaded else { return }
      loaded = true
      name = model.status?.home.settings.hostName ?? ""
    }
  }
}
