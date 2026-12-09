// HomeCallAudio.swift — minimal native macOS helper for HomeCall.
//
// Reads audio/video hardware state via Core Audio + AVFoundation and performs a
// small, fixed set of audio operations. Every result is a single-line JSON object
// on stdout. Devices are addressed by their stable Core Audio UID — never by
// user-visible names — and nothing here executes shell commands.
//
// Commands:
//   list                                         one snapshot
//   watch                                        snapshot lines on every change; exits on stdin EOF
//   set-default --scope output|input|system --uid UID
//   set-volume  --uid UID --value 0..1
//   set-mute    --uid UID --muted 0|1
//   ring        --file PATH [--uid UID|default] [--gain 0..1] [--once] [--timeout SEC]
//   override    [--uid UID|default] [--volume 0..1] [--unmute]
//               holds a temporary volume/mute override; restores on stdin EOF / SIGTERM.
//               stdin commands: "volume <v>", "keep-volume", "keep-mute"
//   power       --name NAME
//               power source and lid state ({"type":"power"}) at start and on every change. stdin
//               commands: "hold" creates power assertions named NAME that prevent idle system sleep
//               (and system sleep on AC power) and let the display sleep; "release" drops them.
//               They are released on stdin EOF / SIGTERM, and by macOS when the process ends.

import AVFoundation
import AudioToolbox
import CoreAudio
import Foundation
import IOKit.ps
import IOKit.pwr_mgt

// MARK: - Output

func emit(_ obj: [String: Any]) {
    guard let data = try? JSONSerialization.data(withJSONObject: obj, options: [.sortedKeys]) else { return }
    var line = data
    line.append(0x0A)
    FileHandle.standardOutput.write(line)
}

func fail(_ code: String, _ message: String) -> Never {
    emit(["ok": false, "error": ["code": code, "message": message]])
    exit(1)
}

func opt(_ v: Any?) -> Any { v ?? NSNull() }

// MARK: - Arguments

let argv = Array(CommandLine.arguments.dropFirst())
let command = argv.first ?? "list"

func arg(_ name: String) -> String? {
    guard let i = argv.firstIndex(of: "--\(name)"), i + 1 < argv.count else { return nil }
    return argv[i + 1]
}

func flag(_ name: String) -> Bool { argv.contains("--\(name)") }

func unitArg(_ name: String) -> Float? {
    guard let s = arg(name) else { return nil }
    guard let v = Float(s), v.isFinite, v >= 0, v <= 1 else { fail("bad_argument", "--\(name) must be between 0 and 1") }
    return v
}

// MARK: - Core Audio primitives

let systemObject = AudioObjectID(kAudioObjectSystemObject)
let scopeOut = kAudioObjectPropertyScopeOutput
let scopeIn = kAudioObjectPropertyScopeInput
let scopeGlobal = kAudioObjectPropertyScopeGlobal

func pa(_ sel: AudioObjectPropertySelector, _ scope: AudioObjectPropertyScope = kAudioObjectPropertyScopeGlobal,
        _ el: AudioObjectPropertyElement = kAudioObjectPropertyElementMain) -> AudioObjectPropertyAddress {
    AudioObjectPropertyAddress(mSelector: sel, mScope: scope, mElement: el)
}

func has(_ id: AudioObjectID, _ a: AudioObjectPropertyAddress) -> Bool {
    var a = a
    return AudioObjectHasProperty(id, &a)
}

func isSettable(_ id: AudioObjectID, _ a: AudioObjectPropertyAddress) -> Bool {
    var a = a
    var s: DarwinBoolean = false
    guard AudioObjectHasProperty(id, &a) else { return false }
    return AudioObjectIsPropertySettable(id, &a, &s) == noErr && s.boolValue
}

func get<T>(_ id: AudioObjectID, _ a: AudioObjectPropertyAddress, _ initial: T) -> T? {
    var a = a
    var v = initial
    var size = UInt32(MemoryLayout<T>.size)
    guard AudioObjectHasProperty(id, &a) else { return nil }
    let st = withUnsafeMutablePointer(to: &v) { AudioObjectGetPropertyData(id, &a, 0, nil, &size, $0) }
    return st == noErr ? v : nil
}

@discardableResult
func set<T>(_ id: AudioObjectID, _ a: AudioObjectPropertyAddress, _ value: T) -> OSStatus {
    var a = a
    var v = value
    return withUnsafeMutablePointer(to: &v) {
        AudioObjectSetPropertyData(id, &a, 0, nil, UInt32(MemoryLayout<T>.size), $0)
    }
}

