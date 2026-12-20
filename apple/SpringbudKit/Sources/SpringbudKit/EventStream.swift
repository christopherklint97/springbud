import Foundation
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif

public struct ServerSentEvent: Sendable, Equatable {
    public var event: String
    public var data: String
    public var id: String?
}

/// A line-by-line Server-Sent Events parser (the parts of the spec the server uses).
public struct SSEParser: Sendable {
    private var event = ""
    private var data: [String] = []
    private var id: String?
    /// The server's requested reconnect delay, in milliseconds.
    public private(set) var retry: Int?

    public init() {}

    /// Feeds one line (without its line ending). Returns an event when a blank line ends one.
    public mutating func feed(_ rawLine: String) -> ServerSentEvent? {
        let line = rawLine.hasSuffix("\r") ? String(rawLine.dropLast()) : rawLine
        if line.isEmpty {
            defer { event = ""; data = []; id = nil }
            guard !data.isEmpty else { return nil }
            return ServerSentEvent(event: event.isEmpty ? "message" : event, data: data.joined(separator: "\n"), id: id)
        }
        if line.hasPrefix(":") { return nil }
        let field: Substring
        var value: Substring
        if let colon = line.firstIndex(of: ":") {
            field = line[..<colon]
            value = line[line.index(after: colon)...]
            if value.hasPrefix(" ") { value = value.dropFirst() }
        } else {
            field = Substring(line)
            value = ""
        }
        switch field {
        case "event": event = String(value)
        case "data": data.append(String(value))
        case "id": id = String(value)
        case "retry": retry = Int(value)
        default: break
        }
        return nil
    }
}

#if canImport(Darwin)
/// Live note updates: SSE while the app is in the foreground, polling `GET /v1/notes?since=` as
/// the fallback when the stream can't be held open.
public actor LiveUpdates {
    public enum Mode: Sendable, Equatable { case idle, streaming, polling }

    private let client: APIClient
    private let session: URLSession
    private var task: Task<Void, Never>?
    public private(set) var mode: Mode = .idle
    private var since: Date?

    public init(client: APIClient, session: URLSession = .shared) {
        self.client = client
        self.session = session
    }

    /// Starts delivering notes to `onNote` until `stop()`.
    public func start(onNote: @escaping @Sendable (Note) async -> Void) {
        task?.cancel()
        task = Task { [weak self] in
            var failures = 0
            while !Task.isCancelled {
                guard let self else { return }
                let streamed = await self.stream(onNote: onNote)
                if Task.isCancelled { return }
                failures = streamed ? 0 : failures + 1
                // Poll while the stream is down, then try the stream again.
                await self.setMode(.polling)
                let rounds = min(2 + failures, 6)
                for _ in 0..<rounds {
                    await self.poll(onNote: onNote)
                    try? await Task.sleep(for: .seconds(5))
                    if Task.isCancelled { return }
                }
            }
        }
    }

    public func stop() {
        task?.cancel()
        task = nil
        mode = .idle
    }

    private func setMode(_ m: Mode) { mode = m }

    /// Holds the SSE stream open. Returns true if it delivered anything before it ended.
    private func stream(onNote: @Sendable (Note) async -> Void) async -> Bool {
        var parser = SSEParser()
        var delivered = false
        do {
            let (bytes, response) = try await session.bytes(for: client.eventsRequest())
            guard let http = response as? HTTPURLResponse, http.statusCode == 200 else { return false }
            mode = .streaming
            // Catch up on anything missed while disconnected.
            await poll(onNote: onNote)
            for try await line in bytes.lines {
                if Task.isCancelled { break }
                // `lines` drops blank lines, so dispatch each data line on its own.
                _ = parser.feed(line)
                if line.hasPrefix("data:"), let event = parser.feed(""), event.event == "note" {
                    if let note = try? JSONCoding.decoder().decode(Note.self, from: Data(event.data.utf8)) {
                        since = max(since ?? .distantPast, note.updatedAt)
                        delivered = true
                        await onNote(note)
                    }
                }
            }
        } catch {}
        return delivered
    }

    private func poll(onNote: @Sendable (Note) async -> Void) async {
        guard let page = try? await client.notes(since: since?.addingTimeInterval(-1), limit: 50) else { return }
        for note in page.notes.reversed() {
            since = max(since ?? .distantPast, note.updatedAt)
            await onNote(note)
        }
    }
}
#endif
