import Foundation
import SpringbudKit
import WatchConnectivity

/// The watch side of WatchConnectivity: gets the server and token from the iPhone, and hands
/// recordings to the iPhone when the watch can't reach the server itself.
final class PhoneLink: NSObject, WCSessionDelegate, @unchecked Sendable {
    static let shared = PhoneLink()

    private var session: WCSession? { WCSession.isSupported() ? WCSession.default : nil }

    func activate() {
        guard let session else { return }
        session.delegate = self
        session.activate()
    }

    /// True when a file handed over now will reach the iPhone app (now or once it is in range).
    var canRelay: Bool {
        guard let session, session.activationState == .activated else { return false }
        return session.isCompanionAppInstalled
    }

    /// Ids of recordings whose transfer to the iPhone is still under way.
    func relayingIDs() -> Set<String> {
        guard let session, session.activationState == .activated else { return [] }
        return Set(session.outstandingFileTransfers.compactMap { RelayMetadata($0.file.metadata)?.id })
    }

    func relay(_ item: OutboxItem, file: URL) {
        guard let session else { return }
        let meta = RelayMetadata(id: item.id, createdAt: item.createdAt, durationMs: item.durationMs, language: item.language)
        session.transferFile(file, metadata: meta.dictionary)
    }

    func requestCredentials() {
        guard let session, session.activationState == .activated else { return }
        let request = WatchMessage.requestCredentials.dictionary
        if session.isReachable {
            session.sendMessage(request, replyHandler: { reply in
                PhoneLink.shared.handle(reply)
            }, errorHandler: { _ in
                PhoneLink.shared.queueRequest()
            })
        } else {
            queueRequest()
        }
    }

    private func queueRequest() {
        session?.transferUserInfo(WatchMessage.requestCredentials.dictionary)
    }

    private func handle(_ dict: [String: Any]) {
        guard let message = WatchMessage(dict) else { return }
        switch message {
        case let .credentials(url, token, deviceID):
            Task { @MainActor in
                WatchModel.shared.receiveCredentials(serverURL: url, token: token, deviceID: deviceID)
            }
        case .relayAck, .requestCredentials:
            break
        }
    }

    // MARK: WCSessionDelegate

    func session(_ session: WCSession, activationDidCompleteWith state: WCSessionActivationState, error: (any Error)?) {
        guard state == .activated else { return }
        if !session.receivedApplicationContext.isEmpty {
            handle(session.receivedApplicationContext)
        }
        Task { @MainActor in
            if WatchModel.shared.paired == nil {
                PhoneLink.shared.requestCredentials()
            }
            await WatchModel.shared.pump()
        }
    }

    func session(_ session: WCSession, didReceiveApplicationContext applicationContext: [String: Any]) {
        handle(applicationContext)
    }

    func session(_ session: WCSession, didReceiveMessage message: [String: Any]) {
        handle(message)
    }

    func session(_ session: WCSession, didReceiveUserInfo userInfo: [String: Any] = [:]) {
        handle(userInfo)
    }

    func session(_ session: WCSession, didFinish fileTransfer: WCSessionFileTransfer, error: (any Error)?) {
        guard let id = RelayMetadata(fileTransfer.file.metadata)?.id else { return }
        let outcome: UploadOutcome = error == nil
            ? .relayed
            : .retryable(reason: error?.localizedDescription ?? "", retryAfter: nil)
        Task { @MainActor in
            await WatchModel.shared.finish(id, outcome)
        }
    }

    func sessionReachabilityDidChange(_ session: WCSession) {
        guard session.isReachable else { return }
        Task { @MainActor in await WatchModel.shared.pump() }
    }
}
