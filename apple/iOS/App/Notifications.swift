import Foundation
import SpringbudKit
import UIKit
import UserNotifications

/// Local notifications for status changes while the app is alive (in the foreground or running
/// in the background), with Approve / Reject actions on notes that wait for approval.
enum Notifications {
    static let approvalCategory = "NEEDS_APPROVAL"
    static let resultCategory = "RESULT"
    static let approveAction = "APPROVE"
    static let rejectAction = "REJECT"

    static func registerCategories() {
        let approve = UNNotificationAction(
            identifier: approveAction,
            title: String(localized: "Approve"),
            options: [.authenticationRequired]
        )
        let reject = UNNotificationAction(
            identifier: rejectAction,
            title: String(localized: "Reject"),
            options: [.destructive, .authenticationRequired]
        )
        UNUserNotificationCenter.current().setNotificationCategories([
            UNNotificationCategory(identifier: approvalCategory, actions: [approve, reject], intentIdentifiers: []),
            UNNotificationCategory(identifier: resultCategory, actions: [], intentIdentifiers: []),
        ])
    }

    static func requestAuthorization() async -> Bool {
        (try? await UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound, .badge])) ?? false
    }

    /// Posts one notification for a note that reached a state the user cares about.
    static func post(for note: Note) {
        let content = UNMutableNotificationContent()
        content.threadIdentifier = "notes"
        content.userInfo = ["noteID": note.id]
        let heard = note.transcript.map { "“\($0.prefix(80))”" } ?? ""
        switch note.status {
        case .done:
            content.title = String(localized: "Done")
            content.body = note.summary ?? note.result.map { String($0.prefix(160)) } ?? heard
            content.categoryIdentifier = resultCategory
        case .needsApproval:
            content.title = String(localized: "Needs your approval")
            content.body = note.approvalReason ?? note.instruction ?? heard
            content.categoryIdentifier = approvalCategory
        case .failed:
            content.title = String(localized: "Failed")
            content.body = note.error ?? heard
            content.categoryIdentifier = resultCategory
        case .rejected:
            return
        default:
            return
        }
        content.sound = .default
        let request = UNNotificationRequest(identifier: "note-\(note.id)-\(note.status.rawValue)", content: content, trigger: nil)
        UNUserNotificationCenter.current().add(request)
    }

    /// Once, after uploads have failed for a while.
    static func postWaiting(count: Int) {
        let content = UNMutableNotificationContent()
        content.title = String(localized: "Recordings waiting")
        content.body = String(localized: "\(count) recordings haven't reached your server yet. They will be sent automatically.")
        content.threadIdentifier = "outbox"
        let request = UNNotificationRequest(identifier: "outbox-waiting", content: content, trigger: nil)
        UNUserNotificationCenter.current().add(request)
    }
}

/// Push notifications are not switched on yet: they need the Push Notifications capability (a
/// paid developer account) and a server endpoint that stores device push tokens. This is the
/// seam: flip `isEnabled`, add the `aps-environment` entitlement, and implement `upload`.
enum PushRegistration {
    static let isEnabled = false

    @MainActor
    static func registerIfEnabled() {
        guard isEnabled else { return }
        UIApplication.shared.registerForRemoteNotifications()
    }

    /// Sends the APNs device token to the server (`POST /v1/devices/push-token`, not built yet).
    static func upload(deviceToken: Data, client: APIClient?) async {
        guard isEnabled, let client else { return }
        let hex = deviceToken.map { String(format: "%02x", $0) }.joined()
        #if DEBUG
        let environment = "development"
        #else
        let environment = "production"
        #endif
        let request = client.request(
            "POST", "v1/devices/push-token",
            json: ["token": hex, "environment": environment, "topic": Bundle.main.bundleIdentifier ?? ""]
        )
        _ = try? await client.send(request)
    }
}

@MainActor
enum Haptics {
    static func started() { UIImpactFeedbackGenerator(style: .medium).impactOccurred() }
    static func stopped() { UIImpactFeedbackGenerator(style: .light).impactOccurred() }
    static func sent() { UINotificationFeedbackGenerator().notificationOccurred(.success) }
    static func queued() { UINotificationFeedbackGenerator().notificationOccurred(.warning) }
    static func failed() { UINotificationFeedbackGenerator().notificationOccurred(.error) }
    static func discarded() { UIImpactFeedbackGenerator(style: .soft).impactOccurred(intensity: 0.6) }
}
