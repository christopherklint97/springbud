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

    /// Sends the current pairing (or "unpaired") to the watch.
    func sendCredentials() {
        guard let session, session.activationState == .activated, session.isWatchAppInstalled else { return }
        if session.isReachable {
            session.sendMessage(credentialsMessage().dictionary, replyHandler: nil) { _ in
                WatchBridge.shared.queueCredentials()
            }
        } else {
            queueCredentials()
        }
    }

    /// Queued and delivered once, the next time the watch app runs.
    private func queueCredentials() {
        guard let session, session.activationState == .activated else { return }
        session.transferUserInfo(credentialsMessage().dictionary)
    }

    private func credentialsMessage() -> WatchMessage {
        let store = CredentialStore(secrets: KeychainSecretStore(), defaultsSuite: AppConfig.appGroup)
        // Until the server can mint a separate token for the watch, the watch uses this iPhone's.
        return .credentials(serverURL: store.serverURL, token: store.token, deviceID: store.state?.deviceID)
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
        if WatchMessage(message) == .requestCredentials {
            replyHandler(credentialsMessage().dictionary)
        } else {
            replyHandler([:])
        }
    }

    func session(_ session: WCSession, didReceiveMessage message: [String: Any]) {
        if WatchMessage(message) == .requestCredentials { sendCredentials() }
    }

    func session(_ session: WCSession, didReceiveUserInfo userInfo: [String: Any] = [:]) {
        if WatchMessage(userInfo) == .requestCredentials { sendCredentials() }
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