func getString(_ id: AudioObjectID, _ a: AudioObjectPropertyAddress) -> String? {
    var a = a
    guard AudioObjectHasProperty(id, &a) else { return nil }
    var v: Unmanaged<CFString>?
    var size = UInt32(MemoryLayout<Unmanaged<CFString>?>.size)
    let st = withUnsafeMutablePointer(to: &v) { AudioObjectGetPropertyData(id, &a, 0, nil, &size, $0) }
    guard st == noErr, let s = v else { return nil }
    return s.takeRetainedValue() as String
}

func deviceIDs() -> [AudioDeviceID] {
    var a = pa(kAudioHardwarePropertyDevices)
    var size: UInt32 = 0
    guard AudioObjectGetPropertyDataSize(systemObject, &a, 0, nil, &size) == noErr, size > 0 else { return [] }
    var ids = [AudioDeviceID](repeating: 0, count: Int(size) / MemoryLayout<AudioDeviceID>.size)
    guard AudioObjectGetPropertyData(systemObject, &a, 0, nil, &size, &ids) == noErr else { return [] }
    return ids
}

func channelCount(_ id: AudioDeviceID, _ scope: AudioObjectPropertyScope) -> Int {
    var a = pa(kAudioDevicePropertyStreamConfiguration, scope)
    var size: UInt32 = 0
    guard AudioObjectGetPropertyDataSize(id, &a, 0, nil, &size) == noErr, size > 0 else { return 0 }
    let raw = UnsafeMutableRawPointer.allocate(byteCount: Int(size), alignment: MemoryLayout<AudioBufferList>.alignment)
    defer { raw.deallocate() }
    guard AudioObjectGetPropertyData(id, &a, 0, nil, &size, raw) == noErr else { return 0 }
    let list = UnsafeMutableAudioBufferListPointer(raw.assumingMemoryBound(to: AudioBufferList.self))
    return list.reduce(0) { $0 + Int($1.mNumberChannels) }
}

func uid(of id: AudioDeviceID) -> String? { getString(id, pa(kAudioDevicePropertyDeviceUID)) }

func device(forUID u: String) -> AudioDeviceID? { deviceIDs().first { uid(of: $0) == u } }

func defaultDevice(_ sel: AudioObjectPropertySelector) -> AudioDeviceID? {
    guard let id = get(systemObject, pa(sel), AudioDeviceID(0)), id != kAudioObjectUnknown else { return nil }
    return id
}

func fourCC(_ v: UInt32) -> String {
    let bytes = [24, 16, 8, 0].map { UInt8((v >> UInt32($0)) & 0xFF) }
    return String(bytes: bytes, encoding: .ascii)?.trimmingCharacters(in: .whitespaces) ?? "\(v)"
}

func transportName(_ v: UInt32?) -> String {
    guard let v = v else { return "unknown" }
    switch v {
    case kAudioDeviceTransportTypeBuiltIn: return "built-in"
    case kAudioDeviceTransportTypeUSB: return "usb"
    case kAudioDeviceTransportTypeHDMI: return "hdmi"
    case kAudioDeviceTransportTypeDisplayPort: return "displayport"
    case kAudioDeviceTransportTypeBluetooth, kAudioDeviceTransportTypeBluetoothLE: return "bluetooth"
    case kAudioDeviceTransportTypeAirPlay: return "airplay"
    case kAudioDeviceTransportTypeVirtual: return "virtual"
    case kAudioDeviceTransportTypeAggregate, kAudioDeviceTransportTypeAutoAggregate: return "aggregate"
    case kAudioDeviceTransportTypeThunderbolt: return "thunderbolt"
    case kAudioDeviceTransportTypePCI: return "pci"
    case kAudioDeviceTransportTypeFireWire: return "firewire"
    case kAudioDeviceTransportTypeAVB: return "avb"
    default: return fourCC(v)
    }
}

// MARK: - Volume / mute (output scope)

struct Level {
    var supported: Bool
    var settable: Bool
    var value: Float?
}

let virtualMainVolume = pa(kAudioHardwareServiceDeviceProperty_VirtualMainVolume, kAudioObjectPropertyScopeOutput)

