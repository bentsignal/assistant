import AVFoundation
import CryptoKit
import LocalAuthentication
import Observation
import os
import SwiftUI
import UIKit
import UserNotifications

private let log = Logger(subsystem: "com.bentsignal.assistant.approver", category: "app")

@MainActor
@Observable
final class AppModel {
    static let shared = AppModel()

    struct Status: Equatable {
        var text: String
        var isError: Bool
    }

    enum AppTab: Hashable {
        case call
        case approvals
        case settings
    }

    /// What just happened, for a haptic.
    struct Feedback: Equatable {
        enum Kind { case approved, denied, failed }
        var kind: Kind
        var id = UUID()
    }

    private(set) var pairing: Pairing?
    private(set) var pending: [PendingRequest] = []
    private(set) var history: [HistoryItem] = []
    private(set) var isPairing = false
    private(set) var answering: Set<String> = []
    var status: Status?
    /// The request a notification tap opened.
    var focusRid: String?
    var tab: AppTab = .call
    private(set) var feedback: Feedback?
    /// Whether he's allowed notifications (nil until checked).
    private(set) var notificationsAllowed: Bool?
    var showScanner = false
    /// A pairing link that came while already paired: he confirms replacing it.
    var replacePairingURL: URL?
    /// `unpair` didn't reach Core: he decides whether to forget anyway.
    var unpairUnreached = false

    /// Face ID opens the app; while it's open, approving is a tap.
    let lock: AppLock
    /// Calling her (docs/assistant-call.md).
    let calls = CallManager()
    /// A call asked for while locked (from Recents or Siri): it starts once
    /// Face ID unlocks the app.
    private var callWhenUnlocked = false

    /// The device token iOS gave this launch, hex.
    private var apnsToken: String?
    private var tokenFailed = false
    private var syncing = false
    @ObservationIgnored private var pollTask: Task<Void, Never>?

    static var apnsEnv: String {
        #if DEBUG
        "development"
        #else
        "production"
        #endif
    }

    init(lock: AppLock = AppLock(), pairing: Pairing? = PairingStore.load()) {
        self.lock = lock
        self.pairing = pairing
        lock.onUnlock = { [weak self] in
            Task { await self?.sync() }
            self?.startPolling()
            if self?.callWhenUnlocked == true {
                self?.callWhenUnlocked = false
                self?.requestCall()
            }
        }
        lock.onLock = { [weak self] in
            self?.pollTask?.cancel()
            self?.dropShown()
        }
    }

    /// Paired and locked: only the lock screen shows.
    var isLocked: Bool { pairing != nil && !lock.isUnlocked }

    func scenePhaseChanged(_ phase: ScenePhase) {
        lock.scenePhaseChanged(phase, canPrompt: pairing != nil)
        if phase == .active, lock.isUnlocked {
            Task { await sync() }
            startPolling()
        }
        if phase == .active { Task { await refreshNotificationSettings() } }
    }

    func refreshNotificationSettings() async {
        let settings = await UNUserNotificationCenter.current().notificationSettings()
        notificationsAllowed = [.authorized, .provisional, .ephemeral].contains(settings.authorizationStatus)
    }

    /// Locked: nothing it showed stays in memory (the next unlock fetches it
    /// again). A request a notification opened stays the focus.
    private func dropShown() {
        pending = []
        history = []
        status = nil
        showScanner = false
        unpairUnreached = false
    }

    var herName: String { pairing?.name ?? "Vera" }

    // MARK: - Pairing

    func open(_ url: URL) {
        guard PairingOffer.isPairingLink(url.absoluteString) else { return }
        showScanner = false
        if pairing != nil {
            replacePairingURL = url
        } else {
            Task { await pair(url) }
        }
    }

    func scanned(_ text: String) {
        guard let url = URL(string: text) else { return }
        open(url)
    }

