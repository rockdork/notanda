// palaver-capture — Meeting Minutes capture helper (macOS 14.2+).
//
// Records the microphone (AVAudioEngine) and/or system audio (ScreenCaptureKit)
// to 16 kHz mono PCM16 WAV files in the given output directory.
//
// Usage:
//   palaver-capture --out <dir> [--tracks mic,system] [--seconds N]
//   palaver-capture --check
//
// stdout: one JSON object per line (events). stderr: diagnostics.
// The process runs until SIGINT/SIGTERM (or --seconds), then finalizes the files.

import AVFoundation
import CoreGraphics
import CoreMedia
import Foundation
import ScreenCaptureKit

setvbuf(stdout, nil, _IOLBF, 0)

func emit(_ obj: [String: Any]) {
    if let data = try? JSONSerialization.data(withJSONObject: obj, options: []),
       let line = String(data: data, encoding: .utf8) {
        print(line)
    }
}

func fail(_ code: String, _ message: String, exitCode: Int32 = 1) -> Never {
    emit(["event": "error", "code": code, "message": message])
    exit(exitCode)
}

// MARK: - WAV writer (16 kHz mono PCM16)

final class WavWriter {
    let url: URL
    let track: String
    private let handle: FileHandle
    private var dataBytes: UInt32 = 0
    private var closed = false
    private var lastLevelAt: TimeInterval = 0

    init(url: URL, track: String) throws {
        self.url = url
        self.track = track
        FileManager.default.createFile(atPath: url.path, contents: nil)
        guard let h = try? FileHandle(forWritingTo: url) else {
            throw NSError(domain: "palaver-capture", code: 1, userInfo: [NSLocalizedDescriptionKey: "cannot write \(url.path)"])
        }
        self.handle = h
        handle.write(Self.header(dataBytes: 0))
    }

    private static func header(dataBytes: UInt32) -> Data {
        var d = Data()
        let sampleRate: UInt32 = 16000
        let channels: UInt16 = 1
        let bits: UInt16 = 16
        let byteRate = sampleRate * UInt32(channels) * UInt32(bits / 8)
        let blockAlign = channels * (bits / 8)
        d.append("RIFF".data(using: .ascii)!)
        appendLE(&d, UInt32(36 + dataBytes))
        d.append("WAVEfmt ".data(using: .ascii)!)
        appendLE(&d, UInt32(16))
        appendLE(&d, UInt16(1)) // PCM
        appendLE(&d, channels)
        appendLE(&d, sampleRate)
        appendLE(&d, byteRate)
        appendLE(&d, blockAlign)
        appendLE(&d, bits)
        d.append("data".data(using: .ascii)!)
        appendLE(&d, dataBytes)
        return d
    }

    private static func appendLE<T: FixedWidthInteger>(_ d: inout Data, _ v: T) {
        var x = v.littleEndian
        withUnsafeBytes(of: &x) { d.append(contentsOf: $0) }
    }

    func append(_ samples: UnsafeBufferPointer<Int16>) {
        guard !closed, samples.count > 0 else { return }
        let n = samples.count * MemoryLayout<Int16>.size
        let data = Data(buffer: samples)
        handle.write(data)
        dataBytes &+= UInt32(n)
        reportLevel(samples)
    }

    // Emit a throttled RMS level (0…1) for the UI waveform; never touches the file.
    private func reportLevel(_ samples: UnsafeBufferPointer<Int16>) {
        let now = Date().timeIntervalSince1970
        guard now - lastLevelAt >= 0.08 else { return }
        lastLevelAt = now
        var sum: Double = 0
        for x in samples {
            let v = Double(x) / 32768.0
            sum += v * v
        }
        let rms = (sum / Double(samples.count)).squareRoot()
        let db = 20.0 * log10(max(rms, 1e-6))
        let level = max(0.0, min(1.0, (db + 60.0) / 60.0))
        emit(["event": "level", "track": track, "level": (level * 1000).rounded() / 1000])
    }

    func close() {
        guard !closed else { return }
        closed = true
        do {
            try handle.seek(toOffset: 0)
            handle.write(Self.header(dataBytes: dataBytes))
            try handle.close()
        } catch {
            // best effort
        }
    }

    var seconds: Double { Double(dataBytes) / 2.0 / 16000.0 }
}

// MARK: - PCM converter to 16k mono Int16

final class PCM16Converter {
    private let converter: AVAudioConverter
    private let outFormat: AVAudioFormat

    init?(inputFormat: AVAudioFormat) {
        guard let out = AVAudioFormat(commonFormat: .pcmFormatInt16, sampleRate: 16000, channels: 1, interleaved: true),
              let c = AVAudioConverter(from: inputFormat, to: out) else { return nil }
        self.outFormat = out
        self.converter = c
    }

