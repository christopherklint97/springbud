import Foundation
import SpringbudKit
import WatchConnectivity

/// The iPhone side of WatchConnectivity: hands the watch its server and token, and takes
/// recordings the watch couldn't upload itself into the iPhone's outbox.
final class WatchBridge: NSObject, WCSessionDelegate, @unchecked Sendable {
    static let shared = WatchBridge()

    private var session: WCSession? { WCSession.isSupported() ? WCSession.default : nil }

    func activate() {
        guard let session else { return }
        session.delegate = self
        session.activate()
    }

    /// Whether a paired watch has the app installed (for Settings).
    var watchAppInstalled: Bool {
        guard let session, session.activationState == .activated else { return false }
        return session.isPaired && session.isWatchAppInstalled
    }

    /// Sends the current pairing (or "unpaired") to the watch: right away when the watch app is
    /// open, and as the application context, which the watch gets the next time it runs.
    /// `verify` checks that the watch's token still works first (the watch asked again).
    func sendCredentials(verify: Bool = false) {
        guard let session, session.activationState == .activated, session.isWatchAppInstalled else { return }
        Task { @MainActor in
            let message = await WatchCredentials.message(verify: verify).dictionary
            let session = WCSession.default
            try? session.updateApplicationContext(message)
            if session.isReachable {
                session.sendMessage(message, replyHandler: nil, errorHandler: nil)
            }
        }
    }

    // MARK: WCSessionDelegate

    func session(_ session: WCSession, activationDidCompleteWith state: WCSessionActivationState, error: (any Error)?) {
        if state == .activated, session.isWatchAppInstalled { sendCredentials() }
    }

    func sessionDidBecomeInactive(_ session: WCSession) {}

    func sessionDidDeactivate(_ session: WCSession) {
        // Switched to another watch.
        session.activate()
    }

    func sessionWatchStateDidChange(_ session: WCSession) {
        if session.isWatchAppInstalled { sendCredentials() }
    }

    func session(_ session: WCSession, didReceiveMessage message: [String: Any], replyHandler: @escaping ([String: Any]) -> Void) {
        // The answer follows as a message of its own (it may need the server first).
        replyHandler([:])
        if WatchMessage(message) == .requestCredentials { sendCredentials(verify: true) }
    }

    func session(_ session: WCSession, didReceiveMessage message: [String: Any]) {
        if WatchMessage(message) == .requestCredentials { sendCredentials(verify: true) }
    }

    func session(_ session: WCSession, didReceiveUserInfo userInfo: [String: Any] = [:]) {
        if WatchMessage(userInfo) == .requestCredentials { sendCredentials(verify: true) }
    }

    /// A recording relayed by the watch. The file is only valid during this call, so it is moved
    /// first; then it joins the iPhone's outbox under the watch's id (the idempotency key).
    func session(_ session: WCSession, didReceive file: WCSessionFile) {
        guard let meta = RelayMetadata(file.metadata) else { return }
        let staging = FileManager.default.temporaryDirectory.appending(path: "relay-\(meta.id).m4a")
        try? FileManager.default.removeItem(at: staging)
        do {
            try FileManager.default.moveItem(at: file.fileURL, to: staging)
        } catch {
            return
        }
        Task { @MainActor in
            let model = AppModel.shared
            do {
                _ = try await model.outbox.enqueue(
                    id: meta.id, audio: staging, durationMs: meta.durationMs,
                    language: meta.language, source: .watch, createdAt: meta.createdAt
                )
                self.ack(meta.id)
                await model.transcribe(meta.id)
                await model.uploader?.pump()
            } catch {
                try? FileManager.default.removeItem(at: staging)
            }
        }
    }

    private func ack(_ id: String) {
        guard let session, session.activationState == .activated else { return }
        session.transferUserInfo(WatchMessage.relayAck(id: id, noteID: nil).dictionary)
    }
}

/// The watch's own device on the server. The iPhone mints it with its token
/// (`POST /v1/devices/companion`), so the watch can be unpaired on its own and its uploads show
/// as the watch's. Servers without that endpoint get the iPhone's token instead.
@MainActor
enum WatchCredentials {
    private struct Stored: Codable {
        var serverURL: URL
        var token: String
        var deviceID: String
    }

    private static let account = "watch-device"
    private static let secrets = KeychainSecretStore()
    private static var inFlight: Task<WatchMessage, Never>?

    private static var phone: CredentialStore {
        CredentialStore(secrets: secrets, defaultsSuite: AppConfig.appGroup)
    }

    private static var stored: Stored? {
        get { secrets.read(account).flatMap { try? JSONDecoder().decode(Stored.self, from: Data($0.utf8)) } }
        set {
            if let newValue, let data = try? JSONEncoder().encode(newValue) {
                try? secrets.write(String(decoding: data, as: UTF8.self), account: account)
            } else {
                secrets.delete(account)
            }
        }
    }

    static func message(verify: Bool) async -> WatchMessage {
        if let inFlight { return await inFlight.value }
        let task = Task { await make(verify: verify) }
        inFlight = task
        defer { inFlight = nil }
        return await task.value
    }

    private static func make(verify: Bool) async -> WatchMessage {
        let phone = self.phone
        guard let serverURL = phone.serverURL, let client = phone.client(userAgent: "Springbud-iOS") else {
            return .credentials(serverURL: nil, token: nil, deviceID: nil)
        }
        let phoneToken = WatchMessage.credentials(serverURL: serverURL, token: phone.token, deviceID: phone.state?.deviceID)
        if let watch = stored, watch.serverURL == serverURL {
            let message = WatchMessage.credentials(serverURL: serverURL, token: watch.token, deviceID: watch.deviceID)
            guard verify else { return message }
            do {
                _ = try await client.withToken(watch.token).me()
                return message
            } catch APIError.unauthorized {
                stored = nil // removed on the server: mint a new one below
            } catch {
                return message // offline: it may still be fine
            }
        }
        do {
            let res = try await client.pairCompanion(name: String(localized: "Apple Watch"))
            stored = Stored(serverURL: serverURL, token: res.token, deviceID: res.device.id)
            return .credentials(serverURL: serverURL, token: res.token, deviceID: res.device.id)
        } catch {
            // An older server (404) or no connection right now: the iPhone's token works too.
            return phoneToken
        }
    }

    /// Unpairing the iPhone: remove the watch's device from the server too.
    static func forget(using client: APIClient?) async {
        if let watch = stored, let client {
            try? await client.revoke(deviceID: watch.deviceID)
        }
        stored = nil
    }
}
