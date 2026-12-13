import Foundation

// The phone approver protocol, v1 (docs/assistant-security.md).

/// What the pairing QR carries: `assistant-approver://pair?p=<base64url(JSON)>`.
struct PairingOffer: Codable, Equatable, Sendable {
    var v: Int
    var core: String
    var name: String
    var urls: [String]
    var code: String
    var secret: String
    var exp: Int64

    enum ParseError: LocalizedError {
        case notAPairingLink
        case unsupportedVersion
        case expired

        var errorDescription: String? {
            switch self {
            case .notAPairingLink: "That isn't a pairing code."
            case .unsupportedVersion: "This pairing code needs a newer version of the app."
            case .expired: "This pairing code has expired. Show a new one at the PC."
            }
        }
    }

    static let scheme = "assistant-approver"

    static func isPairingLink(_ text: String) -> Bool {
        text.lowercased().hasPrefix("\(scheme)://pair")
    }

    static func parse(_ url: URL, now: Date = .now) throws -> PairingOffer {
        guard url.scheme?.lowercased() == scheme, url.host?.lowercased() == "pair",
              let p = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems?.first(where: { $0.name == "p" })?.value,
              let json = Base64URL.decode(p),
              let offer = try? JSONDecoder().decode(PairingOffer.self, from: json),
              let secret = Base64URL.decode(offer.secret), secret.count == 32,
              !offer.urls.isEmpty
        else { throw ParseError.notAPairingLink }
        guard offer.v == ApproverCrypto.protocolVersion else { throw ParseError.unsupportedVersion }
        guard Double(offer.exp) > now.timeIntervalSince1970 * 1000 else { throw ParseError.expired }
        return offer
    }
}

/// The app's side of a pairing, kept in the keychain.
struct Pairing: Codable, Equatable, Sendable {
    enum KeyKind: String, Codable, Sendable {
        case secureEnclave
        /// The simulator has no Secure Enclave.
        case software
    }

    var core: String
    var deviceId: String
    var name: String
    /// The last one that answered first.
    var urls: [String]
    /// base64url, 32 bytes.
    var secret: String
    var keyKind: KeyKind
    /// `dataRepresentation` (Secure Enclave) or `rawRepresentation` (software), base64url.
    var key: String
    var publicKey: String
    /// The APNs token Core last got, hex.
    var apnsToken: String
}

struct PendingRequest: Codable, Equatable, Identifiable, Sendable {
    var rid: String
    var nonce: String
    var action: String
    var tool: String?
    var at: Int64
    var expiresAt: Int64

    var id: String { rid }
}

struct HistoryItem: Codable, Equatable, Identifiable, Sendable {
    var rid: String
    var action: String
    var decision: String
    var at: Int64

    var id: String { "\(rid)-\(at)" }
}

// MARK: - Bodies (each request also carries `ts` and `n`; each reply `ts` and `ok`)

struct DeviceInfo: Codable, Sendable {
    var name: String
    var publicKey: String
    var apnsToken: String
    var apnsEnv: String
}

struct PairRequest: Codable, Sendable {
    var ts: Int64
    var n: String
    var device: DeviceInfo
}

struct SyncRequest: Codable, Sendable {
    var ts: Int64
    var n: String
    var apnsToken: String?
}

struct AnswerRequest: Codable, Sendable {
    var ts: Int64
    var n: String
    var rid: String
    var decision: String
    var signature: String?
}

struct EmptyRequest: Codable, Sendable {
    var ts: Int64
    var n: String
}

/// Every reply's fields, all optional but `ts` and `ok`.
struct Reply: Codable, Sendable {
    var ts: Int64
    var ok: Bool
    var error: String?
    // pair
    var deviceId: String?
    var core: String?
    // pair, sync
    var name: String?
    // sync
    var pending: [PendingRequest]?
    var history: [HistoryItem]?
    // answer
    var decision: String?
    var until: Int64?
}

enum Clock {
    static func nowMs() -> Int64 { Int64((Date.now.timeIntervalSince1970 * 1000).rounded()) }
}
