import AVFoundation
import AppKit
import Observation
import ServiceManagement

/// The subset of `GET /api/admin/status` the menu shows (shared/protocol.ts: HomeState, CallInfo, DirectoryEntry).
struct AdminStatus: Decodable {
  struct Home: Decodable {
    struct Backend: Decodable { let version: String }
    struct Receiver: Decodable { let connected: Bool; let activated: Bool }
    struct Settings: Decodable { let hostName: String; let keepAwake: Bool }
    struct Power: Decodable { let assertion: String?; let laptop: Bool? }
    let backend: Backend
    let receiver: Receiver
    let settings: Settings
    let power: Power?
  }
  struct Call: Decodable {
    let id: String
    let mode: String
    let phase: String
    let callerId: String
    let callerName: String
    let calleeId: String
    let calleeName: String
  }
  struct Entry: Decodable { let id: String; let name: String; let kind: String; let status: String }
  let home: Home
  let call: Call?
  let directory: [Entry]

  /// The call that is still going on (the server also keeps the last ended one).
  var activeCall: Call? { call.flatMap { ["ended", "failed"].contains($0.phase) ? nil : $0 } }
  /// Paired devices other than the host Mac's receiver, and how many of them are connected now.
  var devices: (online: Int, total: Int) {
    let others = directory.filter { $0.kind != "home" }
    return (others.filter { $0.status != "offline" }.count, others.count)
  }
}

struct PairingCode: Equatable {
  let code: String
  let expiresAt: Date
  /// `homecall://pair?server=<https url>&code=<code>` (the HomeCall app opens it); nil without an HTTPS address.
  let link: String?
}

@MainActor @Observable
final class HostModel {
  enum ServerState: Equatable { case stopped, starting, running, failed(String), portBusy }

  private(set) var serverState: ServerState = .stopped
  private(set) var status: AdminStatus?
  private(set) var tailscale: TailscaleState = .checking
  private(set) var settings: ServerSettings?
  private(set) var pairing: PairingCode?
  private(set) var serveError: String?
  private(set) var settingUpServe = false
  var actionError: String?

  let paths = HostPaths.current()
  @ObservationIgnored private let server = ServerProcess()
  @ObservationIgnored private var pollTask: Task<Void, Never>?
  @ObservationIgnored private var tailscaleTask: Task<Void, Never>?
  @ObservationIgnored private var ringingCallShown: String?
  @ObservationIgnored let receiver = ReceiverWindow()

  var appVersion: String { Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "?" }
  var httpsURL: String? { settings.flatMap { tailscale.httpsURL($0.httpsPort) } }
  /// The address devices use: the Tailscale Serve address, else HOMECALL_PUBLIC_URL from the env file.
  var deviceURL: String? { httpsURL ?? settings?.publicUrl }
  var hostName: String { status.map { $0.home.settings.hostName.isEmpty ? L("home.generic") : $0.home.settings.hostName } ?? L("home.generic") }

  func launch() {
    server.onChange = { [weak self] in self?.processChanged() }
    server.onRestart = { [weak self] in self?.start() }
    receiver.onReload = { [weak self] in await self?.receiverURL() }
    start()
    pollTask = Task { [weak self] in
      while !Task.isCancelled {
        await self?.poll()
        try? await Task.sleep(for: .seconds(2))
      }
    }
    tailscaleTask = Task { [weak self] in
      while !Task.isCancelled {
        await self?.checkTailscale()
        try? await Task.sleep(for: .seconds(15))
      }
    }
  }

  // MARK: server

  func start() {
    do {
      try paths.prepare()
      let s = try ServerSettings.load(paths)
      settings = s
      serverState = .starting
      Task {
        // Never start a second server on a port that already answers (e.g. a LaunchAgent install of HomeCall).
        // The exception is this app's own server left running when the app was killed: stop it and start again.
        if !server.isRunning, await health(s) != nil {
          guard await server.stopOrphan(port: s.port), await health(s) == nil else {
            serverState = .portBusy
            return
          }
        }
        do { try server.start(paths: paths, settings: s) } catch { serverState = .failed(error.localizedDescription) }
      }
    } catch {
      serverState = .failed(error.localizedDescription)
    }
  }

