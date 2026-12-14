import AVFoundation
import Foundation
import os

private let log = Logger(subsystem: "com.bentsignal.assistant.approver", category: "call-audio")

/// Her voice waits here before it plays (docs/assistant-call.md, "Audio"):
/// playing starts once 60 ms are buffered; past 300 ms the oldest goes, down
/// to 100 ms, to catch up; an underrun plays silence and waits for 60 ms
/// again; `flush` drops everything (she was interrupted).
struct JitterBuffer {
    let startSamples: Int
    let maxSamples: Int
    let catchUpSamples: Int
    private var samples: [Int16] = []
    private var head = 0
    private(set) var playing = false

    init(rate: Int) {
        startSamples = rate * 60 / 1000
        maxSamples = rate * 300 / 1000
        catchUpSamples = rate * 100 / 1000
    }

    var count: Int { samples.count - head }

    mutating func push(_ new: [Int16]) {
        samples.append(contentsOf: new)
        if count > maxSamples {
            head = samples.count - catchUpSamples
        }
        compact()
    }

    /// The next `n` samples as floats, written straight into the audio
    /// buffer (it runs on the render thread: no allocation).
    mutating func pull(into out: UnsafeMutablePointer<Float>, count n: Int) {
        if !playing {
            guard count >= startSamples else {
                out.update(repeating: 0, count: n)
                return
            }
            playing = true
        }
        let take = min(n, count)
        samples.withUnsafeBufferPointer { s in
            for i in 0 ..< take { out[i] = Float(s[head + i]) / 32768 }
        }
        head += take
        if take < n {
            (out + take).update(repeating: 0, count: n - take)
            playing = false
        }
        compact()
    }

    /// For tests: the next `n` samples.
    mutating func pull(_ n: Int) -> [Int16] {
        var floats = [Float](repeating: 0, count: n)
        floats.withUnsafeMutableBufferPointer { pull(into: $0.baseAddress!, count: n) }
        return floats.map { Int16($0 * 32768) }
    }

    mutating func flush() {
        samples.removeAll(keepingCapacity: true)
        head = 0
        playing = false
    }

    private mutating func compact() {
        if head > 4096, head * 2 > samples.count {
            samples.removeFirst(head)
            head = 0
        }
    }
}

/// The call's audio: the microphone through iOS voice processing (her voice
/// cancelled out of it), sent as 20 ms frames of 16 kHz s16le every 20 ms
/// for the whole call (zeros while muted or while the mic has nothing: the
/// stream never pauses), and her 24 kHz voice played through the jitter
/// buffer. CallKit activates the audio session; `start` runs once it has.
final class CallAudio: @unchecked Sendable {
    static let upRate = Double(CallLink.upRate)
    static let downRate = Double(CallLink.downRate)
    static let upFrame = CallLink.upRate / 50

    /// One up frame (320 samples, s16le), every 20 ms.
    private let onFrame: @Sendable (Data) -> Void