/// Elements that carry a scalar volume control: main element, or per-channel controls 1...n.
func scalarVolumeElements(_ id: AudioDeviceID) -> [AudioObjectPropertyElement] {
    if has(id, pa(kAudioDevicePropertyVolumeScalar, scopeOut, kAudioObjectPropertyElementMain)) {
        return [kAudioObjectPropertyElementMain]
    }
    let n = max(channelCount(id, scopeOut), 0)
    return (0..<n).map { AudioObjectPropertyElement($0 + 1) }.filter {
        has(id, pa(kAudioDevicePropertyVolumeScalar, scopeOut, $0))
    }
}

func volume(_ id: AudioDeviceID) -> Level {
    var a = virtualMainVolume
    if AudioHardwareServiceHasProperty(id, &a) {
        var v: Float32 = 0
        var size = UInt32(MemoryLayout<Float32>.size)
        var s: DarwinBoolean = false
        let ok = AudioHardwareServiceGetPropertyData(id, &a, 0, nil, &size, &v) == noErr
        let settable = AudioHardwareServiceIsPropertySettable(id, &a, &s) == noErr && s.boolValue
        return Level(supported: true, settable: settable, value: ok ? v : nil)
    }
    let els = scalarVolumeElements(id)
    guard !els.isEmpty else { return Level(supported: false, settable: false, value: nil) }
    let values = els.compactMap { get(id, pa(kAudioDevicePropertyVolumeScalar, scopeOut, $0), Float32(0)) }
    let settable = els.allSatisfy { isSettable(id, pa(kAudioDevicePropertyVolumeScalar, scopeOut, $0)) }
    let avg: Float? = values.isEmpty ? nil : values.reduce(0, +) / Float(values.count)
    return Level(supported: true, settable: settable, value: avg)
}

func setVolume(_ id: AudioDeviceID, _ value: Float) -> Bool {
    var a = virtualMainVolume
    var v = Float32(value)
    if AudioHardwareServiceHasProperty(id, &a) {
        return AudioHardwareServiceSetPropertyData(id, &a, 0, nil, UInt32(MemoryLayout<Float32>.size), &v) == noErr
    }
    let els = scalarVolumeElements(id)
    guard !els.isEmpty else { return false }
    return els.map { set(id, pa(kAudioDevicePropertyVolumeScalar, scopeOut, $0), Float32(value)) == noErr }.allSatisfy { $0 }
}

let muteAddr = pa(kAudioDevicePropertyMute, kAudioObjectPropertyScopeOutput)

func mute(_ id: AudioDeviceID) -> (supported: Bool, settable: Bool, value: Bool?) {
    guard has(id, muteAddr) else { return (false, false, nil) }
    let v = get(id, muteAddr, UInt32(0)).map { $0 != 0 }
    return (true, isSettable(id, muteAddr), v)
}

func setMute(_ id: AudioDeviceID, _ muted: Bool) -> Bool {
    set(id, muteAddr, UInt32(muted ? 1 : 0)) == noErr
}

// MARK: - Snapshot

func deviceInfo(_ id: AudioDeviceID) -> [String: Any]? {
    guard let u = uid(of: id) else { return nil }
    if (get(id, pa(kAudioDevicePropertyIsHidden), UInt32(0)) ?? 0) != 0 { return nil }
    let inCh = channelCount(id, scopeIn)
    let outCh = channelCount(id, scopeOut)
    if inCh == 0 && outCh == 0 { return nil }
    let transport = get(id, pa(kAudioDevicePropertyTransportType), UInt32(0))
    var info: [String: Any] = [
        "id": Int(id),
        "uid": u,
        "name": getString(id, pa(kAudioObjectPropertyName)) ?? u,
        "manufacturer": opt(getString(id, pa(kAudioObjectPropertyManufacturer))),
        "transport": transportName(transport),
        "inputChannels": inCh,
        "outputChannels": outCh,
        "alive": (get(id, pa(kAudioDevicePropertyDeviceIsAlive), UInt32(1)) ?? 1) != 0,
        "running": (get(id, pa(kAudioDevicePropertyDeviceIsRunningSomewhere), UInt32(0)) ?? 0) != 0,
        "canBeDefaultInput": inCh > 0 && (get(id, pa(kAudioDevicePropertyDeviceCanBeDefaultDevice, scopeIn), UInt32(0)) ?? 0) != 0,
        "canBeDefaultOutput": outCh > 0 && (get(id, pa(kAudioDevicePropertyDeviceCanBeDefaultDevice, scopeOut), UInt32(0)) ?? 0) != 0,
        "canBeDefaultSystemOutput": outCh > 0 && (get(id, pa(kAudioDevicePropertyDeviceCanBeDefaultSystemDevice, scopeOut), UInt32(0)) ?? 0) != 0,
    ]
    if outCh > 0 {
        let v = volume(id)
        let m = mute(id)
        info["outputVolume"] = ["supported": v.supported, "settable": v.settable, "value": opt(v.value.map { Double((($0 * 1000).rounded()) / 1000) })]
        info["outputMute"] = ["supported": m.supported, "settable": m.settable, "value": opt(m.value)]
    }
    return info
}

