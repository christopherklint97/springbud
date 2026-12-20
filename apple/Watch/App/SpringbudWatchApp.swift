import SpringbudKit
import SwiftUI

@main
struct SpringbudWatchApp: App {
    @Environment(\.scenePhase) private var scenePhase
    @State private var model = WatchModel.shared

    init() {
        if WatchModel.shared.demo == nil { PhoneLink.shared.activate() }
    }

    var body: some Scene {
        WindowGroup {
            WatchRootView()
                .environment(model)
                .onOpenURL { url in
                    if let link = DeepLink(url: url) { model.open(link) }
                }
        }
        .onChange(of: scenePhase) { _, phase in
            switch phase {
            case .active: model.becameActive()
            case .inactive, .background: model.becameInactive()
            @unknown default: break
            }
        }
    }
}
