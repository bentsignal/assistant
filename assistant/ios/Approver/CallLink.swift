import CryptoKit
import Foundation
import os

private let log = Logger(subsystem: "com.bentsignal.assistant.approver", category: "call")

// The call protocol, v1 (docs/assistant-call.md).

struct CallHello: Codable, Equatable, Sendable {
    var ts: Int64
    var callId: String
    var nonce: String
    var expiresAt: Int64
}

/// A new call (`callId`, `signature`) or a resumed one (`resume`).
struct CallStart: Codable, Sendable {
    var ts: Int64
    var n: String
    var nonce: String
    var callId: String?
    var signature: String?
    var resume: String?
}

struct CallStartReply: Codable, Sendable {
    struct Stream: Codable, Sendable {
        var rate: Int
        var format: String
    }

    var ts: Int64
    var ok: Bool
    var callId: String?
    var name: String?
    var up: Stream?
    var down: Stream?
    var frameMs: Int?
    var error: String?
    var reason: String?
}

private struct Boxed: Codable {
    var box: String
}

/// Why a call didn't start, or stopped.
enum CallFailure: LocalizedError, Equatable {
    /// No address answered with a hello.
    case unreachable
    /// `410`: Core doesn't know this phone.
    case unpaired
    /// `call/start/reply` said no.
    case refused(error: String, reason: String?)
    /// The link dropped and didn't come back within the grace.
    case lost
    /// A message that didn't open or didn't follow the protocol.
    case protocolError(String)
    /// Signing the start failed (Face ID).
    case signing(String)

    var errorDescription: String? {
        switch self {
        case .unreachable: CoreError.unreachable.errorDescription
        case .unpaired: CoreError.unpaired.errorDescription
        case .lost: "The call dropped."
        case .protocolError: "The call didn't check out. Try again."
        case .signing(let text): text
        case let .refused(error, reason):
            switch error {
            case "busy": "Vera is already on a call."
            case "not ready": reason ?? "Vera isn't ready yet. Try again in a moment."
            case "listening off": "Listening is off at the PC. Turn it back on from the tray."
            case "bad signature": "Vera didn't accept this iPhone's signature. Unpair and pair again."
            case "expired": "The call took too long to start. Try again."
            case "unknown call": "The call ended."
            default: reason ?? "Vera couldn't take the call (\(error))."
            }
        }
    }
}

/// One call to Core over the phone port (docs/assistant-call.md): the
/// sealed handshake, the sealed frames both ways, and liveness. A dropped
/// leg (no frame for 2 s, or the socket closing without an `end`) is
/// resumed on a new socket within 20 s, or the call ends.
///
/// Everything here is thread-safe: audio comes and goes on the audio
/// threads (`sendAudio`, `onAudio`), the rest on the main actor.
final class CallLink: @unchecked Sendable {
    enum Event: Sendable {
        case connected(name: String)
        case reconnecting
        case resumed
        /// Her state (`listening`, `thinking`, `speaking`, …).
        case state(String)
        /// Core ended the call (`reason` from its `end`).
        case ended(reason: String)
        case failed(CallFailure)
    }

    struct Pairing: Sendable {
        var core: String
        var deviceId: String
        var secret: Data
        var urls: [String]
    }

    static let upRate = 16000
    static let downRate = 24000
    /// No frame for this long: the leg is lost.
    static let silenceLimit: TimeInterval = 2
    /// A lost call waits this long for a new leg.
    static let grace: TimeInterval = 20
    static let helloTimeout: TimeInterval = 4
    static let replyTimeout: TimeInterval = 6
    static let maxSkewMs: Int64 = 120_000

    private let pairing: Pairing
    private let signer: any ApprovalSigner
    private let auth: AuthSession?
    /// Her audio (s16le at 24 kHz), on the socket's thread.
    private let onAudio: @Sendable (Data) -> Void
    /// Drop her buffered audio.
    private let onFlush: @Sendable () -> Void
    /// Everything else, on the main actor.
    private let onEvent: @MainActor @Sendable (Event) -> Void

    private final class Leg: @unchecked Sendable {
        let task: URLSessionWebSocketTask
        let key: SymmetricKey
        var upSeq: UInt64 = 0
        var downSeq: UInt64 = 0
        var lastDown = Date()

        init(task: URLSessionWebSocketTask, key: SymmetricKey) {
            self.task = task
            self.key = key
        }
    }

