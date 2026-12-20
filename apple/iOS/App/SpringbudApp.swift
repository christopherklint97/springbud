import SpringbudKit
import SwiftUI

@main
struct SpringbudApp: App {
    var body: some Scene {
        WindowGroup {
            ContentUnavailableView("Springbud", systemImage: "waveform", description: Text("Talk to your own agents."))
        }
    }
}
