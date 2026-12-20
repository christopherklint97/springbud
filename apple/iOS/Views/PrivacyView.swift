import SpringbudKit
import SwiftUI

/// "Where your audio goes": a plain account of the path a recording takes.
struct PrivacyView: View {
    @Environment(AppModel.self) private var model

    private var serverName: String {
        model.paired?.serverURL.host() ?? String(localized: "your server")
    }

    var body: some View {
        List {
            Section {
                step("mic", "On this iPhone",
                     "Springbud only records after you tap record, start a recording from Siri, a shortcut or a control, or record on your Apple Watch. The recording stays in the app until your server confirms it has it, then it is deleted from the iPhone.")
                step("text.bubble", "Speech to text",
                     "If a speech model is installed (Settings → Transcription), the words are recognised on this iPhone and nothing leaves it for that step. Otherwise your server transcribes the audio.")
                step("server.rack", "Your server",
                     "Recordings go only to the server you paired with: \(serverName). Springbud has no servers of its own, no accounts and no analytics.")
                step("cloud", "What your server sends on",
                     "When the server transcribes, the audio goes to the speech model your server is set up with. The text of your note goes to the model that decides what to do, and to the agent that does it. A note that already has text from this iPhone is not sent for transcription.")
                step("trash", "Deleted when done",
                     "By default your server deletes the audio as soon as the note has been handled. The text, summary and result stay in your history.")
            } footer: {
                Text("Whoever runs the server decides which models it uses and how long it keeps things. Springbud is open source, so you can check every step.")
            }
        }
        .navigationTitle("Where your audio goes")
    }

    private func step(_ symbol: String, _ title: LocalizedStringKey, _ text: LocalizedStringKey) -> some View {
        Label {
            VStack(alignment: .leading, spacing: 4) {
                Text(title).font(.headline)
                Text(text).font(.subheadline).foregroundStyle(.secondary)
            }
            .padding(.vertical, 4)
        } icon: {
            Image(systemName: symbol).foregroundStyle(Color.accentColor)
        }
        .accessibilityElement(children: .combine)
    }
}