    private struct State {
        var leg: Leg?
        var callId: String?
        var finished = false
        var lostSince: Date?
        var watchdog: Task<Void, Never>?
    }

    private let state = OSAllocatedUnfairLock(initialState: State())

    private static let session: URLSession = {
        let config = URLSessionConfiguration.ephemeral
        config.waitsForConnectivity = false
        config.timeoutIntervalForRequest = helloTimeout
        return URLSession(configuration: config)
    }()

    init(
        pairing: Pairing,
        signer: any ApprovalSigner,
        auth: AuthSession?,
        onAudio: @escaping @Sendable (Data) -> Void,
        onFlush: @escaping @Sendable () -> Void,
        onEvent: @escaping @MainActor @Sendable (Event) -> Void
    ) {
        self.pairing = pairing
        self.signer = signer
        self.auth = auth
        self.onAudio = onAudio
        self.onFlush = onFlush
        self.onEvent = onEvent
    }

    // MARK: - Lifecycle

    /// Opens the first leg: hello, the signed start, the reply.
    func start() {
        Task {
            do {
                let (leg, reply) = try await openLeg(resume: nil)
                let callId = reply.callId ?? ""
                let started = state.withLock { s -> Bool in
                    guard !s.finished else { return false }
                    s.leg = leg
                    s.callId = callId
                    return true
                }
                guard started else {
                    leg.task.cancel(with: .goingAway, reason: nil)
                    return
                }
                log.info("call \(callId, privacy: .public) up")
                emit(.connected(name: reply.name ?? ""))
                receive(on: leg)
                startWatchdog()
            } catch {
                log.error("call start: \(String(describing: error), privacy: .public)")
                finish(.failed(error as? CallFailure ?? .unreachable))
            }
        }
    }

    /// He hung up: `hangup`, then the socket closes.
    func hangUp() {
        let leg = state.withLock { s -> Leg? in
            guard !s.finished else { return nil }
            s.finished = true
            s.watchdog?.cancel()
            return s.leg
        }
        guard let leg else { return }
        send(control: ["t": "hangup"], on: leg) { _ in
            leg.task.cancel(with: .normalClosure, reason: nil)
        }
    }

    func setMuted(_ on: Bool) {
        guard let leg = state.withLock({ $0.leg }) else { return }
        send(control: ["t": "mute", "on": on], on: leg)
    }

    /// His audio: one frame (s16le at 16 kHz). Dropped while no leg is up.
    func sendAudio(_ pcm: Data) {
        guard let leg = state.withLock({ $0.finished ? nil : $0.leg }) else { return }
        send(kind: .audio, body: pcm, on: leg)
    }

    // MARK: - Legs

    private func openLeg(resume: String?) async throws -> (Leg, CallStartReply) {
        let (task, hello) = try await firstHello()
        do {
            var start = CallStart(ts: Clock.nowMs(), n: ApproverCrypto.requestNonce(), nonce: hello.nonce)
            if let resume {
                start.resume = resume
            } else {
                let message = CallCrypto.startMessage(core: pairing.core, device: pairing.deviceId, callId: hello.callId, nonce: hello.nonce, expiresAt: hello.expiresAt)
                do {
                    start.signature = Base64URL.encode(try await signer.sign(message, session: auth))
                } catch {
                    throw CallFailure.signing(AppModel.describe(error))
                }
                start.callId = hello.callId
            }
            let boxKey = ApproverCrypto.boxKey(secret: pairing.secret)
            let encoder = JSONEncoder()
            encoder.outputFormatting = [.withoutEscapingSlashes]
            let sealed = try ApproverCrypto.seal(encoder.encode(start), key: boxKey, op: "call/start")
            try await task.send(.string(String(decoding: try encoder.encode(Boxed(box: sealed)), as: UTF8.self)))

            let message = try await Self.receive(task, timeout: Self.replyTimeout)
            guard case let .string(text) = message,
                  let outer = try? JSONDecoder().decode(Boxed.self, from: Data(text.utf8)),
                  let plain = try? ApproverCrypto.open(outer.box, key: boxKey, op: "call/start/reply"),
                  let reply = try? JSONDecoder().decode(CallStartReply.self, from: plain),
                  abs(reply.ts - Clock.nowMs()) <= Self.maxSkewMs
            else { throw CallFailure.protocolError("start reply") }
            guard reply.ok else { throw CallFailure.refused(error: reply.error ?? "refused", reason: reply.reason) }
            guard reply.up?.rate ?? Self.upRate == Self.upRate, reply.down?.rate ?? Self.downRate == Self.downRate,
                  reply.up?.format ?? "s16le" == "s16le", reply.down?.format ?? "s16le" == "s16le"
            else { throw CallFailure.protocolError("audio format") }
            let callId = reply.callId ?? resume ?? hello.callId
            var answered = reply
            answered.callId = callId
            let key = CallCrypto.legKey(secret: pairing.secret, callId: callId, nonce: hello.nonce)
            return (Leg(task: task, key: key), answered)
        } catch {
            task.cancel(with: .goingAway, reason: nil)
            throw error
        }
    }

