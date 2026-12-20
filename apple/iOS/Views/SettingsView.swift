import SpringbudKit
import SwiftUI

struct SettingsView: View {
    @Environment(AppModel.self) private var model
    @State private var confirmUnpair = false

    var body: some View {
        @Bindable var model = model
        @Bindable var settings = model.settings
        NavigationStack(path: $model.settingsPath) {
            Form {
                Section("Server") {
                    if let paired = model.paired {
                        LabeledContent("Address") {
                            Text(paired.serverURL.host() ?? paired.serverURL.absoluteString)
                                .textSelection(.enabled)
                        }
                        if let name = paired.deviceName {
                            LabeledContent("This device") { Text(name) }
                        }
                    }
                    if model.needsPairing {
                        Button("Pair again") {
                            Task { await model.unpair() }
                        }
                    }
                    if model.paired?.isAdmin == true {
                        NavigationLink(value: AppModel.SettingsRoute.connections) {
                            Label("Connections", systemImage: "puzzlepiece.extension")
                        }
                    }
                }

                Section {
                    Toggle("Stop when I pause", isOn: $settings.autoStop)
                    if settings.autoStop {
                        VStack(alignment: .leading) {
                            Text("Pause length: \(settings.silenceWindow, format: .number.precision(.fractionLength(1))) s")
                            Slider(value: $settings.silenceWindow, in: 2.5...6, step: 0.5) {
                                Text("Pause length")
                            }
                        }
                    }
                    NavigationLink(value: AppModel.SettingsRoute.transcription) {
                        LabeledContent("Transcription") { Text(settings.transcription.label) }
                    }
                } header: {
                    Text("Recording")
                } footer: {
                    Text("Recording never stops before you have started speaking. Clips with no speech are not sent.")
                }

                Section {
                    LabeledContent("Waiting to send") { Text(model.waitingCount, format: .number) }
                    if model.waitingCount > 0 {
                        Button("Send now") { model.retryUploadsNow() }
                    }
                    if WatchBridge.shared.watchAppInstalled {
                        Button("Send pairing to Apple Watch") { WatchBridge.shared.sendCredentials() }
                    }
                } header: {
                    Text("Sending")
                }

                Section {
                    NavigationLink(value: AppModel.SettingsRoute.privacy) {
                        Label("Where your audio goes", systemImage: "hand.raised")
                    }
                    Link(destination: URL(string: "https://github.com/christopherklint97/springbud")!) {
                        Label("Source code", systemImage: "chevron.left.forwardslash.chevron.right")
                    }
                }

                Section {
                    Button("Unpair this iPhone", role: .destructive) { confirmUnpair = true }
                } footer: {
                    Text("Version \(Self.version) (\(Self.build))")
                }
            }
            .navigationTitle("Settings")
            .navigationDestination(for: AppModel.SettingsRoute.self) { route in
                switch route {
                case .connections: ConnectionsView()
                case .privacy: PrivacyView()
                case .transcription: TranscriptionSettingsView()
                }
            }
            .confirmationDialog("Unpair this iPhone?", isPresented: $confirmUnpair, titleVisibility: .visible) {
                Button("Unpair", role: .destructive) { Task { await model.unpair() } }
            } message: {
                Text("The server forgets this device. Recordings that haven't been sent stay here until you pair again.")
            }
            .onChange(of: settings.autoStop) { model.applyRecorderSettings() }
            .onChange(of: settings.silenceWindow) { model.applyRecorderSettings() }
        }
    }
}

extension SettingsView {
    static var version: String { Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "" }
    static var build: String { Bundle.main.object(forInfoDictionaryKey: "CFBundleVersion") as? String ?? "" }
}

extension AppSettings.Transcription {
    var label: LocalizedStringKey {
        switch self {
        case .auto: "Automatic"
        case .swedish: "Swedish"
        case .english: "English"
        case .server: "On the server"
        }
    }
}

struct TranscriptionSettingsView: View {
    @Environment(AppModel.self) private var model
    @State private var states: [String: OnDeviceTranscription.ModelState] = [:]
    @State private var installing: Set<String> = []

    private let languages: [(id: String, locale: Locale, name: LocalizedStringKey)] = [
        ("sv", Locale(identifier: "sv-SE"), "Swedish"),
        ("en", Locale(identifier: "en-US"), "English"),
    ]

    var body: some View {
        @Bindable var settings = model.settings
        Form {
            Section {
                Picker("Transcription", selection: $settings.transcription) {
                    ForEach(AppSettings.Transcription.allCases) { option in
                        Text(option.label).tag(option)
                    }
                }
                .pickerStyle(.inline)
                .labelsHidden()
            } footer: {
                Text("On this iPhone, speech is turned into text before anything is sent, and the audio goes along so your server can check it. Automatic tries Swedish and English and keeps the clearer result. If no speech model is installed, your server transcribes the audio.")
            }

            Section("Speech models on this iPhone") {
                ForEach(languages, id: \.id) { lang in
                    HStack {
                        Text(lang.name)
                        Spacer()
                        switch states[lang.id] {
                        case .installed?:
                            Label("Installed", systemImage: "checkmark.circle.fill")
                                .foregroundStyle(.green)
                        case .downloadable?:
                            if installing.contains(lang.id) {
                                ProgressView()
                            } else {
                                Button("Download") { install(lang.id, lang.locale) }
                            }
                        case .unsupported?:
                            Text("Not available").foregroundStyle(.secondary)
                        case nil:
                            ProgressView()
                        }
                    }
                }
            }
        }
        .navigationTitle("Transcription")
        .task { await loadStates() }
    }

    private func loadStates() async {
        for lang in languages {
            states[lang.id] = model.demo != nil ? .installed : await OnDeviceTranscription.state(for: lang.locale)
        }
    }

    private func install(_ id: String, _ locale: Locale) {
        installing.insert(id)
        Task {
            try? await OnDeviceTranscription.install(locale)
            installing.remove(id)
            states[id] = await OnDeviceTranscription.state(for: locale)
        }
    }
}
