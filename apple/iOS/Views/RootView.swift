import SpringbudKit
import SwiftUI

struct RootView: View {
    @Environment(AppModel.self) private var model

    var body: some View {
        @Bindable var model = model
        Group {
            if model.paired == nil || !model.settings.hasOnboarded {
                OnboardingView()
            } else {
                TabView(selection: $model.tab) {
                    Tab("Talk", systemImage: "mic.fill", value: AppModel.Tab.talk) {
                        TalkView()
                    }
                    Tab("History", systemImage: "list.bullet", value: AppModel.Tab.history) {
                        HistoryView()
                    }
                    .badge(model.timeline.filter { $0.status == .needsApproval }.count)
                    Tab("Settings", systemImage: "gearshape", value: AppModel.Tab.settings) {
                        SettingsView()
                    }
                }
            }
        }
        .alert(
            "Something went wrong",
            isPresented: Binding(
                get: { model.errorMessage != nil && model.tab != .talk },
                set: { if !$0 { model.errorMessage = nil } }
            ),
            actions: { Button("OK") { model.errorMessage = nil } },
            message: { Text(model.errorMessage ?? "") }
        )
    }
}
