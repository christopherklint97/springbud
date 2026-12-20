import AVFoundation
import SpringbudKit
import SwiftUI
import VisionKit

struct OnboardingView: View {
    @Environment(AppModel.self) private var model
    @State private var started = false

    var body: some View {
        NavigationStack {
            Group {
                if model.paired != nil {
                    PermissionsStep()
                } else if started || model.demo == .onboarding {
                    PairStep()
                } else {
                    WelcomeStep { started = true }
                }
            }
            .animation(.default, value: model.paired != nil)
        }
    }
}

private struct WelcomeStep: View {
    let next: () -> Void

    var body: some View {
        VStack(spacing: 24) {
            Spacer()
            Image(systemName: "leaf.fill")
                .font(.system(size: 64))
                .foregroundStyle(Color.accentColor)
                .accessibilityHidden(true)
            Text("Springbud")
                .font(.largeTitle.bold())
            Text("Say what you need. Your own server turns it into a task for your agents, and asks before anything risky.")
                .font(.title3)
                .multilineTextAlignment(.center)
                .foregroundStyle(.secondary)
            Spacer()
            Button(action: next) {
                Text("Get started").frame(maxWidth: .infinity)
            }
            .buttonStyle(.borderedProminent)
            .controlSize(.large)
        }
        .padding(32)
    }
}

private struct PairStep: View {
    @Environment(AppModel.self) private var model
    @State private var server = ""
    @State private var code = ""
    @State private var busy = false
    @State private var error: String?
    @State private var scanning = false
    @FocusState private var focus: Field?

    private enum Field { case server, code }

    var body: some View {
        Form {
            Section {
                Button {
                    scanning = true
                } label: {
                    Label("Scan pairing QR code", systemImage: "qrcode.viewfinder")
                        .foregroundStyle(.white) // in a list the icon would take the accent colour
                        .frame(maxWidth: .infinity)
                }
                .buttonStyle(.borderedProminent)
                .controlSize(.large)
                .listRowInsets(EdgeInsets())
                .listRowBackground(Color.clear)
            } footer: {
                Text("On your server's web page, open Settings → Pair a device.")
            }

            Section {
                TextField("https://springbud.example.com", text: $server)
                    .textContentType(.URL)
                    .keyboardType(.URL)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                    .focused($focus, equals: .server)
                    .submitLabel(.next)
                    .onSubmit { focus = .code }
                    .accessibilityLabel(Text("Server address"))
            } header: {
                Text("Or type the address and code")
            } footer: {
                Text("The address of the Springbud server you run, for example https://springbud.example.com.")
            }

            Section("Pairing code") {
                TextField("ABCD-1234", text: $code)
                    .textInputAutocapitalization(.characters)
                    .autocorrectionDisabled()
                    .font(.body.monospaced())
                    .focused($focus, equals: .code)
                    .submitLabel(.go)
                    .onSubmit(pair)
                    .accessibilityLabel(Text("Pairing code"))
            }

            if let error {
                Section {
                    Label(error, systemImage: "exclamationmark.triangle.fill")
                        .foregroundStyle(.red)
                }
            }

            Section {
                Button(action: pair) {
                    HStack {
                        Spacer()
                        if busy { ProgressView() } else { Text("Pair") }
                        Spacer()
                    }
                }
                .disabled(busy || server.isEmpty || code.isEmpty)
            }
        }
        .navigationTitle("Pair with your server")
        .sheet(isPresented: $scanning) {
            QRScannerSheet { text in
                scanning = false
                take(text)
            }
        }
        .onChange(of: code) { _, new in
            // A pasted pairing link fills both fields.
            if new.contains("://"), let input = Pairing.parse(new) {
                take(new, input: input)
            }
        }
    }

    private func take(_ text: String, input: PairingInput? = nil) {
        guard let input = input ?? Pairing.parse(text) else {
            error = String(localized: "That isn't a Springbud pairing code.")
            return
        }
        if let url = input.serverURL { server = url.absoluteString }
        code = input.code
        error = nil
        if input.serverURL != nil || !server.isEmpty { pair() }
    }