    func startScan() async {
        if AVCaptureDevice.authorizationStatus(for: .video) == .notDetermined {
            _ = await AVCaptureDevice.requestAccess(for: .video)
        }
        status = nil
        showScanner = true
    }

    func pair(_ url: URL) async {
        guard !isPairing else { return }
        isPairing = true
        defer { isPairing = false }
        status = nil
        do {
            let offer = try PairingOffer.parse(url)
            guard let secret = Base64URL.decode(offer.secret) else { throw PairingOffer.ParseError.notAPairingLink }

            let kind: Pairing.KeyKind
            let keyData: Data
            let publicKey: Data
            #if targetEnvironment(simulator)
            // The simulator has no real Secure Enclave or Face ID.
            let key = P256.Signing.PrivateKey()
            (kind, keyData, publicKey) = (.software, key.rawRepresentation, key.publicKey.x963Representation)
            #else
            let signer: EnclaveSigner
            do {
                signer = try EnclaveSigner.create()
            } catch {
                log.error("Secure Enclave key: \(String(describing: error), privacy: .public)")
                throw PairingFailure.noFaceID
            }
            (kind, keyData, publicKey) = (.secureEnclave, signer.keyData, signer.publicKeyX963)
            #endif

            let token = await requestPushToken()
            let body = PairRequest(
                ts: Clock.nowMs(),
                n: ApproverCrypto.requestNonce(),
                device: DeviceInfo(
                    name: UIDevice.current.name,
                    publicKey: Base64URL.encode(publicKey),
                    apnsToken: token,
                    apnsEnv: Self.apnsEnv
                )
            )
            let (reply, winner) = try await CoreClient.send(op: "pair", id: offer.code, body: body, secret: secret, urls: offer.urls)
            guard let deviceId = reply.deviceId, !deviceId.isEmpty, reply.core == offer.core else { throw CoreError.badReply }

            let paired = Pairing(
                core: offer.core,
                deviceId: deviceId,
                name: reply.name ?? offer.name,
                urls: Self.winnerFirst(offer.urls, winner),
                secret: offer.secret,
                keyKind: kind,
                key: Base64URL.encode(keyData),
                publicKey: Base64URL.encode(publicKey),
                apnsToken: token
            )
            try PairingStore.save(paired)
            pairing = paired
            pending = []
            history = []
            isPairing = false
            // A new key: Face ID opens the app from now on.
            if lock.isUnlocked { await sync() } else { await lock.unlock() }
        } catch {
            log.error("pair: \(String(describing: error), privacy: .public)")
            status = Status(text: Self.describe(error), isError: true)
        }
    }

    enum PairingFailure: LocalizedError {
        case noFaceID

        var errorDescription: String? {
            "Approving needs Face ID. Set it up on this phone, then pair again."
        }
    }

    func confirmReplacePairing() {
        guard let url = replacePairingURL else { return }
        replacePairingURL = nil
        Task { await pair(url) }
    }

    func unpair() async {
        guard let paired = pairing else { return }
        do {
            _ = try await send("unpair", EmptyRequest(ts: Clock.nowMs(), n: ApproverCrypto.requestNonce()), paired)
            forget()
        } catch CoreError.unpaired {
            forget()
        } catch {
            unpairUnreached = true
        }
    }

    func forget() {
        // The next pairing ends with Face ID.
        lock.lock()
        PairingStore.clear()
        pairing = nil
        pending = []
        history = []
        focusRid = nil
        status = nil
        unpairUnreached = false
    }

    // MARK: - Calls

    /// Calls her: the start is signed with the pairing's key, so the app
    /// must be unlocked (Face ID) first.
    func requestCall() {
        guard let pairing, !calls.isActive else { return }
        tab = .call
        guard lock.isUnlocked else {
            callWhenUnlocked = true
            Task { await lock.unlock() }
            return
        }
        do {
            calls.call(pairing: pairing, signer: try Self.signer(for: pairing), auth: lock.session)
        } catch {
            calls.failure = Self.describe(error)
        }
    }

