import Foundation
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif

/// Uploads one outbox item in a single request. The watch uses this directly; the iPhone uses a
/// background `URLSession` (see `BackgroundUploader`) and this as its foreground path.
public struct DirectUploader: Sendable {
    public let client: APIClient

    public init(client: APIClient) {
        self.client = client
    }

    public func upload(_ item: OutboxItem, audioURL: URL?) async -> UploadOutcome {
        var audio: Data?
        if let audioURL {
            guard let data = try? Data(contentsOf: audioURL) else {
                return .rejected(reason: "The recording file is missing.")
            }
            audio = data
        }
        if audio == nil, (item.transcript ?? "").isEmpty {
            return .rejected(reason: "Nothing to send.")
        }
        let form = NoteUploadBody.make(for: item, audio: audio)
        var req = client.noteUploadRequest(idempotencyKey: item.id, boundary: form.boundary)
        req.httpBody = form.encoded()
        do {
            let (data, response) = try await client.transport.send(req)
            return UploadOutcome.classify(
                status: response.statusCode,
                body: data,
                retryAfter: response.value(forHTTPHeaderField: "Retry-After")
            )
        } catch {
            return UploadOutcome.classify(error: error)
        }
    }
}

extension Outbox {
    /// Uploads every due item, one at a time, with `upload`. Returns the outcomes in order.
    @discardableResult
    public func drain(
        using upload: @Sendable (OutboxItem, URL?) async -> UploadOutcome
    ) async throws -> [UploadOutcome] {
        var outcomes: [UploadOutcome] = []
        while true {
            let batch = try claimDue(limit: 1)
            guard let item = batch.first else { break }
            let outcome = await upload(item, audioURL(for: item.id))
            try complete(item.id, outcome: outcome)
            outcomes.append(outcome)
            if outcome == .unauthorized { break }
        }
        return outcomes
    }
}
