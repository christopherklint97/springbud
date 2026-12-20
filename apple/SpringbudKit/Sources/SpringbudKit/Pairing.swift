import Foundation

/// What the user scanned or typed to pair: the server's address and a one-time code.
public struct PairingInput: Equatable, Sendable {
    public var serverURL: URL?
    public var code: String

    public init(serverURL: URL?, code: String) {
        self.serverURL = serverURL
        self.code = code
    }
}

public enum Pairing {
    /// Parses a pairing QR code or pasted text.
    ///
    /// The server's QR code holds a link like `https://springbud.example.com/pair#code=7KQ2M9XA`
    /// (see `server/scripts/pair.ts`). A bare code (`7KQ2-M9XA`) is accepted too, with no URL.
    public static func parse(_ text: String) -> PairingInput? {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }
        if let url = URL(string: trimmed), let scheme = url.scheme?.lowercased(),
           scheme == "https" || scheme == "http", url.host() != nil
        {
            let fragment = url.fragment(percentEncoded: false) ?? ""
            let query = url.query(percentEncoded: false) ?? ""
            let code = parameter("code", in: fragment) ?? parameter("code", in: query)
            guard let code, let normalized = normalizeCode(code) else { return nil }
            var base = url
            base = base.deletingAllQueryAndFragment()
            if base.lastPathComponent == "pair" { base = base.deletingLastPathComponent() }
            return PairingInput(serverURL: normalizeServerURL(base.absoluteString), code: normalized)
        }
        guard let code = normalizeCode(trimmed) else { return nil }
        return PairingInput(serverURL: nil, code: code)
    }

    /// Accepts what people type for a server address: adds `https://` when the scheme is missing
    /// and drops a trailing `/` or `/pair`. Plain `http` is only allowed for a local server.
    public static func normalizeServerURL(_ text: String) -> URL? {
        var s = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !s.isEmpty, !s.contains(" ") else { return nil }
        if !s.contains("://") { s = "https://" + s }
        guard var comps = URLComponents(string: s),
              let scheme = comps.scheme?.lowercased(),
              let host = comps.host, !host.isEmpty
        else { return nil }
        let local = host == "localhost" || host == "127.0.0.1" || host == "::1" || host.hasSuffix(".local")
        guard scheme == "https" || (scheme == "http" && local) else { return nil }
        guard comps.user == nil, comps.password == nil else { return nil }
        comps.scheme = scheme
        comps.host = host.lowercased()
        comps.query = nil
        comps.fragment = nil
        var path = comps.path
        while path.hasSuffix("/") { path.removeLast() }
        if path.hasSuffix("/pair") { path.removeLast("/pair".count) }
        comps.path = path
        return comps.url
    }

    /// Codes are short, case-insensitive and may contain spaces or dashes; the server normalises
    /// them the same way. Returns nil for text that can't be a code.
    public static func normalizeCode(_ text: String) -> String? {
        let cleaned = text.uppercased().filter { !$0.isWhitespace && $0 != "-" }
        guard (4...32).contains(cleaned.count),
              cleaned.allSatisfy({ $0.isASCII && ($0.isLetter || $0.isNumber) })
        else { return nil }
        return cleaned
    }

    private static func parameter(_ name: String, in text: String) -> String? {
        for pair in text.split(separator: "&") {
            let parts = pair.split(separator: "=", maxSplits: 1)
            if parts.count == 2, parts[0] == name { return String(parts[1]) }
        }
        return nil
    }
}

extension URL {
    fileprivate func deletingAllQueryAndFragment() -> URL {
        guard var comps = URLComponents(url: self, resolvingAgainstBaseURL: false) else { return self }
        comps.query = nil
        comps.fragment = nil
        return comps.url ?? self
    }
}
