import AVFoundation
import CallKit
import Observation
import os
import UIKit

private let log = Logger(subsystem: "com.bentsignal.assistant.approver", category: "callkit")

/// Calls to Vera as real iOS calls (docs/assistant-call.md): CallKit's
/// outgoing call (the green pill, the lock screen, Bluetooth and car audio,
/// Recents), with `CallLink` as the line and `CallAudio` as the audio.
@MainActor
@Observable
final class CallManager: NSObject {
    enum Phase: Equatable {
        case idle
        case connecting
        case connected(since: Date)
        /// The link dropped; resuming within 20 s.
        case reconnecting(since: Date)
    }

    private(set) var phase: Phase = .idle
    /// Her state, as the PC's HUD shows it.
    private(set) var herState: String?
    private(set) var muted = false
    private(set) var speaker = false
    /// Why the last call failed, for the Call tab.
    var failure: String?
    /// Whom the call is with (her name at the PC).
    private(set) var name = "Vera"

    var isActive: Bool { phase != .idle }

    @ObservationIgnored private let provider: CXProvider
    @ObservationIgnored private let controller = CXCallController()
    @ObservationIgnored private var uuid: UUID?
    @ObservationIgnored private var link: CallLink?
    @ObservationIgnored private var audio: CallAudio?
    /// What the next `CXStartCallAction` dials.
    @ObservationIgnored private var dialing: (CallLink.Pairing, any ApprovalSigner, AuthSession?)?
    /// He hung up here: CallKit already knows.
    @ObservationIgnored private var endingLocally = false
    /// The simulator can't place CallKit calls: it runs the call without.
    @ObservationIgnored private var withoutCallKit = false

    override init() {
        let config = CXProviderConfiguration()
        config.supportsVideo = false
        config.maximumCallGroups = 1
        config.maximumCallsPerCallGroup = 1
        config.supportedHandleTypes = [.generic]
        config.includesCallsInRecents = true
        config.iconTemplateImageData = UIImage(named: "Mark")?.pngData()
        provider = CXProvider(configuration: config)
        super.init()
        provider.setDelegate(self, queue: nil)
    }

    // MARK: - Starting and ending

    /// Places the call. The start is signed with the pairing's key through
    /// `auth`, the lock's Face ID context.
    func call(pairing: Pairing, signer: any ApprovalSigner, auth: AuthSession?) {
        guard phase == .idle, let secret = Base64URL.decode(pairing.secret) else { return }
        failure = nil
        name = pairing.name
        dialing = (CallLink.Pairing(core: pairing.core, deviceId: pairing.deviceId, secret: secret, urls: pairing.urls), signer, auth)
        let uuid = UUID()
        self.uuid = uuid
        phase = .connecting
        // Ask for the mic before dialling, not halfway into the call.
        switch AVAudioApplication.shared.recordPermission {
        case .granted:
            place(uuid)
        case .denied:
            fail("Turn on the microphone for Assistant in Settings to call \(pairing.name).")
        default:
            AVAudioApplication.requestRecordPermission { granted in
                Task { @MainActor [weak self] in
                    guard let self, self.uuid == uuid, self.phase == .connecting else { return }
                    if granted {
                        self.place(uuid)
                    } else {
                        self.fail("Calls need the microphone.")
                    }
                }
            }
        }
    }

    private func place(_ uuid: UUID) {
        #if targetEnvironment(simulator)
        // The simulator places CallKit calls but never activates their audio,
        // and ends them when the app does: there the call runs without
        // CallKit (the link and the audio are the same).
        withoutCallKit = true
        begin()
        activateAudio()
        #else
        let start = CXStartCallAction(call: uuid, handle: CXHandle(type: .generic, value: name))
        controller.request(CXTransaction(action: start)) { [weak self] error in
            guard let error else { return }
            Task { @MainActor in
                log.error("CallKit refused the call: \(String(describing: error), privacy: .public)")
                self?.fail(error.localizedDescription)
            }
        }
        #endif
    }

    func hangUp() {
        guard let uuid, isActive else { return }
        if withoutCallKit {
            endLocally()
            return
        }
        controller.request(CXTransaction(action: CXEndCallAction(call: uuid))) { [weak self] error in
            guard error != nil else { return }
            Task { @MainActor in self?.endLocally() }
        }
    }

    func toggleMute() {
        guard let uuid, isActive else { return }
        if withoutCallKit {
            setMuted(!muted)
            return
        }
        controller.request(CXTransaction(action: CXSetMutedCallAction(call: uuid, muted: !muted))) { _ in }
    }

    func toggleSpeaker() {
        let on = !speaker
        do {
            try AVAudioSession.sharedInstance().overrideOutputAudioPort(on ? .speaker : .none)
            speaker = on
        } catch {
            log.error("speaker: \(String(describing: error), privacy: .public)")
        }
    }

