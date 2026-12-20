import SpringbudKit
import SwiftUI
import WidgetKit

/// Complications and the Smart Stack widget: one tap opens the watch app straight into
/// recording (the watch has no Action Button).
@main
struct SpringbudWatchWidgets: WidgetBundle {
    var body: some Widget {
        RecordComplication()
    }
}

struct RecordEntry: WidgetKit.TimelineEntry {
    let date: Date
}

struct RecordProvider: TimelineProvider {
    func placeholder(in context: Context) -> RecordEntry { RecordEntry(date: Date()) }

    func getSnapshot(in context: Context, completion: @escaping (RecordEntry) -> Void) {
        completion(RecordEntry(date: Date()))
    }

    func getTimeline(in context: Context, completion: @escaping (WidgetKit.Timeline<RecordEntry>) -> Void) {
        completion(WidgetKit.Timeline(entries: [RecordEntry(date: Date())], policy: .never))
    }
}

struct RecordComplication: Widget {
    var body: some WidgetConfiguration {
        StaticConfiguration(kind: "record", provider: RecordProvider()) { _ in
            RecordComplicationView()
                .widgetURL(AppConfig.recordURL)
                .containerBackground(.fill.tertiary, for: .widget)
        }
        .configurationDisplayName("Record a note")
        .description("Opens Springbud and starts recording.")
        .supportedFamilies([.accessoryCircular, .accessoryCorner, .accessoryRectangular, .accessoryInline])
    }
}

struct RecordComplicationView: View {
    @Environment(\.widgetFamily) private var family

    var body: some View {
        switch family {
        case .accessoryCorner:
            Image(systemName: "mic.fill")
                .font(.title2)
                .widgetLabel { Text("Record") }
                .accessibilityLabel(Text("Record a note"))
        case .accessoryInline:
            Label("Record a note", systemImage: "mic.fill")
        case .accessoryRectangular:
            HStack {
                Image(systemName: "mic.circle.fill").font(.title).widgetAccentable()
                VStack(alignment: .leading) {
                    Text("Springbud").font(.headline)
                    Text("Tap to talk").font(.caption)
                }
                Spacer(minLength: 0)
            }
        default:
            ZStack {
                AccessoryWidgetBackground()
                Image(systemName: "mic.fill").font(.title2)
            }
            .accessibilityLabel(Text("Record a note"))
        }
    }
}