    private let engine = AVAudioEngine()
    private let upFormat = AVAudioFormat(commonFormat: .pcmFormatInt16, sampleRate: upRate, channels: 1, interleaved: true)!
    private let downFormat = AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: downRate, channels: 1, interleaved: false)!

    private struct Shared {
        var jitter = JitterBuffer(rate: CallLink.downRate)
        var mic: [Int16] = []
        var muted = false
        /// For the log: frames sent, and how many carried the mic's audio.
        var sent = 0
        var fromMic = 0
        var micPeak: Int16 = 0
        var micBuffers = 0
        var micError: String?
    }

    private let shared = OSAllocatedUnfairLock(initialState: Shared())
    private var converter: AVAudioConverter?
    private var source: AVAudioSourceNode?
    private var timer: DispatchSourceTimer?
    private var started: DispatchTime = .now()
    private var sent: UInt64 = 0
    private let queue = DispatchQueue(label: "com.bentsignal.assistant.approver.call-uplink", qos: .userInteractive)

    private var configObserver: NSObjectProtocol?

    init(onFrame: @escaping @Sendable (Data) -> Void) {
        self.onFrame = onFrame
        // A route change (a headset, the car) stops the engine and may
        // change the mic's format: rebuild it on the new route.
        configObserver = NotificationCenter.default.addObserver(
            forName: .AVAudioEngineConfigurationChange, object: engine, queue: .main
        ) { [weak self] _ in
            self?.reconfigure()
        }
    }

    deinit {
        if let configObserver { NotificationCenter.default.removeObserver(configObserver) }
    }

    private func reconfigure() {
        guard source != nil else { return }
        log.info("call audio: route changed, restarting")
        stopEngine()
        do {
            try start()
        } catch {
            log.error("call audio restart: \(String(describing: error), privacy: .public)")
        }
    }

    /// The session CallKit activates: a voice call (voice processing,
    /// Bluetooth headsets and car audio).
    static func configureSession() {
        let session = AVAudioSession.sharedInstance()
        do {
            try session.setCategory(.playAndRecord, mode: .voiceChat, options: [.allowBluetoothHFP])
            try session.setPreferredIOBufferDuration(0.02)
        } catch {
            log.error("audio session: \(String(describing: error), privacy: .public)")
        }
    }

    var muted: Bool {
        get { shared.withLock { $0.muted } }
        set { shared.withLock { $0.muted = newValue } }
    }

    func start() throws {
        guard !engine.isRunning else { return }
        let input = engine.inputNode
        #if !targetEnvironment(simulator)
        // Echo cancellation, so she doesn't hear herself and he can talk
        // over her. The simulator's voice processing unit stalls the mic.
        do {
            try input.setVoiceProcessingEnabled(true)
        } catch {
            log.error("voice processing: \(String(describing: error), privacy: .public)")
        }
        #endif
        if #available(iOS 17, *) {
            input.voiceProcessingOtherAudioDuckingConfiguration = .init(enableAdvancedDucking: false, duckingLevel: .min)
        }

        let inFormat = input.outputFormat(forBus: 0)
        guard inFormat.sampleRate > 0, let converter = AVAudioConverter(from: inFormat, to: upFormat) else {
            throw NSError(domain: "CallAudio", code: 1, userInfo: [NSLocalizedDescriptionKey: "The microphone isn't available."])
        }
        self.converter = converter
        input.installTap(onBus: 0, bufferSize: AVAudioFrameCount(inFormat.sampleRate / 50), format: inFormat) { [weak self] buffer, _ in
            self?.captured(buffer)
        }

        let source = AVAudioSourceNode(format: downFormat) { [weak self] _, _, frameCount, list -> OSStatus in
            guard let self else { return noErr }
            let n = Int(frameCount)
            let buffers = UnsafeMutableAudioBufferListPointer(list)
            guard let first = buffers.first?.mData?.assumingMemoryBound(to: Float.self) else { return noErr }
            self.shared.withLockUnchecked { $0.jitter.pull(into: first, count: n) }
            for buffer in buffers.dropFirst() {
                buffer.mData?.assumingMemoryBound(to: Float.self).update(from: first, count: n)
            }
            return noErr
        }
        self.source = source
        engine.attach(source)
        engine.connect(source, to: engine.mainMixerNode, format: downFormat)
        engine.prepare()
        try engine.start()
        log.info("call audio up (mic \(inFormat.sampleRate, privacy: .public) Hz, \(inFormat.channelCount, privacy: .public) ch)")
    }

    /// Stops the engine and the uplink: the call is over.
    func stop() {
        timer?.cancel()
        timer = nil
        stopEngine()
        let (sent, fromMic, peak, buffers, error) = shared.withLock { ($0.sent, $0.fromMic, $0.micPeak, $0.micBuffers, $0.micError) }
        log.info("call audio: \(sent, privacy: .public) frames up, \(fromMic, privacy: .public) from the mic (\(buffers, privacy: .public) buffers, peak \(peak, privacy: .public), \(error ?? "no errors", privacy: .public))")
    }

    /// CallKit took the audio session away (the call may go on: the uplink
    /// keeps sending zeros).
    func stopEngine() {
        guard engine.isRunning || source != nil else { return }
        engine.inputNode.removeTap(onBus: 0)
        engine.stop()
        if let source {
            engine.detach(source)
            self.source = nil
        }
        shared.withLock {
            $0.jitter.flush()
            $0.mic.removeAll()
        }
    }

    /// Her audio: s16le at 24 kHz.
    func play(_ pcm: Data) {
        let samples = pcm.withUnsafeBytes { raw in
            Array(raw.bindMemory(to: Int16.self).map { Int16(littleEndian: $0) })
        }
        shared.withLock { $0.jitter.push(samples) }
    }

    func flush() {
        shared.withLock { $0.jitter.flush() }
    }

    // MARK: - Uplink

    private func captured(_ buffer: AVAudioPCMBuffer) {
        shared.withLock { $0.micBuffers += 1 }
        guard let converter else { return }
        let capacity = AVAudioFrameCount(Double(buffer.frameLength) * Self.upRate / buffer.format.sampleRate) + 32
        guard let out = AVAudioPCMBuffer(pcmFormat: upFormat, frameCapacity: capacity) else { return }
        var given = false
        var error: NSError?
        converter.convert(to: out, error: &error) { _, status in
            if given {
                status.pointee = .noDataNow
                return nil
            }
            given = true
            status.pointee = .haveData
            return buffer
        }
        guard error == nil, let data = out.int16ChannelData else {
            let text = error.map { String(describing: $0) } ?? "no int16 data"
            shared.withLock { if $0.micError == nil { $0.micError = text } }
            return
        }
        let samples = Array(UnsafeBufferPointer(start: data[0], count: Int(out.frameLength)))
        let peak = samples.reduce(Int16(0)) { max($0, $1 == .min ? .max : abs($1)) }
        shared.withLock { s in
            s.micPeak = max(s.micPeak, peak)
            s.mic.append(contentsOf: samples)
            // More than 100 ms behind: drop the oldest.
            let limit = Self.upFrame * 5
            if s.mic.count > limit { s.mic.removeFirst(s.mic.count - limit) }
        }
    }

    /// Every 20 ms, as many frames as are due since the call started (the
    /// timer drifts; the count doesn't): the mic's samples, or zeros. Runs
    /// from the moment the call connects, whether or not the mic has started.
    func startUplink() {
        guard timer == nil else { return }
        started = .now()
        sent = 0
        let timer = DispatchSource.makeTimerSource(flags: .strict, queue: queue)
        timer.schedule(deadline: .now() + .milliseconds(20), repeating: .milliseconds(20), leeway: .milliseconds(2))
        timer.setEventHandler { [weak self] in self?.tick() }
        timer.resume()
        self.timer = timer
    }

    private func tick() {
        let elapsed = DispatchTime.now().uptimeNanoseconds - started.uptimeNanoseconds
        let due = elapsed / 20_000_000
        // After a stall, send at most 100 ms at once.
        if due > sent + 5 { sent = due - 5 }
        while sent < due {
            sent += 1
            let frame = shared.withLock { s -> [Int16] in
                guard s.mic.count >= Self.upFrame else { s.sent += 1; return [] }
                let frame = Array(s.mic.prefix(Self.upFrame))
                s.mic.removeFirst(Self.upFrame)
                s.sent += 1
                if !s.muted { s.fromMic += 1 }
                return s.muted ? [] : frame
            }
            var bytes = Data(count: Self.upFrame * 2)
            if !frame.isEmpty {
                bytes.withUnsafeMutableBytes { raw in
                    let out = raw.bindMemory(to: Int16.self)
                    for i in 0 ..< Self.upFrame { out[i] = frame[i].littleEndian }
                }
            }
            onFrame(bytes)
        }
    }
}