    // MARK: - The call

    /// CallKit said go (or the simulator did): open the link.
    private func begin() {
        guard let (pairing, signer, auth) = dialing else { return }
        dialing = nil
        CallAudio.configureSession()
        // The uplink runs on its own queue: it reaches the link through a box.
        let box = OSAllocatedUnfairLock<CallLink?>(initialState: nil)
        let audio = CallAudio { frame in box.withLock { $0 }?.sendAudio(frame) }
        self.audio = audio
        let link = CallLink(
            pairing: pairing,
            signer: signer,
            auth: auth,
            onAudio: { pcm in audio.play(pcm) },
            onFlush: { audio.flush() },
            onEvent: { [weak self] event in self?.handle(event) }
        )
        self.link = link
        box.withLock { $0 = link }
        link.start()
    }

    private func handle(_ event: CallLink.Event) {
        guard let uuid else { return }
        switch event {
        case let .connected(name):
            if !name.isEmpty { self.name = name }
            phase = .connected(since: .now)
            // The stream never pauses: zeros until the mic runs.
            audio?.startUplink()
            if !withoutCallKit {
                provider.reportOutgoingCall(with: uuid, connectedAt: .now)
                let update = CXCallUpdate()
                update.remoteHandle = CXHandle(type: .generic, value: self.name)
                update.localizedCallerName = self.name
                update.hasVideo = false
                provider.reportCall(with: uuid, updated: update)
            }
        case .reconnecting:
            phase = .reconnecting(since: .now)
            herState = nil
        case .resumed:
            phase = .connected(since: connectedSince ?? .now)
        case let .state(state):
            herState = state
        case let .ended(reason):
            log.info("call ended: \(reason, privacy: .public)")
            if !withoutCallKit, !endingLocally {
                provider.reportCall(with: uuid, endedAt: .now, reason: reason == "lost" ? .failed : .remoteEnded)
            }
            tearDown()
        case let .failed(failure):
            log.error("call failed: \(String(describing: failure), privacy: .public)")
            fail(failure.errorDescription ?? "The call failed.")
        }
    }

    private var connectedSince: Date? {
        if case let .connected(since) = phase { return since }
        return nil
    }

    private func fail(_ text: String) {
        failure = text
        if let uuid, !withoutCallKit, !endingLocally {
            provider.reportCall(with: uuid, endedAt: .now, reason: .failed)
        }
        tearDown()
    }

    private func setMuted(_ on: Bool) {
        muted = on
        audio?.muted = on
        link?.setMuted(on)
    }

    /// He hung up (CallKit's end, or ours without CallKit).
    private func endLocally() {
        endingLocally = true
        link?.hangUp()
        tearDown()
    }

    private func activateAudio() {
        if withoutCallKit {
            try? AVAudioSession.sharedInstance().setActive(true)
        }
        do {
            try audio?.start()
        } catch {
            fail(error.localizedDescription)
        }
    }

    private func tearDown() {
        audio?.stop()
        if withoutCallKit {
            try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
        }
        audio = nil
        link = nil
        dialing = nil
        uuid = nil
        phase = .idle
        herState = nil
        muted = false
        speaker = false
        endingLocally = false
        withoutCallKit = false
    }
}

// The provider calls these on the main queue (`setDelegate(_:queue: nil)`).
extension CallManager: CXProviderDelegate {
    nonisolated func providerDidReset(_ provider: CXProvider) {
        MainActor.assumeIsolated { self.endLocally() }
    }

    nonisolated func provider(_ provider: CXProvider, perform action: CXStartCallAction) {
        nonisolated(unsafe) let action = action
        nonisolated(unsafe) let provider = provider
        let uuid = action.callUUID
        MainActor.assumeIsolated {
            guard uuid == self.uuid else {
                action.fail()
                return
            }
            provider.reportOutgoingCall(with: uuid, startedConnectingAt: .now)
            self.begin()
            action.fulfill()
        }
    }

    nonisolated func provider(_ provider: CXProvider, perform action: CXEndCallAction) {
        nonisolated(unsafe) let action = action
        MainActor.assumeIsolated {
            if action.callUUID == self.uuid { self.endLocally() }
            action.fulfill()
        }
    }

    nonisolated func provider(_ provider: CXProvider, perform action: CXSetMutedCallAction) {
        nonisolated(unsafe) let action = action
        let muted = action.isMuted
        MainActor.assumeIsolated {
            self.setMuted(muted)
            action.fulfill()
        }
    }

    nonisolated func provider(_ provider: CXProvider, didActivate audioSession: AVAudioSession) {
        MainActor.assumeIsolated { self.activateAudio() }
    }

    nonisolated func provider(_ provider: CXProvider, didDeactivate audioSession: AVAudioSession) {
        MainActor.assumeIsolated { self.audio?.stopEngine() }
    }
}