    // MARK: - Requests

    /// While it's open and unlocked, it asks every 10 s too, so a request
    /// shows even when no push came (no APNs key, or the push was missed).
    private func startPolling() {
        pollTask?.cancel()
        pollTask = Task { [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(for: .seconds(10))
                guard !Task.isCancelled, let self, self.lock.isUnlocked else { return }
                await self.sync()
            }
        }
    }

    func sync() async {
        guard let paired = pairing, lock.isUnlocked, !syncing, !isPairing else { return }
        syncing = true
        defer { syncing = false }
        let newToken = apnsToken.flatMap { $0 != paired.apnsToken ? $0 : nil }
        do {
            let (reply, _) = try await send("sync", SyncRequest(ts: Clock.nowMs(), n: ApproverCrypto.requestNonce(), apnsToken: newToken), paired)
            pending = (reply.pending ?? []).sorted { $0.at < $1.at }
            history = reply.history ?? []
            update { p in
                if let name = reply.name, !name.isEmpty { p.name = name }
                if let newToken { p.apnsToken = newToken }
            }
            if status?.isError == true { status = nil }
        } catch {
            fail(error)
        }
    }

    func approve(_ request: PendingRequest) async {
        guard let paired = pairing, lock.isUnlocked, !answering.contains(request.rid) else { return }
        answering.insert(request.rid)
        defer { answering.remove(request.rid) }
        do {
            let signer = try Self.signer(for: paired)
            let message = ApproverCrypto.approvalMessage(
                core: paired.core,
                device: paired.deviceId,
                rid: request.rid,
                nonce: request.nonce,
                expiresAt: request.expiresAt,
                action: request.action
            )
            // The context Face ID evaluated at unlock: no new prompt.
            let signature = try await signer.sign(message, session: lock.session)
            let body = AnswerRequest(
                ts: Clock.nowMs(),
                n: ApproverCrypto.requestNonce(),
                rid: request.rid,
                decision: "approved",
                signature: Base64URL.encode(signature)
            )
            let (reply, _) = try await send("answer", body, paired)
            pending.removeAll { $0.rid == request.rid }
            feedback = Feedback(kind: .approved)
            if !lock.isUnlocked {
                status = nil
            } else if let until = reply.until {
                let time = Date(timeIntervalSince1970: TimeInterval(until) / 1000).formatted(date: .omitted, time: .shortened)
                status = Status(text: "Approved until \(time).", isError: false)
            } else {
                status = nil
            }
        } catch let error as LAError where [.userCancel, .appCancel, .systemCancel].contains(error.code) {
            return
        } catch {
            // Locked while signing: the context was invalidated on purpose.
            if !lock.isUnlocked { return }
            fail(error)
            feedback = Feedback(kind: .failed)
        }
        if focusRid == request.rid { focusRid = nil }
        await sync()
    }

    func deny(_ request: PendingRequest) async {
        guard let paired = pairing, lock.isUnlocked, !answering.contains(request.rid) else { return }
        answering.insert(request.rid)
        defer { answering.remove(request.rid) }
        do {
            let body = AnswerRequest(ts: Clock.nowMs(), n: ApproverCrypto.requestNonce(), rid: request.rid, decision: "denied", signature: nil)
            _ = try await send("answer", body, paired)
            pending.removeAll { $0.rid == request.rid }
            feedback = Feedback(kind: .denied)
            status = nil
        } catch {
            fail(error)
            feedback = Feedback(kind: .failed)
        }
        if focusRid == request.rid { focusRid = nil }
        await sync()
    }

    func isAnswering(_ request: PendingRequest) -> Bool { answering.contains(request.rid) }

    // MARK: - Push

    /// At launch: keeps the token fresh once he's allowed notifications.
    func registerForPushIfAllowed() async {
        let settings = await UNUserNotificationCenter.current().notificationSettings()
        if [.authorized, .provisional, .ephemeral].contains(settings.authorizationStatus) {
            UIApplication.shared.registerForRemoteNotifications()
        }
    }