var cameraSession: AVCaptureDevice.DiscoverySession?

func cameras() -> [[String: Any]] {
    if cameraSession == nil {
        var types: [AVCaptureDevice.DeviceType] = [.builtInWideAngleCamera]
        if #available(macOS 14.0, *) {
            types += [.external, .continuityCamera, .deskViewCamera]
        } else {
            types.append(.externalUnknown)
        }
        cameraSession = AVCaptureDevice.DiscoverySession(deviceTypes: types, mediaType: .video, position: .unspecified)
    }
    return (cameraSession?.devices ?? []).map {
        [
            "uid": $0.uniqueID,
            "name": $0.localizedName,
            "model": $0.modelID,
            "manufacturer": $0.manufacturer,
            "connected": $0.isConnected,
            "suspended": $0.isSuspended,
            "inUse": $0.isInUseByAnotherApplication,
            "kind": $0.deviceType.rawValue,
            "continuity": $0.isContinuityCamera,
        ]
    }
}

func authName(_ s: AVAuthorizationStatus) -> String {
    switch s {
    case .authorized: return "authorized"
    case .denied: return "denied"
    case .restricted: return "restricted"
    case .notDetermined: return "not-determined"
    @unknown default: return "unknown"
    }
}

func snapshot() -> [String: Any] {
    let devices = deviceIDs().compactMap(deviceInfo)
    return [
        "type": "snapshot",
        "audio": [
            "devices": devices,
            "defaultInput": opt(defaultDevice(kAudioHardwarePropertyDefaultInputDevice).flatMap(uid)),
            "defaultOutput": opt(defaultDevice(kAudioHardwarePropertyDefaultOutputDevice).flatMap(uid)),
            "defaultSystemOutput": opt(defaultDevice(kAudioHardwarePropertyDefaultSystemOutputDevice).flatMap(uid)),
        ],
        "cameras": cameras(),
        // TCC status of the helper's responsible process (informational only; browsers have their own).
        "helperAuthorization": [
            "camera": authName(AVCaptureDevice.authorizationStatus(for: .video)),
            "microphone": authName(AVCaptureDevice.authorizationStatus(for: .audio)),
        ],
    ]
}

/// Snapshot without volatile fields, used to detect meaningful changes in watch mode.
func fingerprint(_ s: [String: Any]) -> String {
    guard let d = try? JSONSerialization.data(withJSONObject: s, options: [.sortedKeys]) else { return "" }
    return String(decoding: d, as: UTF8.self)
}

// MARK: - Process lifecycle helpers

var signalSources: [DispatchSourceSignal] = []

func onTerminate(_ handler: @escaping () -> Void) {
    for sig in [SIGTERM, SIGINT, SIGHUP] {
        signal(sig, SIG_IGN)
        let src = DispatchSource.makeSignalSource(signal: sig, queue: .main)
        src.setEventHandler(handler: handler)
        src.resume()
        signalSources.append(src)
    }
}

/// Reads stdin lines on a background thread; calls onEOF when the parent closes the pipe or dies.
func readStdin(onLine: @escaping (String) -> Void, onEOF: @escaping () -> Void) {
    Thread.detachNewThread {
        while let line = readLine(strippingNewline: true) {
            DispatchQueue.main.async { onLine(line) }
        }
        DispatchQueue.main.async { onEOF() }
    }
}

func resolveOutput(_ spec: String?) -> AudioDeviceID {
    if spec == nil || spec == "default" {
        guard let id = defaultDevice(kAudioHardwarePropertyDefaultOutputDevice) else { fail("no_output", "No default output device") }
        return id
    }
    guard let id = device(forUID: spec!) else { fail("not_found", "Audio device not found") }
    guard channelCount(id, scopeOut) > 0 else { fail("not_output", "Device has no output channels") }
    return id
}

