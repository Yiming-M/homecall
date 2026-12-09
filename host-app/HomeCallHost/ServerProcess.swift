import Foundation

/// Where HomeCall Host keeps its files, and the few settings of the server it needs to know.
///
/// The server reads its settings from an env file (`KEY=VALUE` lines, `HOMECALL_ENV_FILE`). By default that is
/// `~/Library/Application Support/HomeCall Host/homecall.env`, created on first launch with the data directory and
/// a fresh TURN secret. `defaults write com.example.homecall.host EnvFile <path>` points the app at another
/// installation's env file instead (the staging test does this).
struct HostPaths {
  let support: URL
  let envFile: URL
  let logFile: URL

  static func current() -> HostPaths {
    let fm = FileManager.default
    let support = fm.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0].appendingPathComponent("HomeCall Host", isDirectory: true)
    let logs = fm.urls(for: .libraryDirectory, in: .userDomainMask)[0].appendingPathComponent("Logs/HomeCall Host", isDirectory: true)
    let custom = UserDefaults.standard.string(forKey: "EnvFile").map { URL(fileURLWithPath: ($0 as NSString).expandingTildeInPath) }
    return HostPaths(support: support, envFile: custom ?? support.appendingPathComponent("homecall.env"), logFile: logs.appendingPathComponent("homecall.log"))
  }

  /// Creates the default env file once (owner-only permissions). A custom env file is never written to.
  func prepare() throws {
    let fm = FileManager.default
    try fm.createDirectory(at: support, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
    try fm.createDirectory(at: logFile.deletingLastPathComponent(), withIntermediateDirectories: true)
    guard UserDefaults.standard.string(forKey: "EnvFile") == nil, !fm.fileExists(atPath: envFile.path) else { return }
    var bytes = [UInt8](repeating: 0, count: 24)
    guard SecRandomCopyBytes(kSecRandomDefault, bytes.count, &bytes) == errSecSuccess else { throw HostError("No random bytes for the TURN secret") }
    let text = """
      # HomeCall Host settings (read by the HomeCall server). Keep private.
      HOMECALL_DATA_DIR=\(support.appendingPathComponent("data").path)
      HOMECALL_PORT=47800
      HOMECALL_HTTPS_PORT=7443
      HOMECALL_TURN_SECRET=\(bytes.map { String(format: "%02x", $0) }.joined())
      # The receiver lives in HomeCall Host, so the server never opens a browser window for it.
      HOMECALL_AUTO_OPEN_RECEIVER=0
      HOMECALL_OPEN_RECEIVER_ON_START=0

      """
    guard fm.createFile(atPath: envFile.path, contents: Data(text.utf8), attributes: [.posixPermissions: 0o600]) else {
      throw HostError("Can’t write \(envFile.path)")
    }
  }
}

/// The non-secret settings the app needs from the env file. Secrets in the file are never read.
struct ServerSettings: Equatable {
  var port = 47800
  var httpsPort = 7443
  var dataDir: URL
  var publicUrl: String?

  static let keys: Set<String> = ["HOMECALL_PORT", "HOMECALL_HTTPS_PORT", "HOMECALL_DATA_DIR", "HOMECALL_PUBLIC_URL"]

  static func load(_ paths: HostPaths) throws -> ServerSettings {
    var s = ServerSettings(dataDir: paths.support.appendingPathComponent("data"))
    let text = try String(contentsOf: paths.envFile, encoding: .utf8)
    var httpsPortSet = false
    for raw in text.split(separator: "\n") {
      let line = raw.trimmingCharacters(in: .whitespaces)
      guard !line.hasPrefix("#"), let eq = line.firstIndex(of: "=") else { continue }
      let key = line[..<eq].trimmingCharacters(in: .whitespaces)
      guard keys.contains(key) else { continue }
      var value = line[line.index(after: eq)...].trimmingCharacters(in: .whitespaces)
      if value.count >= 2, let f = value.first, f == "\"" || f == "'", value.last == f { value = String(value.dropFirst().dropLast()) }
      switch key {
      case "HOMECALL_PORT": s.port = Int(value) ?? s.port
      case "HOMECALL_HTTPS_PORT": s.httpsPort = Int(value) ?? s.httpsPort
      case "HOMECALL_DATA_DIR": s.dataDir = URL(fileURLWithPath: (value as NSString).expandingTildeInPath)
      default: s.publicUrl = value.isEmpty ? nil : value
      }
      if key == "HOMECALL_HTTPS_PORT" { httpsPortSet = true }
    }
    // No HTTPS port given: the port of the address the env file names (an existing install's HOMECALL_PUBLIC_URL).
    if !httpsPortSet, let url = s.publicUrl.flatMap(URLComponents.init(string:)), let port = url.port { s.httpsPort = port }
    return s
  }

  var base: URL { URL(string: "http://127.0.0.1:\(port)")! }
}

struct HostError: LocalizedError {
  let message: String
  init(_ message: String) { self.message = message }
  var errorDescription: String? { message }
}

