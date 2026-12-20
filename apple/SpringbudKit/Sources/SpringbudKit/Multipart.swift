import Foundation

/// A `multipart/form-data` body for `POST /v1/notes`.
public struct MultipartForm: Sendable {
    public struct FilePart: Sendable {
        public var name: String
        public var filename: String
        public var mimeType: String
        public var data: Data
    }

    public let boundary: String
    public private(set) var fields: [(name: String, value: String)] = []
    public private(set) var files: [FilePart] = []

    public init(boundary: String = "springbud-" + UUID().uuidString.lowercased()) {
        self.boundary = boundary
    }

    public var contentType: String { "multipart/form-data; boundary=\(boundary)" }

    public mutating func add(_ name: String, _ value: String?) {
        guard let value, !value.isEmpty else { return }
        fields.append((name, value))
    }

    public mutating func addFile(_ name: String, filename: String, mimeType: String, data: Data) {
        files.append(FilePart(name: name, filename: filename, mimeType: mimeType, data: data))
    }

    public func encoded() -> Data {
        var body = Data()
        func line(_ s: String) { body.append(Data((s + "\r\n").utf8)) }
        for (name, value) in fields {
            line("--\(boundary)")
            line("Content-Disposition: form-data; name=\"\(Self.escape(name))\"")
            line("")
            line(value)
        }
        for file in files {
            line("--\(boundary)")
            line("Content-Disposition: form-data; name=\"\(Self.escape(file.name))\"; filename=\"\(Self.escape(file.filename))\"")
            line("Content-Type: \(file.mimeType)")
            line("")
            body.append(file.data)
            line("")
        }
        line("--\(boundary)--")
        return body
    }

    private static func escape(_ s: String) -> String {
        s.replacingOccurrences(of: "\"", with: "%22").replacingOccurrences(of: "\r", with: "")
            .replacingOccurrences(of: "\n", with: "")
    }
}

public enum NoteUploadBody {
    /// The multipart body for one outbox item: audio (if any) plus transcript, language, target
    /// and duration. The idempotency key goes in the `Idempotency-Key` header.
    public static func make(for item: OutboxItem, audio: Data?, boundary: String? = nil) -> MultipartForm {
        var form = boundary.map { MultipartForm(boundary: $0) } ?? MultipartForm()
        form.add("transcript", item.transcript)
        form.add("language", item.language)
        form.add("target", item.target)
        if let ms = item.durationMs { form.add("durationMs", String(ms)) }
        if let audio {
            form.addFile("audio", filename: "\(item.id).m4a", mimeType: "audio/mp4", data: audio)
        }
        return form
    }
}
