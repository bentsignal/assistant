import CryptoKit
import Foundation
import LocalAuthentication

/// The phone approver's wire crypto, byte for byte the same as Core's
/// `assistant/core/src/security/phone/crypto.ts` (docs/assistant-security.md,
/// "The protocol (v1)"). The tests in ApproverTests pin both to Core's vectors.
///
/// - Every body is sealed with AES-256-GCM under a key derived (HKDF-SHA256)
///   from the pairing secret: base64url of `nonce(12) || ciphertext || tag(16)`,
///   AAD `assistant-approver/v1/<op>` (a reply's op ends in `/reply`).
/// - An approval is also an ECDSA P-256 / SHA-256 signature (DER) over
///   `approvalMessage`, made by a key that needs Face ID.
enum ApproverCrypto {
    static let protocolVersion = 1

    enum Failure: Error, Equatable {
        case badBase64
        case boxTooShort
    }

    /// The AES key for a pairing secret (32 random bytes).
    static func boxKey(secret: Data) -> SymmetricKey {
        HKDF<SHA256>.deriveKey(
            inputKeyMaterial: SymmetricKey(data: secret),
            salt: Data("assistant-approver".utf8),
            info: Data("v1 box".utf8),
            outputByteCount: 32
        )
    }

    static func aad(_ op: String) -> Data {
        Data("assistant-approver/v1/\(op)".utf8)
    }

    /// Seals `plaintext` (JSON bytes) for `op`. `nonce` is for tests only.
    static func seal(_ plaintext: Data, key: SymmetricKey, op: String, nonce: AES.GCM.Nonce = AES.GCM.Nonce()) throws -> String {
        let box = try AES.GCM.seal(plaintext, using: key, nonce: nonce, authenticating: aad(op))
        // `combined` is non-nil for the default 12-byte nonce.
        return Base64URL.encode(box.combined!)
    }

    /// Opens a box; throws when it wasn't sealed with this key for this op.
    static func open(_ box: String, key: SymmetricKey, op: String) throws -> Data {
        guard let raw = Base64URL.decode(box) else { throw Failure.badBase64 }
        guard raw.count >= 12 + 16 else { throw Failure.boxTooShort }
        let sealed = try AES.GCM.SealedBox(combined: raw)
        return try AES.GCM.open(sealed, using: key, authenticating: aad(op))
    }

    static func sha256Hex(_ text: String) -> String {
        SHA256.hash(data: Data(text.utf8)).map { String(format: "%02x", $0) }.joined()
    }

    /// The bytes an approval signs: what would run (its hash), which request
    /// (and its one-time nonce), on which Core and phone, and until when.
    static func approvalMessage(core: String, device: String, rid: String, nonce: String, expiresAt: Int64, action: String) -> Data {
        let lines = ["assistant-approval/v1", core, device, rid, nonce, String(expiresAt), sha256Hex(action)]
        return Data(lines.joined(separator: "\n").utf8)
    }

    /// 16 random bytes, base64url: a request's `n`.
    static func requestNonce() -> String {
        var bytes = [UInt8](repeating: 0, count: 16)
        for i in bytes.indices { bytes[i] = UInt8.random(in: .min ... .max) }
        return Base64URL.encode(Data(bytes))
    }
}

/// base64url without padding (Node's `"base64url"`); decoding accepts padding too.
enum Base64URL {
    static func encode(_ data: Data) -> String {
        data.base64EncodedString()
            .replacingOccurrences(of: "+", with: "-")
            .replacingOccurrences(of: "/", with: "_")
            .replacingOccurrences(of: "=", with: "")
    }

    static func decode(_ string: String) -> Data? {
        var s = string
            .replacingOccurrences(of: "-", with: "+")
            .replacingOccurrences(of: "_", with: "/")
            .replacingOccurrences(of: "=", with: "")
        if s.count % 4 == 1 { return nil }
        if s.count % 4 != 0 { s += String(repeating: "=", count: 4 - s.count % 4) }
        return Data(base64Encoded: s)
    }
}

/// Signs approvals. The app uses the Secure Enclave key (Face ID); tests and
/// the simulator, which has no Secure Enclave, use a software key.
protocol ApprovalSigner: Sendable {
    /// X9.63 (`0x04 || X || Y`, 65 bytes).
    var publicKeyX963: Data { get }
    /// An ECDSA P-256 / SHA-256 signature over `message`, DER. `session` is
    /// the context Face ID evaluated when the app was unlocked (AppLock).
    func sign(_ message: Data, session: AuthSession?) async throws -> Data
}

struct SoftwareSigner: ApprovalSigner {
    let key: P256.Signing.PrivateKey

    init(key: P256.Signing.PrivateKey = P256.Signing.PrivateKey()) {
        self.key = key
    }

    var publicKeyX963: Data { key.publicKey.x963Representation }

    func sign(_ message: Data, session: AuthSession?) async throws -> Data {
        try key.signature(for: message).derRepresentation
    }
}

/// The app's key in the Secure Enclave: usable only after Face ID, and void
/// once a new face is enrolled (`biometryCurrentSet`); then he pairs again.
/// Each signature uses the context Face ID evaluated when he unlocked the
/// app, so it doesn't ask again; once AppLock invalidates that context the
/// key needs Face ID again.
struct EnclaveSigner: ApprovalSigner {
    /// The key's `dataRepresentation`: an opaque handle only this phone's
    /// Secure Enclave can use.
    let keyData: Data
    let publicKeyX963: Data

    enum Failure: Error {
        case accessControl
    }

    static func create() throws -> EnclaveSigner {
        var error: Unmanaged<CFError>?
        guard let access = SecAccessControlCreateWithFlags(
            nil,
            kSecAttrAccessibleWhenPasscodeSetThisDeviceOnly,
            [.privateKeyUsage, .biometryCurrentSet],
            &error
        ) else {
            throw error?.takeRetainedValue() ?? Failure.accessControl
        }
        let key = try SecureEnclave.P256.Signing.PrivateKey(accessControl: access)
        return EnclaveSigner(keyData: key.dataRepresentation, publicKeyX963: key.publicKey.x963Representation)
    }

    func sign(_ message: Data, session: AuthSession?) async throws -> Data {
        // A nonisolated async func: this runs off the main thread. Without an
        // evaluated context (it shouldn't happen) the key asks for Face ID
        // itself.
        let key = try SecureEnclave.P256.Signing.PrivateKey(dataRepresentation: keyData, authenticationContext: session?.context)
        return try key.signature(for: message).derRepresentation
    }
}
