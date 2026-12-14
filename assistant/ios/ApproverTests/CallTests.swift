import CryptoKit
import XCTest
@testable import Approver

/// docs/assistant-call.md's test vectors (also checked by Core's
/// assistant/core/test/call.test.ts), and the phone's jitter buffer.
final class CallTests: XCTestCase {
    let secret = Base64URL.decode("AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8")!
    let callId = "0011223344556677"
    let nonce = "bm9uY2Vub25jZW5vbmNl"

    static func hex(_ data: Data) -> String { data.map { String(format: "%02x", $0) }.joined() }

    static func data(hex: String) -> Data {
        var out = Data()
        var i = hex.startIndex
        while i < hex.endIndex {
            let j = hex.index(i, offsetBy: 2)
            out.append(UInt8(hex[i ..< j], radix: 16)!)
            i = j
        }
        return out
    }

    func testLegKey() {
        let key = CallCrypto.legKey(secret: secret, callId: callId, nonce: nonce)
        XCTAssertEqual(Self.hex(key.withUnsafeBytes { Data($0) }), "44d2a5af0581e5ee77b3ddf480fc9269bb42047d3175a3ed7b9924a42e90afd9")
    }

    func testFrames() throws {
        let key = CallCrypto.legKey(secret: secret, callId: callId, nonce: nonce)
        let pcm = Self.data(hex: "0000e80318fcff7f")
        let up0 = "0000000000000000190c31ee8a1cd62d07a6ad7ff57016c19a7e184d61bae79b05"
        XCTAssertEqual(Self.hex(try CallCrypto.sealFrame(key: key, dir: .up, seq: 0, kind: .audio, body: pcm)), up0)
        let down5 = "00000000000000056af0d3fdb40fdd3e83023483fc171dc264b70c29c0d303de9ad03c8a78db"
        XCTAssertEqual(Self.hex(try CallCrypto.sealFrame(key: key, dir: .down, seq: 5, kind: .control, body: Data(#"{"t":"flush"}"#.utf8))), down5)

        let opened = try CallCrypto.openFrame(key: key, dir: .down, frame: Self.data(hex: down5))
        XCTAssertEqual(opened.seq, 5)
        XCTAssertEqual(opened.kind, CallCrypto.Kind.control.rawValue)
        XCTAssertEqual(String(decoding: opened.body, as: UTF8.self), #"{"t":"flush"}"#)

        let up = try CallCrypto.openFrame(key: key, dir: .up, frame: Self.data(hex: up0))
        XCTAssertEqual(up.seq, 0)
        XCTAssertEqual(up.body, pcm)

        XCTAssertThrowsError(try CallCrypto.openFrame(key: key, dir: .down, frame: Self.data(hex: up0)), "the direction is bound in")
        XCTAssertThrowsError(try CallCrypto.openFrame(key: CallCrypto.legKey(secret: secret, callId: callId, nonce: "other"), dir: .up, frame: Self.data(hex: up0)), "each leg has its own key")
        var moved = Self.data(hex: up0)
        moved[7] = 1
        XCTAssertThrowsError(try CallCrypto.openFrame(key: key, dir: .up, frame: moved), "the seq is bound in")
        XCTAssertThrowsError(try CallCrypto.openFrame(key: key, dir: .up, frame: Data(count: 10)))
    }

    func testHelloBox() throws {
        let box = "oKGio6SlpqeoqaqroivUVEHUY77JXbSqT3DFr4toDOYeZ1Al6zDZDNOO7Le1B-d5QUu-dxgzxyBNNV_fEO5IGE1cLnVOhVVWJQHwcF-jDFnquGkVQD513rzvYN9iNfbxre_Pc34is06f5EU64AOeEdORhlNX3IeMKbI8gWdA3OUKytMLWQ"
        let key = ApproverCrypto.boxKey(secret: secret)
        let hello = try JSONDecoder().decode(CallHello.self, from: ApproverCrypto.open(box, key: key, op: "call/hello"))
        XCTAssertEqual(hello, CallHello(ts: 1765650000000, callId: callId, nonce: nonce, expiresAt: 1765650030000))
        let plain = Data(#"{"ts":1765650000000,"callId":"0011223344556677","nonce":"bm9uY2Vub25jZW5vbmNl","expiresAt":1765650030000}"#.utf8)
        let sealed = try ApproverCrypto.seal(plain, key: key, op: "call/hello", nonce: AES.GCM.Nonce(data: Data((0xA0 ... 0xAB).map { UInt8($0) })))
        XCTAssertEqual(sealed, box)
    }

    func testStartMessageAndSignature() throws {
        let message = CallCrypto.startMessage(core: "c0ffee0123456789", device: "d1d2d3d4d5d6d7d8", callId: callId, nonce: nonce, expiresAt: 1765650030000)
        XCTAssertEqual(String(decoding: message, as: UTF8.self), "assistant-call/v1\nc0ffee0123456789\nd1d2d3d4d5d6d7d8\n0011223344556677\nbm9uY2Vub25jZW5vbmNl\n1765650030000")
        let publicKey = try P256.Signing.PublicKey(x963Representation: XCTUnwrap(Base64URL.decode("BCULJl2X0j-3yNC3b0XVQRlyG8CEq8tHob_DmrMXM88XTQkT5_ohDf85FH-FOUdV4oGUM_VADE0niHjZOMyqqgg")))
        let signature = try P256.Signing.ECDSASignature(derRepresentation: XCTUnwrap(Base64URL.decode("MEYCIQDEqzrrPs8gdIscjlNKxsxv3PxGBhHNZvW4CsEpXRs46gIhAOfx_nhsN4kut4yr2vGsls96U1YCMQfW9Ghn1fHe_jYk")))
        XCTAssertTrue(publicKey.isValidSignature(signature, for: message))
        let other = CallCrypto.startMessage(core: "c0ffee0123456789", device: "d1d2d3d4d5d6d7d8", callId: callId, nonce: "other", expiresAt: 1765650030000)
        XCTAssertFalse(publicKey.isValidSignature(signature, for: other), "the nonce is signed")
    }

    func testStartEncodesOnlyItsFields() throws {
        let fresh = CallStart(ts: 1, n: "n", nonce: "x", callId: "c", signature: "s", resume: nil)
        let json = try XCTUnwrap(JSONSerialization.jsonObject(with: JSONEncoder().encode(fresh)) as? [String: Any])
        XCTAssertEqual(Set(json.keys), ["ts", "n", "nonce", "callId", "signature"])
        let resume = CallStart(ts: 1, n: "n", nonce: "x", callId: nil, signature: nil, resume: "c")
        let json2 = try XCTUnwrap(JSONSerialization.jsonObject(with: JSONEncoder().encode(resume)) as? [String: Any])
        XCTAssertEqual(Set(json2.keys), ["ts", "n", "nonce", "resume"])
    }

    // MARK: - Jitter buffer (24 kHz: 60 ms is 1440 samples, 300 ms 7200)

    func testJitterWaitsFor60ms() {
        var buffer = JitterBuffer(rate: 24000)
        buffer.push([Int16](repeating: 7, count: 480))
        XCTAssertEqual(buffer.pull(480), [Int16](repeating: 0, count: 480), "20 ms isn't enough to start")
        buffer.push([Int16](repeating: 7, count: 960))
        XCTAssertEqual(buffer.pull(480), [Int16](repeating: 7, count: 480), "60 ms is")
        XCTAssertEqual(buffer.count, 960)
    }

    func testJitterUnderrunPlaysSilenceAndWaitsAgain() {
        var buffer = JitterBuffer(rate: 24000)
        buffer.push([Int16](repeating: 3, count: 1440))
        _ = buffer.pull(1000)
        let tail = buffer.pull(1000)
        XCTAssertEqual(Array(tail.prefix(440)), [Int16](repeating: 3, count: 440))
        XCTAssertEqual(Array(tail.suffix(560)), [Int16](repeating: 0, count: 560))
        buffer.push([Int16](repeating: 4, count: 480))
        XCTAssertEqual(buffer.pull(480), [Int16](repeating: 0, count: 480), "primes again after an underrun")
    }

    func testJitterDropsTheOldestPast300ms() {
        var buffer = JitterBuffer(rate: 24000)
        buffer.push([Int16](repeating: 1, count: 7200))
        buffer.push([Int16](repeating: 2, count: 480))
        XCTAssertLessThanOrEqual(buffer.count, 7200)
        XCTAssertEqual(buffer.count, 2400, "catches up to 100 ms")
        let pulled = buffer.pull(2400)
        XCTAssertEqual(Array(pulled.suffix(480)), [Int16](repeating: 2, count: 480), "the newest stays")
    }

    func testJitterFlush() {
        var buffer = JitterBuffer(rate: 24000)
        buffer.push([Int16](repeating: 5, count: 4800))
        _ = buffer.pull(480)
        buffer.flush()
        XCTAssertEqual(buffer.count, 0)
        buffer.push([Int16](repeating: 5, count: 480))
        XCTAssertEqual(buffer.pull(480), [Int16](repeating: 0, count: 480))
    }
}
