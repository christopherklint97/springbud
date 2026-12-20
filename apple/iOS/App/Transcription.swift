import AVFoundation
import Foundation
import Speech

/// On-device speech-to-text with iOS 26's `SpeechTranscriber`. Runs after a recording, on the
/// finished file. With several candidate languages (Auto), each installed one transcribes the
/// clip and the most confident result wins; code-switching between Swedish and English is common,
/// so a weak result is dropped and the server transcribes the audio instead.
enum OnDeviceTranscription {
    struct Result: Sendable, Equatable {
        var text: String
        /// "sv" or "en", as the server expects.
        var language: String
        var confidence: Double?
    }

    enum ModelState: Sendable, Equatable {
        case installed
        case downloadable
        case unsupported
    }

    /// Below this mean confidence the transcript is not sent.
    static let minimumConfidence = 0.55

    static func serverLanguage(_ locale: Locale) -> String {
        locale.language.languageCode?.identifier == "sv" ? "sv" : "en"
    }

    static func state(for locale: Locale) async -> ModelState {
        guard let supported = await SpeechTranscriber.supportedLocale(equivalentTo: locale) else {
            return .unsupported
        }
        let installed = await SpeechTranscriber.installedLocales
        let tag = supported.identifier(.bcp47)
        return installed.contains { $0.identifier(.bcp47) == tag } ? .installed : .downloadable
    }

    /// Downloads the speech model for `locale` (Settings → Transcription).
    static func install(_ locale: Locale) async throws {
        guard let supported = await SpeechTranscriber.supportedLocale(equivalentTo: locale) else { return }
        let transcriber = SpeechTranscriber(locale: supported, preset: .transcription)
        if let request = try await AssetInventory.assetInstallationRequest(supporting: [transcriber]) {
            try await request.downloadAndInstall()
        }
    }

    /// Transcribes `url` in each installed language of `locales` and returns the best result, or
    /// nil when no model is installed or nothing confident came out.
    static func transcribe(_ url: URL, locales: [Locale]) async -> Result? {
        var best: Result?
        for locale in locales {
            guard await state(for: locale) == .installed,
                  let supported = await SpeechTranscriber.supportedLocale(equivalentTo: locale),
                  let result = try? await transcribe(url, locale: supported)
            else { continue }
            if best == nil || (result.confidence ?? 0) > (best?.confidence ?? 0) { best = result }
            // One language is enough when it is clearly confident.
            if (result.confidence ?? 0) >= 0.85 { break }
        }
        guard let best, !best.text.isEmpty, (best.confidence ?? 1) >= minimumConfidence else { return nil }
        return best
    }

    private static func transcribe(_ url: URL, locale: Locale) async throws -> Result {
        let transcriber = SpeechTranscriber(
            locale: locale,
            transcriptionOptions: [],
            reportingOptions: [],
            attributeOptions: [.transcriptionConfidence]
        )
        let collector = Task { () throws -> (String, [Double]) in
            var text = ""
            var confidences: [Double] = []
            for try await result in transcriber.results {
                text += String(result.text.characters)
                for run in result.text.runs {
                    if let c = run.transcriptionConfidence { confidences.append(c) }
                }
            }
            return (text, confidences)
        }
        let file = try AVAudioFile(forReading: url)
        let analyzer = SpeechAnalyzer(modules: [transcriber])
        if let last = try await analyzer.analyzeSequence(from: file) {
            try await analyzer.finalizeAndFinish(through: last)
        } else {
            await analyzer.cancelAndFinishNow()
        }
        let (text, confidences) = try await collector.value
        let mean = confidences.isEmpty ? nil : confidences.reduce(0, +) / Double(confidences.count)
        return Result(
            text: text.trimmingCharacters(in: .whitespacesAndNewlines),
            language: serverLanguage(locale),
            confidence: mean
        )
    }
}
