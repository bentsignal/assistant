import CryptoKit
import Foundation

/// A call's wire crypto (docs/assistant-call.md, "The protocol (v1)"), byte
/// for byte Core's `callKey`, `sealFrame`, `openFrame` and `callMessage`
/// (`assistant/core/src/security/phone/crypto.ts`). CallTests pins both to
/// the doc's vectors.
///
/// - The handshake (`call/hello`, `call/start`, `call/start/reply`) is
///   sealed like the approver's bodies (`ApproverCrypto.seal`).
/// - Every frame after it is AES-256-GCM under the leg's key:
///   `seq (8, big-endian) || ciphertext || tag (16)`, the GCM nonce
///   `dir (4) || seq (8)`, AAD `assistant-call/v1`, plaintext
///   `kind (1) || body`.
enum CallCrypto {
    enum Direction: UInt32 {
        /// Phone → Core.
        case up = 1
        /// Core → phone.
        case down = 2
    }

    enum Kind: UInt8 {
        /// Mono s16le PCM at the direction's rate.
        case audio = 1
        /// UTF-8 JSON `{"t": …}`.
        case control = 2
    }

    enum Failure: Error, Equatable {
        case frameTooShort
    }

    static let aad = Data("assistant-call/v1".utf8)

    /// One leg's key: the pairing secret, the call's id, and the leg's hello nonce.
    static func legKey(secret: Data, callId: String, nonce: String) -> SymmetricKey {
        HKDF<SHA256>.deriveKey(
            inputKeyMaterial: SymmetricKey(data: secret),
            salt: Data("assistant-call".utf8),
            info: Data("v1 call\n\(callId)\n\(nonce)".utf8),
            outputByteCount: 32
        )
    }

    static func gcmNonce(_ dir: Direction, _ seq: UInt64) -> AES.GCM.Nonce {
        var bytes = Data(count: 12)
        withUnsafeBytes(of: dir.rawValue.bigEndian) { bytes.replaceSubrange(0 ..< 4, with: $0) }
        withUnsafeBytes(of: seq.bigEndian) { bytes.replaceSubrange(4 ..< 12, with: $0) }
        // 12 bytes is always a valid GCM nonce.
        return try! AES.GCM.Nonce(data: bytes)
    }

    /// A frame: one WebSocket binary message.
    static func sealFrame(key: SymmetricKey, dir: Direction, seq: UInt64, kind: Kind, body: Data) throws -> Data {
        var plain = Data([kind.rawValue])
        plain.append(body)
        let box = try AES.GCM.seal(plain, using: key, nonce: gcmNonce(dir, seq), authenticating: aad)
        var frame = Data(count: 8)
        withUnsafeBytes(of: seq.bigEndian) { frame.replaceSubrange(0 ..< 8, with: $0) }
        frame.append(box.ciphertext)
        frame.append(box.tag)
        return frame
    }

    /// Opens a frame; throws when it wasn't sealed with this key in this direction.
    static func openFrame(key: SymmetricKey, dir: Direction, frame: Data) throws -> (seq: UInt64, kind: UInt8, body: Data) {
        let raw = Data(frame)
        guard raw.count >= 8 + 1 + 16 else { throw Failure.frameTooShort }
        let seq = raw.prefix(8).reduce(UInt64(0)) { $0 << 8 | UInt64($1) }
        let box = try AES.GCM.SealedBox(
            nonce: gcmNonce(dir, seq),
            ciphertext: raw.subdata(in: 8 ..< raw.count - 16),
            tag: raw.suffix(16)
        )
        let plain = try AES.GCM.open(box, using: key, authenticating: aad)
        return (seq, plain[plain.startIndex], plain.dropFirst())
    }

    /// The bytes the phone signs (Face ID) to start a call.
    static func startMessage(core: String, device: String, callId: String, nonce: String, expiresAt: Int64) -> Data {
        Data(["assistant-call/v1", core, device, callId, nonce, String(expiresAt)].joined(separator: "\n").utf8)
    }
}
