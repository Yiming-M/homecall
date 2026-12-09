import Foundation

/// What HomeCall Host knows about Tailscale on this Mac. Read-only, except `enableServe`.
enum TailscaleState: Equatable {
  case checking
  case notInstalled
  /// Installed, but not logged in or not connected (`BackendState` other than Running).
  case notConnected
  /// Connected; `serve` says what Tailscale Serve does with `https://<dnsName>:<httpsPort>`.
  case connected(dnsName: String, serve: Serve)

  enum Serve: Equatable {
    /// Sends it to this server.
    case ours
    /// Not set up: one click sets it up.
    case none
    /// Already used for something else (another server, another app). HomeCall Host never changes that.
    case other
  }

  var httpsURL: (Int) -> String? {
    { port in if case .connected(let name, .ours) = self { "https://\(name):\(port)" } else { nil } }
  }
}

enum Tailscale {
  static let candidates = ["/Applications/Tailscale.app/Contents/MacOS/Tailscale", "/opt/homebrew/bin/tailscale", "/usr/local/bin/tailscale"]
  static var cli: String? { candidates.first { FileManager.default.isExecutableFile(atPath: $0) } }

  static func check(httpsPort: Int, localPort: Int) async -> TailscaleState {
    guard let cli else { return .notInstalled }
    guard let status = try? await run(cli, ["status", "--json"]).json,
      status["BackendState"] as? String == "Running",
      let me = status["Self"] as? [String: Any],
      let dns = (me["DNSName"] as? String)?.trimmingCharacters(in: CharacterSet(charactersIn: ".")), !dns.isEmpty
    else { return .notConnected }
    guard let serve = try? await run(cli, ["serve", "status", "--json"]) else { return .notConnected }
    return .connected(dnsName: dns, serve: serveState(serve.json ?? [:], dnsName: dns, httpsPort: httpsPort, localPort: localPort))
  }

  /// `tailscale serve status --json` (an empty config prints nothing): what does `https://<dns>:<httpsPort>/` do?
  static func serveState(_ serve: [String: Any], dnsName: String, httpsPort: Int, localPort: Int) -> TailscaleState.Serve {
    guard let tcp = serve["TCP"] as? [String: Any], tcp[String(httpsPort)] != nil else { return .none }
    guard let web = serve["Web"] as? [String: Any], let site = web["\(dnsName):\(httpsPort)"] as? [String: Any],
      let handlers = site["Handlers"] as? [String: Any], let root = handlers["/"] as? [String: Any], let proxy = root["Proxy"] as? String
    else { return .other }
    let ours = ["http://127.0.0.1:\(localPort)", "http://localhost:\(localPort)", "127.0.0.1:\(localPort)"]
    return ours.contains(proxy.trimmingCharacters(in: CharacterSet(charactersIn: "/"))) ? .ours : .other
  }

  /// One-click setup: `tailscale serve --bg --https=<httpsPort> http://127.0.0.1:<localPort>` (tailnet only, no Funnel).
  /// Checks again first, and never replaces a Serve address that is used for something else.
  static func enableServe(httpsPort: Int, localPort: Int) async throws {
    guard let cli else { throw HostError("Tailscale isn’t installed") }
    guard case .connected(_, .none) = await check(httpsPort: httpsPort, localPort: localPort) else { return }
    let r = try await run(cli, ["serve", "--bg", "--https=\(httpsPort)", "http://127.0.0.1:\(localPort)"])
    if r.status != 0 { throw HostError(r.output.trimmingCharacters(in: .whitespacesAndNewlines)) }
  }

  struct Result {
    let status: Int32
    let output: String
    var json: [String: Any]? { (try? JSONSerialization.jsonObject(with: Data(output.utf8))) as? [String: Any] }
  }

  static func run(_ path: String, _ args: [String]) async throws -> Result {
    try await withCheckedThrowingContinuation { cont in
      let p = Process()
      p.executableURL = URL(fileURLWithPath: path)
      p.arguments = args
      var env = ProcessInfo.processInfo.environment
      env["TAILSCALE_BE_CLI"] = "1" // Tailscale.app only acts as a CLI with a TERM or this set
      p.environment = env
      let pipe = Pipe()
      p.standardOutput = pipe
      p.standardError = pipe
      do { try p.run() } catch { return cont.resume(throwing: error) }
      // Read until EOF before waiting: `status --json` lists every peer and can outgrow the pipe buffer.
      DispatchQueue.global().async {
        let data = pipe.fileHandleForReading.readDataToEndOfFile()
        p.waitUntilExit()
        cont.resume(returning: Result(status: p.terminationStatus, output: String(decoding: data, as: UTF8.self)))
      }
    }
  }
}
