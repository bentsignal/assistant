import Foundation
import LocalAuthentication
import Observation
import SwiftUI

/// The app's lock: Face ID opens it, and while it's open an approval is a tap.
///
/// Unlocking evaluates one `LAContext` with Face ID. Every approval passes
/// that context to the Secure Enclave key (`authenticationContext`, i.e.
/// `kSecUseAuthenticationContext`), so the key, which still needs Face ID
/// (`biometryCurrentSet`), signs without asking again. Locking invalidates
/// the context: after that the key needs a new Face ID.
///
/// It locks when the app leaves the foreground (resign active, background),
/// when the phone locks, and after `idleLimit` with no touch. Locked, the
/// app shows nothing but the lock screen.
@MainActor
@Observable
final class AppLock {
    enum State: Equatable {
        case locked
        /// Face ID is up.
        case unlocking
        case unlocked
    }

    /// 30 minutes in the foreground with no touch.
    static let idleLimit: TimeInterval = 30 * 60

    private(set) var state: State = .locked
    /// Why the last unlock failed, for the lock screen.
    private(set) var failure: String?
    /// The evaluated context approvals sign with; nil while locked (and on
    /// the simulator, which has no Face ID).
    private(set) var session: AuthSession?

    /// Called once unlocked (the app then fetches what's waiting).
    @ObservationIgnored var onUnlock: (() -> Void)?
    /// Called when it locks (the app then drops what it showed).
    @ObservationIgnored var onLock: (() -> Void)?

    @ObservationIgnored private let unlocker: any Unlocker
    @ObservationIgnored private let now: () -> Date
    @ObservationIgnored private var lastActivity: Date
    /// Ask for Face ID by itself the next time the app comes to the front:
    /// at launch and after it locked, but not after he cancelled Face ID
    /// (which brings the app back to the front too).
    @ObservationIgnored private var promptWhenActive = true
    @ObservationIgnored private var idleTask: Task<Void, Never>?

    init(unlocker: any Unlocker = FaceIDUnlocker(), now: @escaping () -> Date = Date.init) {
        self.unlocker = unlocker
        self.now = now
        lastActivity = now()
    }

    var isUnlocked: Bool { state == .unlocked }

    /// The scene's phase changed. `canPrompt` is false while there's nothing
    /// to unlock (not paired).
    func scenePhaseChanged(_ phase: ScenePhase, canPrompt: Bool) {
        switch phase {
        case .background:
            lock()
        case .inactive:
            // Face ID's own sheet makes the app inactive: not a reason to lock.
            if state != .unlocking { lock() }
        case .active:
            checkIdle()
            if state == .locked, promptWhenActive, canPrompt {
                Task { await unlock() }
            }
        @unknown default:
            lock()
        }
    }

    /// Face ID, then unlocked.
    func unlock() async {
        guard state == .locked else { return }
        state = .unlocking
        failure = nil
        promptWhenActive = false
        do {
            let session = try await unlocker.unlock(reason: "Unlock to see what Vera asks.")
            // Locked again while Face ID was up (he left the app).
            guard state == .unlocking else {
                session?.invalidate()
                return
            }
            self.session = session
            state = .unlocked
            lastActivity = now()
            startIdleTimer()
            onUnlock?()
        } catch {
            if state == .unlocking { state = .locked }
            if let error = error as? LAError, [.userCancel, .appCancel, .systemCancel].contains(error.code) { return }
            failure = AppModel.describe(error)
        }
    }

    /// Locks now; the context is invalidated so the key needs Face ID again.
    func lock() {
        idleTask?.cancel()
        idleTask = nil
        session?.invalidate()
        session = nil
        promptWhenActive = true
        guard state != .locked else { return }
        state = .locked
        onLock?()
    }

    /// He touched the screen.
    func touched() {
        lastActivity = now()
    }

    /// Locks if he hasn't touched it for `idleLimit`.
    func checkIdle() {
        guard state == .unlocked, now().timeIntervalSince(lastActivity) >= Self.idleLimit else { return }
        lock()
    }

    private func startIdleTimer() {
        idleTask?.cancel()
        idleTask = Task { [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(for: .seconds(15))
                guard !Task.isCancelled, let self else { return }
                self.checkIdle()
            }
        }
    }
}

/// An evaluated `LAContext`. `LAContext` isn't marked `Sendable`; this only
/// carries it to the signer (off the main thread) and invalidates it.
final class AuthSession: @unchecked Sendable {
    let context: LAContext

    init(context: LAContext) {
        self.context = context
    }

    func invalidate() {
        context.invalidate()
    }
}

protocol Unlocker: Sendable {
    /// Asks for Face ID; the evaluated context, or nil where there's no
    /// Face ID to ask (the simulator).
    func unlock(reason: String) async throws -> AuthSession?
}

struct FaceIDUnlocker: Unlocker {
    func unlock(reason: String) async throws -> AuthSession? {
        let context = LAContext()
        context.localizedReason = reason
        context.localizedCancelTitle = "Cancel"
        // The key needs biometry: a passcode wouldn't open it.
        context.localizedFallbackTitle = ""
        #if targetEnvironment(simulator)
        var error: NSError?
        guard context.canEvaluatePolicy(.deviceOwnerAuthenticationWithBiometrics, error: &error) else { return nil }
        #endif
        try await context.evaluatePolicy(.deviceOwnerAuthenticationWithBiometrics, localizedReason: reason)
        return AuthSession(context: context)
    }
}