    func didRegister(token: Data) {
        let hex = token.map { String(format: "%02x", $0) }.joined()
        apnsToken = hex
        if let pairing, pairing.apnsToken != hex {
            Task { await sync() }
        }
    }

    func didFailToRegister() {
        tokenFailed = true
    }

    /// Locked, the request shows once Face ID unlocks the app.
    func openedFromPush(core: String?, rid: String?) async {
        guard let pairing, core == nil || core == pairing.core else { return }
        focusRid = rid
        tab = .approvals
        await sync()
    }

    /// Asks for notifications and waits briefly for the token; `""` when he
    /// declines or it doesn't come.
    private func requestPushToken() async -> String {
        let granted = (try? await UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound, .badge])) ?? false
        guard granted else { return "" }
        tokenFailed = false
        UIApplication.shared.registerForRemoteNotifications()
        for _ in 0 ..< 80 {
            if let apnsToken { return apnsToken }
            if tokenFailed { return "" }
            try? await Task.sleep(for: .milliseconds(100))
        }
        return ""
    }

    // MARK: - Helpers

    private func send<Body: Encodable & Sendable>(_ op: String, _ body: Body, _ paired: Pairing) async throws -> (Reply, String) {
        guard let secret = Base64URL.decode(paired.secret) else { throw CoreError.unpaired }
        let (reply, winner) = try await CoreClient.send(op: op, id: paired.deviceId, body: body, secret: secret, urls: paired.urls)
        update { $0.urls = Self.winnerFirst($0.urls, winner) }
        return (reply, winner)
    }

    /// Changes the stored pairing, if it's still the same one.
    private func update(_ change: (inout Pairing) -> Void) {
        guard var p = pairing else { return }
        let before = p
        change(&p)
        guard p != before else { return }
        try? PairingStore.save(p)
        pairing = p
    }

    private func fail(_ error: Error) {
        log.error("\(String(describing: error), privacy: .public)")
        if case CoreError.unpaired = error {
            forget()
            status = Status(text: "Vera forgot this phone. Pair again to approve.", isError: true)
            return
        }
        status = Status(text: Self.describe(error), isError: true)
    }

    static func signer(for pairing: Pairing) throws -> any ApprovalSigner {
        guard let key = Base64URL.decode(pairing.key), let publicKey = Base64URL.decode(pairing.publicKey) else {
            throw CoreError.badReply
        }
        switch pairing.keyKind {
        case .secureEnclave: return EnclaveSigner(keyData: key, publicKeyX963: publicKey)
        case .software: return SoftwareSigner(key: try P256.Signing.PrivateKey(rawRepresentation: key))
        }
    }

    static func winnerFirst(_ urls: [String], _ winner: String) -> [String] {
        guard urls.contains(winner) else { return urls }
        return [winner] + urls.filter { $0 != winner }
    }

    nonisolated static func describe(_ error: Error) -> String {
        if case CoreError.refused(let reason) = error {
            switch reason {
            case "expired": return "That request expired."
            case "unknown request": return "That request is gone."
            case "bad signature": return "Vera didn't accept this phone's signature. Unpair and pair again."
            default: return "Vera said: \(reason)."
            }
        }
        if let error = error as? LAError {
            switch error.code {
            case .biometryNotEnrolled: return "Set up Face ID to approve."
            case .biometryLockout: return "Face ID is locked. Unlock your phone with its passcode, then try again."
            case .biometryNotAvailable: return "Face ID isn't available for Assistant. Allow it in Settings."
            default: return "Face ID didn't work. Try again."
            }
        }
        if let error = error as? LocalizedError, let text = error.errorDescription { return text }
        if error is CryptoKitError { return "This phone's key no longer works (Face ID changed?). Unpair and pair again." }
        return "Something went wrong: \(error.localizedDescription)"
    }
}