func describe(_ id: AudioDeviceID) -> [String: Any] {
    ["uid": opt(uid(of: id)), "name": opt(getString(id, pa(kAudioObjectPropertyName)))]
}

// MARK: - Commands

func cmdSetDefault() {
    guard let scope = arg("scope"), let u = arg("uid") else { fail("bad_argument", "--scope and --uid required") }
    guard let id = device(forUID: u) else { fail("not_found", "Audio device not found") }
    let sel: AudioObjectPropertySelector
    switch scope {
    case "output":
        guard channelCount(id, scopeOut) > 0 else { fail("not_output", "Device has no output channels") }
        sel = kAudioHardwarePropertyDefaultOutputDevice
    case "system":
        guard channelCount(id, scopeOut) > 0 else { fail("not_output", "Device has no output channels") }
        sel = kAudioHardwarePropertyDefaultSystemOutputDevice
    case "input":
        guard channelCount(id, scopeIn) > 0 else { fail("not_input", "Device has no input channels") }
        sel = kAudioHardwarePropertyDefaultInputDevice
    default:
        fail("bad_argument", "scope must be output, input or system")
    }
    let st = set(systemObject, pa(sel), id)
    if st != noErr { fail("os_error", "Core Audio refused the change (OSStatus \(st))") }
    // Core Audio applies defaults asynchronously; verify by reading back.
    var verified = false
    for _ in 0..<20 {
        if defaultDevice(sel) == id { verified = true; break }
        usleep(50_000)
    }
    emit(["ok": verified, "scope": scope, "requested": u, "actual": opt(defaultDevice(sel).flatMap(uid)),
          "error": verified ? NSNull() : ["code": "not_verified", "message": "Default device did not change"] as Any])
    exit(verified ? 0 : 2)
}

func cmdSetVolume() {
    guard let u = arg("uid"), let value = unitArg("value") else { fail("bad_argument", "--uid and --value required") }
    guard let id = device(forUID: u) else { fail("not_found", "Audio device not found") }
    let v = volume(id)
    guard v.supported, v.settable else { fail("unsupported", "This output device has no software volume control") }
    guard setVolume(id, value) else { fail("os_error", "Core Audio refused the volume change") }
    usleep(60_000)
    let actual = volume(id).value
    let ok = actual.map { abs($0 - value) < 0.04 } ?? false
    emit(["ok": ok, "requested": value, "actual": opt(actual)])
    exit(ok ? 0 : 2)
}

func cmdSetMute() {
    guard let u = arg("uid"), let m = arg("muted"), m == "0" || m == "1" else { fail("bad_argument", "--uid and --muted 0|1 required") }
    guard let id = device(forUID: u) else { fail("not_found", "Audio device not found") }
    let info = mute(id)
    guard info.supported, info.settable else { fail("unsupported", "This output device has no software mute control") }
    guard setMute(id, m == "1") else { fail("os_error", "Core Audio refused the mute change") }
    usleep(60_000)
    let actual = mute(id).value
    emit(["ok": actual == (m == "1"), "requested": m == "1", "actual": opt(actual)])
    exit(actual == (m == "1") ? 0 : 2)
}

func cmdWatch() {
    var last = ""
    func check() {
        let s = snapshot()
        let f = fingerprint(s)
        if f != last { last = f; emit(s) }
    }
    let queue = DispatchQueue.main
    for sel in [kAudioHardwarePropertyDevices, kAudioHardwarePropertyDefaultInputDevice,
                kAudioHardwarePropertyDefaultOutputDevice, kAudioHardwarePropertyDefaultSystemOutputDevice] {
        var a = pa(sel)
        AudioObjectAddPropertyListenerBlock(systemObject, &a, queue) { _, _ in
            queue.asyncAfter(deadline: .now() + 0.15) { check() }
        }
    }
    for name in [AVCaptureDevice.wasConnectedNotification, AVCaptureDevice.wasDisconnectedNotification] {
        NotificationCenter.default.addObserver(forName: name, object: nil, queue: .main) { _ in check() }
    }
    // Volume/mute/running changes on individual devices: cheap periodic poll.
    Timer.scheduledTimer(withTimeInterval: 1.0, repeats: true) { _ in check() }
    readStdin(onLine: { _ in check() }, onEOF: { exit(0) })
    onTerminate { exit(0) }
    check()
    RunLoop.main.run()
}

