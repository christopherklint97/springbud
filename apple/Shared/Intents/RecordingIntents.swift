import AppIntents
import Foundation

// Compiled into the app and the widget extension (the Control and the Live Activity's stop button
// refer to these intents). They always run in the app's process; the extension's copies are never
// performed, so their bodies are empty there.

/// Starts recording a note from Siri, Shortcuts, the Action Button or a Control. A Live Activity
/// shows while it records. If the system won't let the app start recording from where it was
/// invoked (for example on some locked-device paths), it asks to continue in the app, which opens
/// straight into recording.
struct RecordNoteIntent: AudioRecordingIntent {
    static let title: LocalizedStringResource = "Record a note"
    static let description = IntentDescription("Records a voice note and sends it to your Springbud server.")

    func perform() async throws -> some IntentResult {
        #if !WIDGET_EXTENSION
        guard await IntentActions.startRecording() else {
            throw needsToContinueInForegroundError(IntentDialog("Open Springbud to record.")) {
                IntentActions.openRecorder()
            }
        }
        #endif
        return .result()
    }
}

/// The stop button in the Live Activity.
struct StopRecordingIntent: LiveActivityIntent {
    static let title: LocalizedStringResource = "Stop recording"
    static let isDiscoverable = false

    func perform() async throws -> some IntentResult {
        #if !WIDGET_EXTENSION
        await IntentActions.stopRecording()
        #endif
        return .result()
    }
}

#if !WIDGET_EXTENSION
// Not available in app extensions; the widget extension only needs the intent's type.
extension RecordNoteIntent: ForegroundContinuableIntent {}
#endif
