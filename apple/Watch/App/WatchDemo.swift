import Foundation
import SpringbudKit

/// Screens for screenshots: launch with `-SpringbudDemo <screen>`.
enum WatchDemoScreen: String {
    case idle, recording, status, history

    static func fromLaunchArguments() -> WatchDemoScreen? {
        UserDefaults.standard.string(forKey: "SpringbudDemo").flatMap(WatchDemoScreen.init(rawValue:))
    }
}

@MainActor
enum WatchDemo {
    static func apply(_ screen: WatchDemoScreen, to model: WatchModel) {
        let sv = Locale.preferredLanguages.first?.hasPrefix("sv") ?? false
        let now = Date()
        let notes = [
            Note(id: "w1", status: .working, createdAt: now.addingTimeInterval(-20),
                 transcript: sv ? "Lägg till mjölk på inköpslistan" : "Add milk to the shopping list"),
            Note(id: "w2", status: .needsApproval, createdAt: now.addingTimeInterval(-900),
                 transcript: sv ? "Sms:a Anna att jag är sen" : "Text Anna that I'm late",
                 approvalReason: sv ? "Skickar ett meddelande" : "Sends a message"),
            Note(id: "w3", status: .done, createdAt: now.addingTimeInterval(-4000),
                 transcript: sv ? "Påminn mig om tandläkaren på fredag" : "Remind me about the dentist on Friday",
                 summary: sv ? "Påminnelse fredag 08:00" : "Reminder set for Friday 8:00"),
        ]
        var item = OutboxItem(id: "local-w1", createdAt: notes[0].createdAt, source: .watch)
        item.state = .sent
        item.serverNoteID = "w1"
        let server = PairedServer(serverURL: URL(string: "https://springbud.example.com")!)
        switch screen {
        case .idle:
            model.setDemoState(paired: server, notes: Array(notes.dropFirst()), outbox: [], lastClipID: nil)
        case .recording:
            model.setDemoState(paired: server, notes: [], outbox: [], lastClipID: nil)
            model.recorder.showDemo(elapsed: 3.4)
        case .status:
            model.setDemoState(paired: server, notes: notes, outbox: [item], lastClipID: item.id)
        case .history:
            model.setDemoState(paired: server, notes: notes, outbox: [item], lastClipID: nil)
        }
    }
}