  func stop() async {
    await server.stop()
    receiver.unload()
    serverState = .stopped
    status = nil
  }

  private func processChanged() {
    if !server.isRunning, serverState != .stopped, serverState != .portBusy {
      serverState = server.lastExit.map { .failed($0) } ?? .stopped
      status = nil
    }
  }

  private func health(_ s: ServerSettings) async -> String? {
    var req = URLRequest(url: s.base.appendingPathComponent("api/health"))
    req.timeoutInterval = 2
    guard let (data, res) = try? await URLSession.shared.data(for: req), (res as? HTTPURLResponse)?.statusCode == 200,
      let j = try? JSONSerialization.jsonObject(with: data) as? [String: Any], j["app"] as? String == "HomeCall"
    else { return nil }
    return j["version"] as? String
  }

  private func poll() async {
    micStatus = AVCaptureDevice.authorizationStatus(for: .audio)
    receiver.setPermissions(["microphone": Self.webPermission(micStatus), "camera": Self.webPermission(AVCaptureDevice.authorizationStatus(for: .video))])
    guard let s = settings, server.isRunning else { return }
    guard await health(s) != nil else { return }
    if serverState != .running {
      serverState = .running
      if let url = await receiverURL() { receiver.load(url) }
    }
    if let st: AdminStatus = try? await admin("GET", "api/admin/status") {
      status = st
      bringReceiverForward(st)
    }
  }

  /// A call ringing the host Mac brings the receiver window to the front, like Chrome's receiver page did.
  private func bringReceiverForward(_ st: AdminStatus) {
    guard let call = st.activeCall, call.calleeId == "home", call.phase == "ringing", call.mode != "intercom" else { return }
    guard ringingCallShown != call.id else { return }
    ringingCallShown = call.id
    receiver.show()
  }

  // MARK: admin API (local only; the key lives in the data directory, owner-only)

  private func adminKey() throws -> String {
    guard let s = settings else { throw HostError("Not started") }
    let key = try String(contentsOf: s.dataDir.appendingPathComponent("admin.key"), encoding: .utf8)
    return key.trimmingCharacters(in: .whitespacesAndNewlines)
  }

  private func admin<T: Decodable>(_ method: String, _ path: String, body: [String: Any]? = nil) async throws -> T {
    guard let s = settings else { throw HostError("Not started") }
    var req = URLRequest(url: s.base.appendingPathComponent(path))
    req.httpMethod = method
    req.timeoutInterval = 5
    req.setValue(try adminKey(), forHTTPHeaderField: "x-homecall-admin")
    req.setValue("application/json", forHTTPHeaderField: "Content-Type")
    if let body { req.httpBody = try JSONSerialization.data(withJSONObject: body) }
    let (data, res) = try await URLSession.shared.data(for: req)
    guard let http = res as? HTTPURLResponse, http.statusCode == 200 else {
      let msg = (try? JSONSerialization.jsonObject(with: data) as? [String: Any])?["message"] as? String
      throw HostError(msg ?? "HTTP \((res as? HTTPURLResponse)?.statusCode ?? 0)")
    }
    return try JSONDecoder().decode(T.self, from: data)
  }

  private struct Code: Decodable { let code: String; let expiresAt: Double }
  private struct SettingsReply: Decodable { let hostName: String; let keepAwake: Bool }

  /// The receiver page with a one-time `home` pairing code; a page that is already paired ignores the code.
  private func receiverURL() async -> URL? {
    guard let s = settings, let c: Code = try? await admin("POST", "api/admin/pair", body: ["role": "home"]) else { return nil }
    return URL(string: "\(s.base.absoluteString)/home#pair=\(c.code)")
  }