    private func pair() {
        guard !busy else { return }
        guard let url = Pairing.normalizeServerURL(server) else {
            error = String(localized: "Check the server address. It should start with https://.")
            return
        }
        guard let normalized = Pairing.normalizeCode(code) else {
            error = String(localized: "Check the pairing code.")
            return
        }
        busy = true
        error = nil
        Task {
            defer { busy = false }
            do {
                try await model.pair(serverURL: url, code: normalized)
            } catch APIError.http(let status, _, let message) where status == 400 || status == 404 || status == 410 {
                error = message ?? String(localized: "That code didn't work. Codes expire after a few minutes; make a new one.")
            } catch let apiError as APIError {
                error = apiError.serverMessage ?? String(localized: "Pairing failed. Try again.")
            } catch {
                self.error = String(localized: "Can't reach \(url.host() ?? url.absoluteString). Check the address and your connection.")
            }
        }
    }
}

private struct PermissionsStep: View {
    @Environment(AppModel.self) private var model
    @State private var micGranted = Recorder.permissionGranted
    @State private var asked = false

    var body: some View {
        VStack(alignment: .leading, spacing: 24) {
            Label("Paired with \(model.paired?.serverURL.host() ?? "")", systemImage: "checkmark.circle.fill")
                .font(.headline)
                .foregroundStyle(.green)

            Text("Two permissions")
                .font(.largeTitle.bold())

            VStack(alignment: .leading, spacing: 16) {
                row("mic.fill", "Microphone", "Needed to record notes. Springbud only listens after you start a recording.")
                row("bell.fill", "Notifications", "So you hear when a task is done or needs your approval. Optional.")
            }

            Spacer()

            Button {
                Task { await ask() }
            } label: {
                Text(asked ? "Start using Springbud" : "Continue").frame(maxWidth: .infinity)
            }
            .buttonStyle(.borderedProminent)
            .controlSize(.large)

            if asked, !micGranted {
                Text("Without the microphone you can still send typed notes with Siri. You can allow it later in Settings → Privacy & Security → Microphone.")
                    .font(.footnote)
                    .foregroundStyle(.secondary)
            }
        }
        .padding(32)
    }

    private func row(_ symbol: String, _ title: LocalizedStringKey, _ text: LocalizedStringKey) -> some View {
        Label {
            VStack(alignment: .leading, spacing: 2) {
                Text(title).font(.headline)
                Text(text).foregroundStyle(.secondary)
            }
        } icon: {
            Image(systemName: symbol).foregroundStyle(Color.accentColor)
        }
        .accessibilityElement(children: .combine)
    }

    private func ask() async {
        if asked {
            model.settings.hasOnboarded = true
            return
        }
        micGranted = await Recorder.requestPermission()
        _ = await Notifications.requestAuthorization()
        asked = true
        if micGranted { model.settings.hasOnboarded = true }
    }
}

/// Scans the pairing QR code from the server's web page.
private struct QRScannerSheet: View {
    let found: (String) -> Void
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            Group {
                if DataScannerViewController.isSupported, DataScannerViewController.isAvailable {
                    QRScanner(found: found).ignoresSafeArea()
                } else {
                    ContentUnavailableView(
                        "Camera not available",
                        systemImage: "camera",
                        description: Text("Type the server address and the code instead, or allow camera access in Settings.")
                    )
                }
            }
            .navigationTitle("Scan QR code")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel") { dismiss() }
                }
            }
        }
    }
}

private struct QRScanner: UIViewControllerRepresentable {
    let found: (String) -> Void

    func makeCoordinator() -> Coordinator { Coordinator(found: found) }

    func makeUIViewController(context: Context) -> DataScannerViewController {
        let scanner = DataScannerViewController(
            recognizedDataTypes: [.barcode(symbologies: [.qr])],
            qualityLevel: .balanced,
            isHighlightingEnabled: true
        )
        scanner.delegate = context.coordinator
        try? scanner.startScanning()
        return scanner
    }

    func updateUIViewController(_ controller: DataScannerViewController, context: Context) {}

    @MainActor
    final class Coordinator: NSObject, DataScannerViewControllerDelegate {
        let found: (String) -> Void
        private var done = false

        init(found: @escaping (String) -> Void) { self.found = found }

        func dataScanner(_ scanner: DataScannerViewController, didAdd items: [RecognizedItem], allItems: [RecognizedItem]) {
            guard !done else { return }
            for item in items {
                if case let .barcode(code) = item, let text = code.payloadStringValue, Pairing.parse(text) != nil {
                    done = true
                    scanner.stopScanning()
                    found(text)
                    return
                }
            }
        }
    }
}
