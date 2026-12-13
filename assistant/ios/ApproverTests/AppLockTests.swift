import LocalAuthentication
import SwiftUI
import XCTest
@testable import Approver

/// Face ID opens the app; leaving it, the phone locking, or 30 minutes
/// without a touch locks it again and drops the evaluated context.
@MainActor
final class AppLockTests: XCTestCase {
    struct FakeFaceID: Unlocker {
        var cancel = false

        func unlock(reason: String) async throws -> AuthSession? {
            if cancel { throw LAError(.userCancel) }
            return AuthSession(context: LAContext())
        }
    }

    /// Face ID that waits until the test lets it pass.
    final class GatedFaceID: Unlocker, @unchecked Sendable {
        private let passes: AsyncStream<Void>
        private let continuation: AsyncStream<Void>.Continuation

        init() {
            (passes, continuation) = AsyncStream.makeStream()
        }

        func pass() { continuation.yield() }

        func unlock(reason: String) async throws -> AuthSession? {
            for await _ in passes { break }
            return AuthSession(context: LAContext())
        }
    }

    private func waitUntil(_ condition: () -> Bool) async {
        for _ in 0 ..< 1000 where !condition() {
            await Task.yield()
        }
        XCTAssertTrue(condition())
    }

    final class Clock {
        var now = Date(timeIntervalSince1970: 1_765_650_000)
    }

    func testLocksOnBackground() async {
        let lock = AppLock(unlocker: FakeFaceID())
        var locks = 0
        lock.onLock = { locks += 1 }

        await lock.unlock()
        XCTAssertEqual(lock.state, .unlocked)
        XCTAssertNotNil(lock.session)

        lock.scenePhaseChanged(.background, canPrompt: true)
        XCTAssertEqual(lock.state, .locked)
        XCTAssertNil(lock.session, "the context approvals sign with is gone")
        XCTAssertEqual(locks, 1)
    }

    func testModelShowsNothingOnceBackgrounded() async {
        let model = AppModel(lock: AppLock(unlocker: FakeFaceID()), pairing: Self.pairing)
        XCTAssertTrue(model.isLocked, "starts locked")
        await model.lock.unlock()
        XCTAssertFalse(model.isLocked)

        model.scenePhaseChanged(.inactive)
        XCTAssertTrue(model.isLocked)
        XCTAssertTrue(model.pending.isEmpty)
        XCTAssertTrue(model.history.isEmpty)
        XCTAssertNil(model.status)
    }

    func testFaceIDSheetDoesNotLockButLeavingDoes() async {
        let faceID = GatedFaceID()
        let lock = AppLock(unlocker: faceID)
        var unlocking = Task { await lock.unlock() }
        await waitUntil { lock.state == .unlocking }
        // Face ID's sheet makes the app inactive while it's up.
        lock.scenePhaseChanged(.inactive, canPrompt: true)
        XCTAssertEqual(lock.state, .unlocking)
        faceID.pass()
        await unlocking.value
        XCTAssertEqual(lock.state, .unlocked)

        // He leaves the app while Face ID is up: it stays locked.
        lock.lock()
        unlocking = Task { await lock.unlock() }
        await waitUntil { lock.state == .unlocking }
        lock.scenePhaseChanged(.background, canPrompt: true)
        faceID.pass()
        await unlocking.value
        XCTAssertEqual(lock.state, .locked)
        XCTAssertNil(lock.session)
    }

    func testCancelledFaceIDStaysLockedWithoutAskingAgain() async {
        let lock = AppLock(unlocker: FakeFaceID(cancel: true))
        await lock.unlock()
        XCTAssertEqual(lock.state, .locked)
        XCTAssertNil(lock.failure, "cancelling isn't an error")
    }

    func testLocksAfterThirtyIdleMinutes() async {
        let clock = Clock()
        let lock = AppLock(unlocker: FakeFaceID(), now: { clock.now })
        await lock.unlock()

        clock.now += 29 * 60
        lock.touched()
        clock.now += 29 * 60
        lock.checkIdle()
        XCTAssertEqual(lock.state, .unlocked, "a touch restarts the clock")

        clock.now += 60
        lock.checkIdle()
        XCTAssertEqual(lock.state, .locked)
        XCTAssertNil(lock.session)
    }

    static let pairing = Pairing(
        core: "0123456789abcdef",
        deviceId: "d1",
        name: "Vera",
        urls: [],
        secret: Base64URL.encode(Data(0 ..< 32)),
        keyKind: .software,
        key: Base64URL.encode(Data(0 ..< 32)),
        publicKey: "",
        apnsToken: ""
    )
}
