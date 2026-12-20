import SpringbudKit
import SwiftUI
import UIKit
import UserNotifications
import WidgetKit

@main
struct SpringbudApp: App {
    @UIApplicationDelegateAdaptor(AppDelegate.self) private var delegate
    @Environment(\.scenePhase) private var scenePhase
    @State private var model = AppModel.shared

    var body: some Scene {
        WindowGroup {
            RootView()
                .environment(model)
                .onOpenURL { url in
                    if let link = DeepLink(url: url) { model.open(link) }
                }
        }
        .onChange(of: scenePhase) { _, phase in
            switch phase {
            case .active: model.becameActive()
            case .background: model.enteredBackground()
            default: break
            }
        }
    }
}

final class AppDelegate: NSObject, UIApplicationDelegate, UNUserNotificationCenterDelegate {
    func application(
        _ application: UIApplication,
        didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil
    ) -> Bool {
        UNUserNotificationCenter.current().delegate = self
        Notifications.registerCategories()
        guard AppModel.shared.demo == nil else { return true }
        WatchBridge.shared.activate()
        RecordingActivityController.shared.attach(to: AppModel.shared)
        PushRegistration.registerIfEnabled()
        Task { await AppModel.shared.uploader.pump() }
        return true
    }

    /// Background upload events: recreate the session so its delegate gets them.
    func application(
        _ application: UIApplication,
        handleEventsForBackgroundURLSession identifier: String,
        completionHandler: @escaping () -> Void
    ) {
        guard identifier == BackgroundUploader.identifier else {
            completionHandler()
            return
        }
        AppModel.shared.backgroundEventsCompletion = completionHandler
        _ = AppModel.shared.uploader.session
    }

    func application(_ application: UIApplication, didRegisterForRemoteNotificationsWithDeviceToken deviceToken: Data) {
        Task { await PushRegistration.upload(deviceToken: deviceToken, client: AppModel.shared.client) }
    }

    // MARK: UNUserNotificationCenterDelegate

    nonisolated func userNotificationCenter(
        _ center: UNUserNotificationCenter,
        willPresent notification: UNNotification
    ) async -> UNNotificationPresentationOptions {
        [.banner, .list, .sound]
    }

    nonisolated func userNotificationCenter(
        _ center: UNUserNotificationCenter,
        didReceive response: UNNotificationResponse
    ) async {
        let info = response.notification.request.content.userInfo
        guard let id = info["noteID"] as? String else { return }
        switch response.actionIdentifier {
        case Notifications.approveAction:
            await AppModel.shared.perform(.approve, on: id)
        case Notifications.rejectAction:
            await AppModel.shared.perform(.reject, on: id)
        default:
            await AppModel.shared.open(.note(id))
        }
    }
}

enum WidgetRefresher {
    static func reload() {
        WidgetCenter.shared.reloadAllTimelines()
    }
}
