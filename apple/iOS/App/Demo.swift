import Foundation
import SpringbudKit

/// Screens the app can render from demo data, for screenshots: launch with
/// `-SpringbudDemo <screen>` (see `apple/scripts/screenshots.sh`).
enum DemoScreen: String, CaseIterable {
    case onboarding, idle, recording, status, history, approval, privacy

    static func fromLaunchArguments() -> DemoScreen? {
        UserDefaults.standard.string(forKey: "SpringbudDemo").flatMap(DemoScreen.init(rawValue:))
    }
}

@MainActor
enum Demo {
    static var swedish: Bool { Locale.preferredLanguages.first?.hasPrefix("sv") ?? false }

    static let server = PairedServer(
        serverURL: URL(string: "https://springbud.example.com")!,
        deviceID: "0193a5b0-demo",
        deviceName: "iPhone",
        isAdmin: true
    )

    static func notes(now: Date = Date()) -> [Note] {
        let sv = swedish
        func ago(_ minutes: Double) -> Date { now.addingTimeInterval(-minutes * 60) }
        return [
            Note(
                id: "n-working", status: .working, createdAt: ago(0.2), language: sv ? "sv" : "en",
                transcript: sv ? "Påminn mig att ringa veterinären i morgon klockan nio" : "Remind me to call the vet tomorrow at nine",
                target: "claude_code"
            ),
            Note(
                id: "n-approval", status: .needsApproval, createdAt: ago(14), language: sv ? "sv" : "en",
                transcript: sv ? "Skicka ett sms till Anna att jag är tio minuter sen" : "Text Anna that I'm ten minutes late",
                target: "claude_code",
                instruction: sv ? "Skicka till Anna: ”Jag är 10 min sen”" : "Send to Anna: “I'm 10 minutes late”",
                risk: "message",
                approvalReason: sv ? "Skickar ett meddelande till någon annan" : "Sends a message to someone else",
                actions: [ToolCall(app: "messages", tool: "send_message", args: .object(["to": .string("Anna"), "text": .string(sv ? "Jag är 10 min sen" : "I'm 10 minutes late")]))]
            ),
            Note(
                id: "n-done", status: .done, createdAt: ago(62), finishedAt: ago(61), language: sv ? "sv" : "en",
                transcript: sv ? "Lägg till smör och havremjölk på inköpslistan" : "Add butter and oat milk to the shopping list",
                target: "claude_code",
                summary: sv ? "Lade till smör och havremjölk på Inköpslistan" : "Added butter and oat milk to the shopping list",
                result: sv ? "Klart. Inköpslistan har nu 7 saker." : "Done. The shopping list now has 7 items."
            ),
            Note(
                id: "n-answer", status: .done, createdAt: ago(180), finishedAt: ago(180), language: "en",
                transcript: sv ? "Hur länge ska ett ägg koka för att bli löskokt" : "How long should I boil an egg for a soft yolk",
                summary: sv ? "Sex minuter i kokande vatten" : "Six minutes in boiling water",
                result: sv ? "Ungefär sex minuter från att ägget läggs i kokande vatten, sedan kallt vatten." : "About six minutes from when the egg goes into boiling water, then cold water."
            ),
            Note(
                id: "n-failed", status: .failed, createdAt: ago(1500), language: sv ? "sv" : "en",
                transcript: sv ? "Tänd lamporna i köket" : "Turn on the kitchen lights",
                target: "home",
                error: sv ? "Hemautomationen svarade inte inom tidsgränsen." : "The home automation webhook timed out."
            ),
        ]
    }

    static func apply(_ screen: DemoScreen, to model: AppModel) {
        model.settings.hasOnboarded = screen != .onboarding
        guard screen != .onboarding else {
            model.setDemoState(paired: nil, notes: [], outbox: [], lastClipID: nil)
            return
        }
        var notes = notes()
        var outbox: [OutboxItem] = []
        var last: String?
        switch screen {
        case .idle:
            notes.removeFirst()
            var item = OutboxItem(id: "local-done", createdAt: notes[1].createdAt, source: .phone)
            item.state = .sent
            item.serverNoteID = "n-done"
            outbox = [item]
            last = item.id
        case .status:
            var item = OutboxItem(id: "local-working", createdAt: notes[0].createdAt, source: .phone)
            item.state = .sent
            item.serverNoteID = "n-working"
            outbox = [item]
            last = item.id
        case .history:
            var waiting = OutboxItem(id: "local-waiting", createdAt: Date(), source: .watch)
            waiting.lastError = "offline"
            outbox = [waiting]
        case .recording:
            model.recorder.showDemo(elapsed: 4.2)
        case .approval:
            model.openNoteID = "n-approval"
            model.tab = .history
        case .privacy:
            model.tab = .settings
            model.settingsPath = [.privacy]
        case .onboarding:
            break
        }
        if screen == .history { model.tab = .history }
        model.setDemoState(paired: server, notes: notes, outbox: outbox, lastClipID: last)
    }
}