    /// Opens a socket to every address at once; the first hello wins.
    private func firstHello() async throws -> (URLSessionWebSocketTask, CallHello) {
        let deviceId = pairing.deviceId
        let targets = pairing.urls.compactMap { Self.callURL(base: $0, deviceId: deviceId) }.map { url in
            (url, Self.session.webSocketTask(with: url))
        }
        guard !targets.isEmpty else { throw CallFailure.unreachable }
        let boxKey = ApproverCrypto.boxKey(secret: pairing.secret)
        let winner = await withTaskGroup(of: (URLSessionWebSocketTask, CallHello?).self) { group -> (URLSessionWebSocketTask, CallHello)? in
            for (_, task) in targets {
                task.maximumMessageSize = 1 << 20
                task.resume()
                group.addTask {
                    guard let message = try? await Self.receive(task, timeout: Self.helloTimeout),
                          case let .string(text) = message,
                          let outer = try? JSONDecoder().decode(Boxed.self, from: Data(text.utf8)),
                          let plain = try? ApproverCrypto.open(outer.box, key: boxKey, op: "call/hello"),
                          let hello = try? JSONDecoder().decode(CallHello.self, from: plain)
                    else { return (task, nil) }
                    return (task, hello)
                }
            }
            for await (task, hello) in group {
                if let hello { return (task, hello) }
            }
            return nil
        }
        for (_, task) in targets where task !== winner?.0 {
            task.cancel(with: .goingAway, reason: nil)
        }
        if let winner { return winner }
        if targets.contains(where: { ($0.1.response as? HTTPURLResponse)?.statusCode == 410 }) { throw CallFailure.unpaired }
        throw CallFailure.unreachable
    }

    /// `http://host:port` → `ws://host:port/v1/call?id=<deviceId>`.
    static func callURL(base: String, deviceId: String) -> URL? {
        guard var parts = URLComponents(string: base) else { return nil }
        parts.scheme = parts.scheme == "https" ? "wss" : "ws"
        parts.path = (parts.path.hasSuffix("/") ? String(parts.path.dropLast()) : parts.path) + "/v1/call"
        parts.queryItems = [URLQueryItem(name: "id", value: deviceId)]
        return parts.url
    }

    private static func receive(_ task: URLSessionWebSocketTask, timeout: TimeInterval) async throws -> URLSessionWebSocketTask.Message {
        let timer = Task {
            try await Task.sleep(for: .seconds(timeout))
            task.cancel(with: .goingAway, reason: nil)
        }
        defer { timer.cancel() }
        return try await task.receive()
    }

    // MARK: - Frames

    private func receive(on leg: Leg) {
        Task.detached { [weak self] in
            while true {
                let message: URLSessionWebSocketTask.Message
                do {
                    message = try await leg.task.receive()
                } catch {
                    self?.lost(leg, why: "socket: \(error.localizedDescription)")
                    return
                }
                guard let self else { return }
                guard case let .data(frame) = message else { continue }
                let opened: (seq: UInt64, kind: UInt8, body: Data)
                do {
                    opened = try CallCrypto.openFrame(key: leg.key, dir: .down, frame: frame)
                } catch {
                    self.lost(leg, why: "a frame didn't open")
                    return
                }
                let inOrder = self.state.withLock { _ -> Bool in
                    guard opened.seq == leg.downSeq else { return false }
                    leg.downSeq += 1
                    leg.lastDown = Date()
                    return true
                }
                guard inOrder else {
                    self.lost(leg, why: "frame \(opened.seq) out of order")
                    return
                }
                switch CallCrypto.Kind(rawValue: opened.kind) {
                case .audio: self.onAudio(opened.body)
                case .control: self.control(opened.body, leg: leg)
                case nil: break
                }
            }
        }
    }