    func convert(_ buffer: AVAudioPCMBuffer) -> [Int16] {
        let ratio = 16000.0 / buffer.format.sampleRate
        let capacity = AVAudioFrameCount(Double(buffer.frameLength) * ratio) + 256
        guard let out = AVAudioPCMBuffer(pcmFormat: outFormat, frameCapacity: capacity) else { return [] }
        var fed = false
        var error: NSError?
        converter.convert(to: out, error: &error) { _, status in
            if fed {
                status.pointee = .noDataNow
                return nil
            }
            fed = true
            status.pointee = .haveData
            return buffer
        }
        if error != nil || out.frameLength == 0 { return [] }
        let ptr = out.int16ChannelData![0]
        return Array(UnsafeBufferPointer(start: ptr, count: Int(out.frameLength)))
    }
}

// MARK: - Microphone capture

final class MicCapture {
    private let engine = AVAudioEngine()
    private let writer: WavWriter
    private var converter: PCM16Converter?
    private(set) var running = false

    init(writer: WavWriter) {
        self.writer = writer
    }

    func start() throws {
        let input = engine.inputNode
        let format = input.outputFormat(forBus: 0)
        guard format.sampleRate > 0, let conv = PCM16Converter(inputFormat: format) else {
            throw NSError(domain: "palaver-capture", code: 2, userInfo: [NSLocalizedDescriptionKey: "microphone format unavailable"])
        }
        converter = conv
        input.installTap(onBus: 0, bufferSize: 4096, format: format) { [weak self] buf, _ in
            guard let self, let conv = self.converter else { return }
            let samples = conv.convert(buf)
            samples.withUnsafeBufferPointer { self.writer.append($0) }
        }
        engine.prepare()
        try engine.start()
        running = true
    }

    func stop() {
        guard running else { return }
        running = false
        engine.inputNode.removeTap(onBus: 0)
        engine.stop()
    }
}

// MARK: - System audio capture (ScreenCaptureKit)

final class SystemCapture: NSObject, SCStreamOutput, SCStreamDelegate {
    private let writer: WavWriter
    private let queue = DispatchQueue(label: "palaver-capture.system-audio")
    private var stream: SCStream?
    private var converter: PCM16Converter?
    private var converterFormat: AVAudioFormat?
    private(set) var running = false

    init(writer: WavWriter) {
        self.writer = writer
    }

    func start() async throws {
        let content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: false)
        guard let display = content.displays.first else {
            throw NSError(domain: "palaver-capture", code: 3, userInfo: [NSLocalizedDescriptionKey: "no display available for system audio capture"])
        }
        let filter = SCContentFilter(display: display, excludingWindows: [])
        let cfg = SCStreamConfiguration()
        cfg.capturesAudio = true
        if #available(macOS 14.4, *) {
            cfg.excludesCurrentProcessAudio = true
        }
        cfg.width = 2
        cfg.height = 2
        cfg.minimumFrameInterval = CMTime(value: 1, timescale: 1)
        cfg.queueDepth = 8
        let s = SCStream(filter: filter, configuration: cfg, delegate: self)
        try s.addStreamOutput(self, type: .audio, sampleHandlerQueue: queue)
        try await s.startCapture()
        stream = s
        running = true
    }

    func stop() async {
        guard running, let s = stream else { return }
        running = false
        stream = nil
        try? await s.stopCapture()
    }

    func stream(_ stream: SCStream, didOutputSampleBuffer sampleBuffer: CMSampleBuffer, of type: SCStreamOutputType) {
        guard type == .audio, running else { return }
        guard let formatDesc = CMSampleBufferGetFormatDescription(sampleBuffer),
              let asbdPtr = CMAudioFormatDescriptionGetStreamBasicDescription(formatDesc) else { return }
        var asbd = asbdPtr.pointee
        guard let inFormat = AVAudioFormat(streamDescription: &asbd) else { return }
        if converter == nil || converterFormat != inFormat {
            converter = PCM16Converter(inputFormat: inFormat)
            converterFormat = inFormat
        }
        guard let conv = converter else { return }
        let frames = CMSampleBufferGetNumSamples(sampleBuffer)
        guard frames > 0,
              let pcm = AVAudioPCMBuffer(pcmFormat: inFormat, frameCapacity: AVAudioFrameCount(frames)) else { return }
        pcm.frameLength = AVAudioFrameCount(frames)
        let status = CMSampleBufferCopyPCMDataIntoAudioBufferList(
            sampleBuffer, at: 0, frameCount: Int32(frames), into: pcm.mutableAudioBufferList
        )
        guard status == noErr else { return }
        let samples = conv.convert(pcm)
        samples.withUnsafeBufferPointer { self.writer.append($0) }
    }

    func stream(_ stream: SCStream, didStopWithError error: Error) {
        emit(["event": "warning", "track": "system", "code": "stream_stopped", "message": error.localizedDescription])
    }
}

// MARK: - Permissions

func micStatus() -> String {
    switch AVCaptureDevice.authorizationStatus(for: .audio) {
    case .authorized: return "authorized"
    case .denied: return "denied"
    case .restricted: return "restricted"
    case .notDetermined: return "notDetermined"
    @unknown default: return "unknown"
    }
}