final class RingDelegate: NSObject, AVAudioPlayerDelegate {
    var finished: (() -> Void)?
    func audioPlayerDidFinishPlaying(_ player: AVAudioPlayer, successfully flag: Bool) { finished?() }
    func audioPlayerDecodeErrorDidOccur(_ player: AVAudioPlayer, error: Error?) { finished?() }
}

var ringPlayer: AVAudioPlayer?
let ringDelegate = RingDelegate()

func cmdRing() {
    guard let file = arg("file") else { fail("bad_argument", "--file required") }
    let gain = unitArg("gain") ?? 0.7
    let once = flag("once")
    let timeout = arg("timeout").flatMap(Double.init) ?? 60
    let id = resolveOutput(arg("uid"))
    guard let devUID = uid(of: id) else { fail("not_found", "Output device has no UID") }
    let player: AVAudioPlayer
    do { player = try AVAudioPlayer(contentsOf: URL(fileURLWithPath: file)) } catch {
        fail("bad_file", "Cannot open ringtone: \(error.localizedDescription)")
    }
    player.currentDevice = devUID
    player.numberOfLoops = once ? 0 : -1
    player.volume = gain
    player.delegate = ringDelegate
    ringPlayer = player
    var stopped = false
    func stop(_ reason: String) {
        if stopped { return }
        stopped = true
        player.stop()
        emit(["event": "stopped", "reason": reason])
        exit(0)
    }
    ringDelegate.finished = { stop("finished") }
    guard player.prepareToPlay(), player.play() else { fail("playback_failed", "AVAudioPlayer could not start playback") }
    let v = volume(id)
    let m = mute(id)
    emit(["event": "playing", "device": describe(id), "gain": gain, "loop": !once,
          "deviceVolume": opt(v.value), "deviceMuted": opt(m.value), "player": ["currentDevice": opt(player.currentDevice)]])
    DispatchQueue.main.asyncAfter(deadline: .now() + timeout) { stop("timeout") }
    readStdin(onLine: { if $0 == "stop" { stop("stopped") } }, onEOF: { stop("parent-closed") })
    onTerminate { stop("signal") }
    RunLoop.main.run()
}

func cmdOverride() {
    let id = resolveOutput(arg("uid"))
    let target = unitArg("volume")
    let unmute = flag("unmute")
    let origVolume = volume(id)
    let origMute = mute(id)
    var appliedVolume: Float?
    var didUnmute = false
    var keepVolume = false
    var keepMute = false
    var notes: [String] = []

    func apply(_ v: Float) {
        guard origVolume.supported, origVolume.settable else { notes.append("volume-not-controllable"); return }
        if setVolume(id, v) { appliedVolume = volume(id).value ?? v }
    }
    if let t = target { apply(t) }
    if unmute {
        if origMute.supported && origMute.settable {
            if origMute.value == true, setMute(id, false) { didUnmute = true }
        } else if origMute.value == true {
            notes.append("mute-not-controllable")
        }
    }
    emit(["event": "applied", "device": describe(id),
          "original": ["volume": opt(origVolume.value), "muted": opt(origMute.value)],
          "current": ["volume": opt(volume(id).value), "muted": opt(mute(id).value)],
          "notes": notes])

    var restored = false
    func restore(_ reason: String) {
        if restored { return }
        restored = true
        var did: [String] = []
        // Only undo our own change: if someone changed the level since, keep theirs.
        if !keepVolume, let orig = origVolume.value, let applied = appliedVolume,
           let cur = volume(id).value, abs(cur - applied) < 0.03 {
            if setVolume(id, orig) { did.append("volume") }
        }
        if !keepMute, didUnmute, mute(id).value == false {
            if setMute(id, true) { did.append("mute") }
        }
        emit(["event": "restored", "reason": reason, "restored": did,
              "current": ["volume": opt(volume(id).value), "muted": opt(mute(id).value)]])
        exit(0)
    }
    readStdin(onLine: { line in
        let parts = line.split(separator: " ")
        switch parts.first {
        case "volume":
            if parts.count == 2, let v = Float(parts[1]), v >= 0, v <= 1 { apply(v) }
            emit(["event": "updated", "current": ["volume": opt(volume(id).value), "muted": opt(mute(id).value)]])
        case "keep-volume": keepVolume = true
        case "keep-mute": keepMute = true
        case "restore": restore("requested")
        default: break
        }
    }, onEOF: { restore("parent-closed") })
    onTerminate { restore("signal") }
    RunLoop.main.run()
}