  /// A one-time code for a new device (same rules as `scripts/homecall pair`: 8 characters, single use, 10 minutes).
  func newPairingCode() async {
    do {
      let c: Code = try await admin("POST", "api/admin/pair", body: ["role": "caller"])
      var link: String?
      if let url = deviceURL, var comps = URLComponents(string: "homecall://pair") {
        comps.queryItems = [URLQueryItem(name: "server", value: url), URLQueryItem(name: "code", value: c.code)]
        // URLComponents leaves ":" and "/" unescaped in query values; escape them so the server URL is one value.
        comps.percentEncodedQuery = comps.percentEncodedQuery?.replacingOccurrences(of: ":", with: "%3A").replacingOccurrences(of: "/", with: "%2F")
        link = comps.string
      }
      pairing = PairingCode(code: c.code, expiresAt: Date(timeIntervalSince1970: c.expiresAt / 1000), link: link)
      actionError = nil
    } catch {
      actionError = error.localizedDescription
    }
  }

  func rename(_ name: String) async {
    await patchSettings(["hostName": name.trimmingCharacters(in: .whitespacesAndNewlines)])
  }

  func setKeepAwake(_ on: Bool) async {
    await patchSettings(["keepAwake": on])
  }

  private func patchSettings(_ patch: [String: Any]) async {
    do {
      let _: SettingsReply = try await admin("PATCH", "api/admin/settings", body: patch)
      actionError = nil
      await poll()
    } catch {
      actionError = error.localizedDescription
    }
  }

  // MARK: Tailscale

  func checkTailscale() async {
    guard let s = settings else { return }
    tailscale = await Tailscale.check(httpsPort: s.httpsPort, localPort: s.port)
  }

  func setUpServe() async {
    guard let s = settings else { return }
    settingUpServe = true
    defer { settingUpServe = false }
    do {
      try await Tailscale.enableServe(httpsPort: s.httpsPort, localPort: s.port)
      serveError = nil
    } catch {
      serveError = error.localizedDescription
    }
    await checkTailscale()
  }

  // MARK: microphone

  /// macOS asks once whether HomeCall Host may use the microphone (answering and talking back). The receiver page's
  /// own request can't show that prompt while the app is in the background, so the menu asks for it.
  private(set) var micStatus = AVCaptureDevice.authorizationStatus(for: .audio)

  /// macOS's answer for HomeCall Host as a web permission state, for the receiver page.
  private static func webPermission(_ s: AVAuthorizationStatus) -> String {
    switch s {
    case .authorized: "granted"
    case .denied, .restricted: "denied"
    case .notDetermined: "prompt"
    @unknown default: "prompt"
    }
  }

  func allowMicrophone() {
    guard micStatus == .notDetermined else {
      NSWorkspace.shared.open(URL(string: "x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone")!)
      return
    }
    NSApp.activate()
    AVCaptureDevice.requestAccess(for: .audio) { [weak self] _ in
      Task { @MainActor in
        guard let self else { return }
        self.micStatus = AVCaptureDevice.authorizationStatus(for: .audio)
        // Reload so "Activate receiver" runs again with the microphone allowed.
        if self.serverState == .running, let url = await self.receiverURL() { self.receiver.load(url) }
      }
    }
  }

  // MARK: login item

  private(set) var loginStatus = SMAppService.mainApp.status
  var opensAtLogin: Bool { loginStatus == .enabled }
  var loginItemNeedsApproval: Bool { loginStatus == .requiresApproval }

  /// Open at login (SMAppService: a login item macOS lists under System Settings › General › Login Items).
  func setOpensAtLogin(_ on: Bool) {
    do {
      if on { try SMAppService.mainApp.register() } else { try SMAppService.mainApp.unregister() }
      actionError = nil
    } catch {
      actionError = error.localizedDescription
    }
    loginStatus = SMAppService.mainApp.status
  }

  // MARK: shortcuts

  func openLogs() { NSWorkspace.shared.open(paths.logFile) }

  /// The web app (Device Settings, paired devices, the host Mac's audio) at the HTTPS address, else locally.
  func openWebApp() {
    guard let s = settings, let url = URL(string: deviceURL ?? s.base.absoluteString) else { return }
    NSWorkspace.shared.open(url)
  }

  func quit() {
    Task {
      await stop()
      NSApp.terminate(nil)
    }
  }

  func stopForQuit() async { await stop() }
}