func requestMic() -> Bool {
    if AVCaptureDevice.authorizationStatus(for: .audio) == .authorized { return true }
    if AVCaptureDevice.authorizationStatus(for: .audio) == .notDetermined {
        let sem = DispatchSemaphore(value: 0)
        var granted = false
        AVCaptureDevice.requestAccess(for: .audio) { ok in
            granted = ok
            sem.signal()
        }
        _ = sem.wait(timeout: .now() + 60)
        return granted
    }
    return false
}

// MARK: - Main

let args = CommandLine.arguments
func arg(_ name: String) -> String? {
    if let i = args.firstIndex(of: name), i + 1 < args.count { return args[i + 1] }
    return nil
}

if args.contains("--check") {
    emit(["event": "permissions", "mic": micStatus(), "screen": CGPreflightScreenCaptureAccess()])
    exit(0)
}

guard let outDir = arg("--out") else {
    fail("bad_args", "missing --out <dir>", exitCode: 64)
}
let trackArg = arg("--tracks") ?? "mic,system"
let tracks = Set(trackArg.split(separator: ",").map { $0.trimmingCharacters(in: .whitespaces).lowercased() })
let wantMic = tracks.contains("mic")
let wantSystem = tracks.contains("system")
let maxSeconds = arg("--seconds").flatMap { Double($0) }

guard wantMic || wantSystem else {
    fail("bad_args", "--tracks must include mic and/or system", exitCode: 64)
}

do {
    try FileManager.default.createDirectory(atPath: outDir, withIntermediateDirectories: true)
} catch {
    fail("out_dir", "cannot create \(outDir): \(error.localizedDescription)")
}

// Permissions first, with clear error codes the service can turn into guidance.
if wantMic {
    guard requestMic() else {
        fail("mic_permission_denied", "麦克风权限未授予：请在 系统设置 › 隐私与安全性 › 麦克风 里允许 Mira / 本插件录音")
    }
}
if wantSystem {
    guard CGPreflightScreenCaptureAccess() else {
        _ = CGRequestScreenCaptureAccess()
        fail("screen_permission_denied", "系统音频采集需要「录屏与系统录音」权限：请在 系统设置 › 隐私与安全性 › 录屏与系统录音 里允许 Mira，然后重试")
    }
}

let startedAt = Date()
var writers: [String: WavWriter] = [:]
var mic: MicCapture?
var system: SystemCapture?
var activeTracks: [String] = []
var stopRequested = false

func finalize() {
    if stopRequested { return }
    stopRequested = true
    mic?.stop()
    let sem = DispatchSemaphore(value: 0)
    let sys = system
    DispatchQueue.global().async {
        if let sys {
            Task {
                await sys.stop()
                sem.signal()
            }
        } else {
            sem.signal()
        }
    }
    _ = sem.wait(timeout: .now() + 3)
    for (_, w) in writers { w.close() }
    let duration = Date().timeIntervalSince(startedAt)
    emit(["event": "stopped", "tracks": activeTracks, "durationSec": (duration * 10).rounded() / 10])
    exit(0)
}

var signalSources: [DispatchSourceSignal] = []
for sig in [SIGINT, SIGTERM] {
    signal(sig, SIG_IGN)
    let src = DispatchSource.makeSignalSource(signal: sig, queue: .main)
    src.setEventHandler { finalize() }
    src.resume()
    signalSources.append(src)
}

// Start microphone
if wantMic {
    do {
        let w = try WavWriter(url: URL(fileURLWithPath: outDir).appendingPathComponent("mic.wav"), track: "mic")
        writers["mic"] = w
        let m = MicCapture(writer: w)
        try m.start()
        mic = m
        activeTracks.append("mic")
    } catch {
        fail("mic_start_failed", "麦克风启动失败：\(error.localizedDescription)")
    }
}

// Start system audio
if wantSystem {
    do {
        let w = try WavWriter(url: URL(fileURLWithPath: outDir).appendingPathComponent("system.wav"), track: "system")
        writers["system"] = w
        let s = SystemCapture(writer: w)
        let sem = DispatchSemaphore(value: 0)
        var startError: Error?
        Task {
            do { try await s.start() } catch { startError = error }
            sem.signal()
        }
        _ = sem.wait(timeout: .now() + 15)
        if let e = startError {
            fail("system_start_failed", "系统音频启动失败：\(e.localizedDescription)")
        }
        system = s
        activeTracks.append("system")
    } catch {
        fail("system_start_failed", "系统音频启动失败：\(error.localizedDescription)")
    }
}

emit(["event": "started", "tracks": activeTracks, "pid": ProcessInfo.processInfo.processIdentifier])

if let maxSeconds {
    DispatchQueue.main.asyncAfter(deadline: .now() + maxSeconds) { finalize() }
}

// When spawned by the service, stop as soon as the parent goes away (stdin closes).
if args.contains("--watch-stdin") {
    DispatchQueue.global().async {
        while true {
            let data = FileHandle.standardInput.availableData
            if data.isEmpty {
                DispatchQueue.main.async { finalize() }
                break
            }
        }
    }
}

// Park the main thread; audio callbacks run on their own queues, signals on main.
while true {
    RunLoop.main.run(until: Date().addingTimeInterval(1))
}