    private func control(_ body: Data, leg: Leg) {
        guard let json = try? JSONSerialization.jsonObject(with: body) as? [String: Any], let t = json["t"] as? String else { return }
        switch t {
        case "flush":
            onFlush()
        case "state":
            if let s = json["state"] as? String { emit(.state(s)) }
        case "end":
            let reason = json["reason"] as? String ?? "hangup"
            log.info("call ended by Core: \(reason, privacy: .public)")
            leg.task.cancel(with: .normalClosure, reason: nil)
            finish(.ended(reason: reason))
        default:
            break
        }
    }

    private func send(kind: CallCrypto.Kind, body: Data, on leg: Leg, done: (@Sendable (Error?) -> Void)? = nil) {
        // Sealing and handing the frame to the socket happen under the lock,
        // so frames go out in `seq` order.
        state.withLock { _ in
            do {
                let frame = try CallCrypto.sealFrame(key: leg.key, dir: .up, seq: leg.upSeq, kind: kind, body: body)
                leg.upSeq += 1
                leg.task.send(.data(frame)) { [weak self] error in
                    if let error { self?.lost(leg, why: "send: \(error.localizedDescription)") }
                    done?(error)
                }
            } catch {
                done?(error)
            }
        }
    }

    private func send(control: [String: Any], on leg: Leg, done: (@Sendable (Error?) -> Void)? = nil) {
        guard let body = try? JSONSerialization.data(withJSONObject: control) else { return }
        send(kind: .control, body: body, on: leg, done: done)
    }

    // MARK: - Liveness

    private func startWatchdog() {
        let task = Task.detached { [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(for: .milliseconds(250))
                guard let self else { return }
                let quiet = self.state.withLock { s -> Leg? in
                    guard let leg = s.leg, !s.finished, Date().timeIntervalSince(leg.lastDown) > Self.silenceLimit else { return nil }
                    return leg
                }
                if let quiet { self.lost(quiet, why: "no frame for 2 s") }
            }
        }
        state.withLock { $0.watchdog = task }
    }

    /// A leg dropped: she stops (her buffered audio goes), and a new leg
    /// resumes the call within the grace, or it ends.
    private func lost(_ leg: Leg, why: String) {
        let callId = state.withLock { s -> String? in
            guard !s.finished, s.leg === leg, let callId = s.callId else { return nil }
            s.leg = nil
            if s.lostSince == nil { s.lostSince = Date() }
            return callId
        }
        guard let callId else { return }
        log.info("call leg lost (\(why, privacy: .public)); resuming")
        leg.task.cancel(with: .goingAway, reason: nil)
        onFlush()
        emit(.reconnecting)
        Task { await self.resume(callId) }
    }

    private func resume(_ callId: String) async {
        while true {
            let since = state.withLock { $0.finished ? nil : $0.lostSince }
            guard let since else { return }
            if Date().timeIntervalSince(since) > Self.grace {
                finish(.failed(.lost))
                return
            }
            do {
                let (leg, _) = try await openLeg(resume: callId)
                let resumed = state.withLock { s -> Bool in
                    guard !s.finished else { return false }
                    s.leg = leg
                    s.lostSince = nil
                    return true
                }
                guard resumed else {
                    leg.task.cancel(with: .goingAway, reason: nil)
                    return
                }
                log.info("call \(callId, privacy: .public) resumed")
                emit(.resumed)
                receive(on: leg)
                return
            } catch CallFailure.refused(let error, let reason) {
                // "unknown call": it ended while we were away.
                finish(error == "unknown call" ? .failed(.lost) : .failed(.refused(error: error, reason: reason)))
                return
            } catch CallFailure.unpaired {
                finish(.failed(.unpaired))
                return
            } catch {
                try? await Task.sleep(for: .seconds(1))
            }
        }
    }

    /// The call is over on this side.
    private func finish(_ event: Event) {
        let leg = state.withLock { s -> Leg?? in
            guard !s.finished else { return nil }
            s.finished = true
            s.watchdog?.cancel()
            defer { s.leg = nil }
            return .some(s.leg)
        }
        guard let leg else { return }
        leg?.task.cancel(with: .goingAway, reason: nil)
        emit(event)
    }

    private func emit(_ event: Event) {
        let onEvent = onEvent
        Task { @MainActor in onEvent(event) }
    }
}