/// Runs the bundled server (`Contents/Helpers/node Contents/Resources/server/server/src/index.ts`) as a child process,
/// appends its output to the log file and restarts it when it exits unexpectedly. Quitting the app stops it.
@MainActor
final class ServerProcess {
  private var process: Process?
  private var wanted = false
  private var restartTask: Task<Void, Never>?
  private(set) var lastExit: String?
  var onChange: (() -> Void)?

  var isRunning: Bool { process?.isRunning == true }

  func start(paths: HostPaths, settings: ServerSettings) throws {
    wanted = true
    restartTask?.cancel()
    guard process == nil else { return }
    let bundle = Bundle.main.bundleURL
    let node = bundle.appendingPathComponent("Contents/Helpers/node")
    let helper = bundle.appendingPathComponent("Contents/Helpers/homecall-audio")
    let root = bundle.appendingPathComponent("Contents/Resources/server")
    guard FileManager.default.isExecutableFile(atPath: node.path) else { throw HostError("Node is missing from the app bundle") }

    if !FileManager.default.fileExists(atPath: paths.logFile.path) { FileManager.default.createFile(atPath: paths.logFile.path, contents: nil) }
    let log = try FileHandle(forWritingTo: paths.logFile)
    try log.seekToEnd()

    let p = Process()
    p.executableURL = node
    p.arguments = [root.appendingPathComponent("server/src/index.ts").path]
    p.currentDirectoryURL = root
    var env = ProcessInfo.processInfo.environment
    env["HOMECALL_ENV_FILE"] = paths.envFile.path
    env["HOMECALL_NATIVE_HELPER"] = helper.path
    env["TAILSCALE_BE_CLI"] = "1"
    env["PATH"] = "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin"
    // An env file without a data directory would otherwise put the data inside the app bundle.
    if !Self.envFileSetsDataDir(paths.envFile) { env["HOMECALL_DATA_DIR"] = settings.dataDir.path }
    p.environment = env
    p.standardOutput = log
    p.standardError = log
    p.terminationHandler = { [weak self] proc in
      let status = proc.terminationStatus
      Task { @MainActor in self?.exited(proc, status: status) }
    }
    try p.run()
    process = p
    lastExit = nil
    onChange?()
  }

  private static func envFileSetsDataDir(_ file: URL) -> Bool {
    guard let text = try? String(contentsOf: file, encoding: .utf8) else { return false }
    return text.split(separator: "\n").contains { $0.trimmingCharacters(in: .whitespaces).hasPrefix("HOMECALL_DATA_DIR=") }
  }

  private func exited(_ p: Process, status: Int32) {
    guard p === process else { return }
    process = nil
    if wanted {
      lastExit = "exit \(status)"
      // Restart after a crash, like launchd's KeepAlive (throttled to one attempt every 5 s).
      restartTask = Task { [weak self] in
        try? await Task.sleep(for: .seconds(5))
        guard let self, !Task.isCancelled, self.wanted else { return }
        self.onRestart?()
      }
    }
    onChange?()
  }

  var onRestart: (() -> Void)?

  /// A server from this app bundle that outlived its app (the app was killed or crashed) and still listens on
  /// `port`: SIGTERM it and wait until it has exited. False if the listener is anything else.
  func stopOrphan(port: Int) async -> Bool {
    let node = Bundle.main.bundleURL.appendingPathComponent("Contents/Helpers/node").resolvingSymlinksInPath().path
    let lsof = Process()
    lsof.executableURL = URL(fileURLWithPath: "/usr/sbin/lsof")
    lsof.arguments = ["-nP", "-t", "-iTCP:\(port)", "-sTCP:LISTEN"]
    let pipe = Pipe()
    lsof.standardOutput = pipe
    lsof.standardError = FileHandle.nullDevice
    guard (try? lsof.run()) != nil else { return false }
    let out = String(decoding: pipe.fileHandleForReading.readDataToEndOfFile(), as: UTF8.self)
    lsof.waitUntilExit()
    let pids = out.split(separator: "\n").compactMap { pid_t($0) }
    guard pids.count == 1, let pid = pids.first else { return false }
    var buf = [CChar](repeating: 0, count: Int(MAXPATHLEN) * 4)
    guard proc_pidpath(pid, &buf, UInt32(buf.count)) > 0, String(cString: buf) == node else { return false }
    kill(pid, SIGTERM)
    for _ in 0..<60 where kill(pid, 0) == 0 { try? await Task.sleep(for: .milliseconds(100)) }
    return kill(pid, 0) != 0
  }

  /// SIGTERM, then waits up to 6 s (the server releases the keep-awake assertion and stops TURN on SIGTERM).
  func stop() async {
    wanted = false
    restartTask?.cancel()
    guard let p = process, p.isRunning else { process = nil; return }
    // SIGTERM to node alone, as launchd does; the server then stops its helpers itself.
    kill(p.processIdentifier, SIGTERM)
    for _ in 0..<60 where p.isRunning { try? await Task.sleep(for: .milliseconds(100)) }
    if p.isRunning { kill(p.processIdentifier, SIGKILL) }
    process = nil
    onChange?()
  }
}