// MARK: - Power (keep awake)

/// A Bool property of the power management root domain (lid state); nil where the Mac has none.
func rootDomainBool(_ key: String) -> Bool? {
    let root = IOServiceGetMatchingService(kIOMainPortDefault, IOServiceMatching("IOPMrootDomain"))
    guard root != 0 else { return nil }
    defer { IOObjectRelease(root) }
    guard let v = IORegistryEntryCreateCFProperty(root, key as CFString, kCFAllocatorDefault, 0)?.takeRetainedValue() else { return nil }
    return (v as? NSNumber)?.boolValue
}

func powerState() -> [String: Any] {
    let blob = IOPSCopyPowerSourcesInfo().takeRetainedValue()
    let sources = IOPSCopyPowerSourcesList(blob).takeRetainedValue() as [CFTypeRef]
    let battery = sources
        .compactMap { IOPSGetPowerSourceDescription(blob, $0)?.takeUnretainedValue() as? [String: Any] }
        .first { $0[kIOPSTypeKey] as? String == kIOPSInternalBatteryType }
    var percent: Any = NSNull()
    if let b = battery, let cur = b[kIOPSCurrentCapacityKey] as? Int, let max = b[kIOPSMaxCapacityKey] as? Int, max > 0 {
        percent = Int((Double(cur) * 100 / Double(max)).rounded())
    }
    let source: Any
    switch IOPSGetProvidingPowerSourceType(blob)?.takeUnretainedValue() as String? {
    case kIOPMACPowerKey: source = "ac"
    case kIOPMBatteryPowerKey: source = "battery"
    case kIOPMUPSPowerKey: source = "ups"
    default: source = NSNull()
    }
    let lidClosed = rootDomainBool("AppleClamshellState")
    return [
        "type": "power",
        "laptop": battery != nil || lidClosed != nil,
        "source": source,
        "batteryPercent": percent,
        "lidClosed": opt(lidClosed),
        // Whether closing the lid sleeps the Mac (false while it is on power with an external display).
        "lidSleeps": opt(rootDomainBool("AppleClamshellCausesSleep")),
    ]
}

func cmdPower() {
    guard let name = arg("name"), !name.isEmpty else { fail("bad_argument", "--name required") }
    var held: [IOPMAssertionID] = []
    func release() {
        for id in held { IOPMAssertionRelease(id) }
        held = []
    }
    /// Idle sleep is prevented on battery too; PreventSystemSleep applies only on AC power. Neither keeps the display on.
    func hold() -> String? {
        for type in [kIOPMAssertionTypePreventUserIdleSystemSleep, kIOPMAssertionTypePreventSystemSleep] {
            var id = IOPMAssertionID(0)
            let r = IOPMAssertionCreateWithName(type as CFString, IOPMAssertionLevel(kIOPMAssertionLevelOn), name as CFString, &id)
            guard r == kIOReturnSuccess else {
                release()
                return "\(type): IOPMAssertionCreateWithName failed (\(String(format: "0x%08x", r)))"
            }
            held.append(id)
        }
        return nil
    }
    var last = ""
    func check() {
        let s = powerState()
        let f = fingerprint(s)
        if f != last { last = f; emit(s) }
    }
    Timer.scheduledTimer(withTimeInterval: 2.0, repeats: true) { _ in check() }
    readStdin(onLine: { line in
        switch line {
        case "hold":
            if held.isEmpty, let error = hold() { emit(["type": "assertion", "held": false, "error": error]) } else { emit(["type": "assertion", "held": true]) }
        case "release":
            release()
            emit(["type": "assertion", "held": false])
        default: break
        }
    }, onEOF: { release(); exit(0) })
    onTerminate { release(); exit(0) }
    check()
    RunLoop.main.run()
}

switch command {
case "list":
    var s = snapshot()
    s["ok"] = true
    emit(s)
case "watch": cmdWatch()
case "set-default": cmdSetDefault()
case "set-volume": cmdSetVolume()
case "set-mute": cmdSetMute()
case "ring": cmdRing()
case "override": cmdOverride()
case "power": cmdPower()
default: fail("bad_command", "Unknown command")
}
