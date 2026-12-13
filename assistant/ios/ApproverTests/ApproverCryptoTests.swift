import CryptoKit
import XCTest
@testable import Approver

/// Core's vectors (assistant/core/src/security/phone/crypto.ts): both sides
/// must agree byte for byte.
final class ApproverCryptoTests: XCTestCase {
    let secret = Base64URL.decode("AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8")!

    func testSecretDecodes() {
        XCTAssertEqual(secret, Data(0 ..< 32))
    }

    func testBoxKey() {
        let key = ApproverCrypto.boxKey(secret: secret)
        let hex = key.withUnsafeBytes { Data($0) }.map { String(format: "%02x", $0) }.joined()
        XCTAssertEqual(hex, "6abaca9158d079c1694d7327d000f849940c5fbc89aa424d42907e462d179410")
    }

    func testOpensCoresBox() throws {
        let key = ApproverCrypto.boxKey(secret: secret)
        let box = "oKGio6SlpqeoqaqroivUVEHUY77JXbSqT3DFr4toDOYeahNzpTj8a6rtq9bCdLIoOzvbLGFCsCY1RgrRHqJVH0obNm0e1hpDcjynRUOyVwPuwAQCUjl2-bWpboBVmOLDOeiVkZ-dQshPBdzC"
        let plain = try ApproverCrypto.open(box, key: key, op: "answer")
        let got = try XCTUnwrap(JSONSerialization.jsonObject(with: plain) as? NSDictionary)
        let want: NSDictionary = ["ts": 1765650000000 as Int64, "n": "AAECAwQFBgcICQoLDA0ODw", "rid": "r1", "decision": "denied"]
        XCTAssertEqual(got, want)

        // The AAD names the op: the same box doesn't open as another one.
        XCTAssertThrowsError(try ApproverCrypto.open(box, key: key, op: "answer/reply"))
        XCTAssertThrowsError(try ApproverCrypto.open(box, key: key, op: "sync"))
    }

