import AppIntents
import Foundation
import SpringbudKit

/// What the intents do, in the app's process.
@MainActor
enum IntentActions {
    /// Starts a recording; false if it couldn't start here (not paired, no microphone access, or
    /// the system doesn't allow recording from the background in this state).
    static func startRecording() async -> Bool {
        let model = AppModel.shared
        guard model.paired != nil else { return false }
        await model.startRecording(from: .intent)
        return model.recorder.isRecording
    }

    static func stopRecording() {
        AppModel.shared.recorder.stop()
    }

    static func openRecorder() {
        AppModel.shared.open(.record)
    }
}

/// "Send a note" with typed or dictated text (Siri asks what to send). The note goes through the
/// outbox like a recording, so it is kept and retried if the server can't be reached.
struct SendTextNoteIntent: AppIntent {
    static let title: LocalizedStringResource = "Send a note"
    static let description = IntentDescription("Sends a text note to your Springbud server.")

    @Parameter(title: "Note", requestValueDialog: "What should I send?")
    var text: String

    func perform() async throws -> some IntentResult & ProvidesDialog {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else {
            throw $text.needsValueError("What should I send?")
        }
        guard await AppModel.shared.sendText(trimmed) else {
            return .result(dialog: "Pair Springbud with your server first.")
        }
        return .result(dialog: "Sending it to Springbud.")
    }
}

struct SpringbudShortcuts: AppShortcutsProvider {
    static var appShortcuts: [AppShortcut] {
        AppShortcut(
            intent: RecordNoteIntent(),
            phrases: [
                "Record a note in \(.applicationName)",
                "Take a note with \(.applicationName)",
                "Talk to \(.applicationName)",
            ],
            shortTitle: "Record a note",
            systemImageName: "mic.fill"
        )
        AppShortcut(
            intent: SendTextNoteIntent(),
            phrases: [
                "Send a note to \(.applicationName)",
                "Tell \(.applicationName)",
            ],
            shortTitle: "Send a note",
            systemImageName: "text.bubble"
        )
    }
}
