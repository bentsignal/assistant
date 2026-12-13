import Foundation

enum CoreError: LocalizedError, Equatable {
    /// No address answered.
    case unreachable
    /// `410`: Core doesn't know this phone.
    case unpaired
    /// `400` (didn't open) or `409` (stale `ts` or replayed `n`).
    case rejected(Int)
    /// A reply that didn't open, or was stale.
    case badReply
    /// `ok: false`.
    case refused(String)

    var errorDescription: String? {
        switch self {
        case .unreachable: "Couldn't reach Vera. Is your PC on and on the same network or Tailscale?"
        case .unpaired: "Vera doesn't know this phone anymore."
        case .rejected(409): "Vera refused the request. Check this phone's clock."
        case .rejected: "Vera couldn't read the request. Try pairing again."
        case .badReply: "Vera's reply didn't check out."
        case .refused(let error): "Vera said: \(error)."
        }
    }
}

/// Talks to Core: one sealed request, sent to every address at once; the
/// first that answers wins.
enum CoreClient {
    static let timeout: TimeInterval = 4
    /// Core refuses a `ts` more than this far off; replies are held to it too.
    static let maxSkewMs: Int64 = 120_000

    private static let session: URLSession = {
        let config = URLSessionConfiguration.ephemeral
        config.timeoutIntervalForRequest = timeout
        config.timeoutIntervalForResource = timeout
        config.waitsForConnectivity = false
        config.requestCachePolicy = .reloadIgnoringLocalCacheData
        config.httpShouldSetCookies = false
        return URLSession(configuration: config)
    }()

    private enum Attempt: Sendable {
        case reply(Reply, url: String)
        case unpaired
        case status(Int)
        case failed
    }

    private struct Outer: Codable {
        var id: String
        var box: String
    }

    /// Sends `op` and returns Core's opened reply and the address that answered.
    /// The same box (one `n`) goes to every address: if several reach Core, it
    /// acts once and refuses the rest as replays.
    static func send<Body: Encodable & Sendable>(op: String, id: String, body: Body, secret: Data, urls: [String]) async throws -> (Reply, String) {
        let key = ApproverCrypto.boxKey(secret: secret)
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.withoutEscapingSlashes]
        let box = try ApproverCrypto.seal(encoder.encode(body), key: key, op: op)
        let payload = try encoder.encode(Outer(id: id, box: box))
        let targets = urls.compactMap { base -> (String, URL)? in
            guard let url = URL(string: base.hasSuffix("/") ? "\(base)v1/\(op)" : "\(base)/v1/\(op)") else { return nil }
            return (base, url)
        }

        let attempts = await withTaskGroup(of: Attempt.self) { group -> [Attempt] in
            for (base, url) in targets {
                group.addTask { await attempt(url: url, base: base, payload: payload, secret: secret, op: op) }
            }
            var seen: [Attempt] = []
            for await result in group {
                if case .reply = result {
                    group.cancelAll()
                    return [result]
                }
                seen.append(result)
            }
            return seen
        }

        for case let .reply(reply, url) in attempts {
            guard reply.ok else { throw CoreError.refused(reply.error ?? "no") }
            return (reply, url)
        }
        if attempts.contains(where: { if case .unpaired = $0 { true } else { false } }) { throw CoreError.unpaired }
        let codes = attempts.compactMap { if case let .status(code) = $0 { code } else { nil } }
        if let code = codes.first(where: { $0 != 0 }) { throw CoreError.rejected(code) }
        if !codes.isEmpty { throw CoreError.badReply }
        throw CoreError.unreachable
    }

    private static func attempt(url: URL, base: String, payload: Data, secret: Data, op: String) async -> Attempt {
        var request = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: timeout)
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = payload
        guard let (data, response) = try? await session.data(for: request),
              let http = response as? HTTPURLResponse
        else { return .failed }

        struct ErrorBody: Decodable { var error: String? }
        struct BoxBody: Decodable { var box: String }
        switch http.statusCode {
        case 200:
            guard let outer = try? JSONDecoder().decode(BoxBody.self, from: data),
                  let plain = try? ApproverCrypto.open(outer.box, key: ApproverCrypto.boxKey(secret: secret), op: "\(op)/reply"),
                  let reply = try? JSONDecoder().decode(Reply.self, from: plain),
                  abs(reply.ts - Clock.nowMs()) <= maxSkewMs
            else { return .status(0) }
            return .reply(reply, url: base)
        case 410:
            // Only Core's own answer: anything else at that address isn't her.
            let body = try? JSONDecoder().decode(ErrorBody.self, from: data)
            return body?.error == "unpaired" ? .unpaired : .failed
        case 400, 409:
            return .status(http.statusCode)
        default:
            return .failed
        }
    }
}