    func testRoundTrip() throws {
        let key = ApproverCrypto.boxKey(secret: secret)
        let plain = Data(#"{"ts":1765650000000,"n":"abc","rid":"r9","decision":"approved"}"#.utf8)
        let box = try ApproverCrypto.seal(plain, key: key, op: "answer")
        let raw = try XCTUnwrap(Base64URL.decode(box))
        XCTAssertEqual(raw.count, 12 + plain.count + 16)
        XCTAssertEqual(try ApproverCrypto.open(box, key: key, op: "answer"), plain)
        XCTAssertThrowsError(try ApproverCrypto.open(box, key: key, op: "answer/reply"))
        XCTAssertThrowsError(try ApproverCrypto.open(box, key: ApproverCrypto.boxKey(secret: Data(repeating: 7, count: 32)), op: "answer"))
        XCTAssertFalse(box.contains("="))
        XCTAssertFalse(box.contains("+"))
        XCTAssertFalse(box.contains("/"))
    }

    func testFixedNonceMatchesLayout() throws {
        // nonce(12) || ciphertext || tag(16), the nonce first, as Core reads it.
        let key = ApproverCrypto.boxKey(secret: secret)
        let nonceBytes = Data((0xA0 ... 0xAB).map { UInt8($0) })
        let box = try ApproverCrypto.seal(Data("{}".utf8), key: key, op: "sync", nonce: AES.GCM.Nonce(data: nonceBytes))
        XCTAssertEqual(Base64URL.decode(box)?.prefix(12), nonceBytes)
    }

    func testApprovalMessage() {
        let message = ApproverCrypto.approvalMessage(
            core: "c0ffee0123456789",
            device: "d1d2d3d4d5d6d7d8",
            rid: "a1b2c3d4e5f6",
            nonce: "bm9uY2Vub25jZW5vbmNl",
            expiresAt: 1765650120000,
            action: "send an email with freemail"
        )
        let want = "assistant-approval/v1\nc0ffee0123456789\nd1d2d3d4d5d6d7d8\na1b2c3d4e5f6\nbm9uY2Vub25jZW5vbmNl\n1765650120000\n571b04aeef32b964d9785386db34a302ce8bea06ac6cefdd6c3e464010e64e87"
        XCTAssertEqual(String(decoding: message, as: UTF8.self), want)
        XCTAssertEqual(message, Data(want.utf8))
    }

    func testVerifiesCoresSignature() throws {
        let message = ApproverCrypto.approvalMessage(
            core: "c0ffee0123456789", device: "d1d2d3d4d5d6d7d8", rid: "a1b2c3d4e5f6",
            nonce: "bm9uY2Vub25jZW5vbmNl", expiresAt: 1765650120000, action: "send an email with freemail"
        )
        let publicKey = try P256.Signing.PublicKey(x963Representation: XCTUnwrap(Base64URL.decode(
            "BDqR85X-P18DQ-JILPSvSjpgfe0jIOKt6sb-d3H2p9iSOKY4LOaucws3cusV8ZArDxA2A-qgS37IwUJfgWv3xZ4"
        )))
        let signature = try P256.Signing.ECDSASignature(derRepresentation: XCTUnwrap(Base64URL.decode(
            "MEUCIGPvWI2UjJjA7xc2z_ObDwRwvBkcDZOiAqfXScH7Txp7AiEAytZhoP6SysS9uYliXE8-A6cPJTfCSB5NTMVxLnou9PU"
        )))
        XCTAssertTrue(publicKey.isValidSignature(signature, for: message))

        var tampered = message
        tampered[tampered.count - 1] ^= 1
        XCTAssertFalse(publicKey.isValidSignature(signature, for: tampered))
    }

    func testSoftwareSignerProducesWhatCoreVerifies() async throws {
        let signer = SoftwareSigner()
        XCTAssertEqual(signer.publicKeyX963.count, 65)
        XCTAssertEqual(signer.publicKeyX963.first, 4)
        let message = ApproverCrypto.approvalMessage(core: "c", device: "d", rid: "r", nonce: "n", expiresAt: 1, action: "a")
        let der = try await signer.sign(message, reason: "test")
        let publicKey = try P256.Signing.PublicKey(x963Representation: signer.publicKeyX963)
        XCTAssertTrue(try publicKey.isValidSignature(P256.Signing.ECDSASignature(derRepresentation: der), for: message))
    }

    func testRequestNonce() {
        let n = ApproverCrypto.requestNonce()
        XCTAssertEqual(Base64URL.decode(n)?.count, 16)
        XCTAssertNotEqual(n, ApproverCrypto.requestNonce())
    }

    func testPairingLink() throws {
        let offer: [String: Any] = [
            "v": 1, "core": "c0ffee0123456789", "name": "Vera",
            "urls": ["http://192.168.1.20:7317", "http://winserve.local:7317"],
            "code": "0123456789abcdef", "secret": "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8",
            "exp": 1765650300000 as Int64,
        ]
        let p = Base64URL.encode(try JSONSerialization.data(withJSONObject: offer))
        let url = try XCTUnwrap(URL(string: "assistant-approver://pair?p=\(p)"))
        let parsed = try PairingOffer.parse(url, now: Date(timeIntervalSince1970: 1765650000))
        XCTAssertEqual(parsed.core, "c0ffee0123456789")
        XCTAssertEqual(parsed.urls.count, 2)
        XCTAssertThrowsError(try PairingOffer.parse(url, now: Date(timeIntervalSince1970: 1765650400)))
        XCTAssertThrowsError(try PairingOffer.parse(XCTUnwrap(URL(string: "assistant-approver://pair?p=nope")), now: .distantPast))
    }

    @MainActor
    func testWinnerFirst() {
        XCTAssertEqual(AppModel.winnerFirst(["a", "b", "c"], "c"), ["c", "a", "b"])
        XCTAssertEqual(AppModel.winnerFirst(["a", "b"], "z"), ["a", "b"])
    }

    /// A box for Core's side to open: op `sync`, the vector secret, plaintext `{"ts":1,"n":"x"}`.
    func testPrintSwiftSealedBox() throws {
        let key = ApproverCrypto.boxKey(secret: secret)
        let plain = Data(#"{"ts":1,"n":"x"}"#.utf8)
        let box = try ApproverCrypto.seal(plain, key: key, op: "sync")
        print("SWIFT_SEALED_BOX op=sync plaintext={\"ts\":1,\"n\":\"x\"} box=\(box)")
        XCTAssertEqual(try ApproverCrypto.open(box, key: key, op: "sync"), plain)
    }
}
