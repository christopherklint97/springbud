import Foundation
import Testing
@testable import SpringbudKit

/// Feeds `level` every 50 ms from `from` to `to` seconds; returns the events with their times.
private func run(
    _ d: inout SilenceDetector,
    _ segments: [(from: Double, to: Double, level: Float)]
) -> [(Double, SilenceDetector.Event)] {
    var out: [(Double, SilenceDetector.Event)] = []
    for seg in segments {
        var t = seg.from
        while t < seg.to - 1e-9 {
            if let e = d.process(level: seg.level, at: t) { out.append((t, e)) }
            if d.finished { return out }
            t += 0.05
        }
    }
    return out
}

@Suite struct SilenceDetectorTests {
    let quiet: Float = -60
    let voice: Float = -20

    @Test func neverStopsForSilenceBeforeSpeechThenDiscardsAfterTimeout() {
        var d = SilenceDetector()
        let events = run(&d, [(0, 20, quiet)])
        #expect(events.count == 1)
        #expect(events.first?.1 == .discardNoSpeech)
        #expect(abs((events.first?.0 ?? 0) - 8) < 0.06)
        #expect(!d.heardSpeech)
    }

    @Test func waitsForSpeechThatStartsLate() {
        var d = SilenceDetector()
        // 6 s of silence (more than the 2.5 s window), then speech, then silence.
        let events = run(&d, [(0, 6, quiet), (6, 9, voice), (9, 20, quiet)])
        #expect(events.map(\.1) == [.speechStarted, .stopForSilence])
        let stopAt = events.last?.0 ?? 0
        #expect(stopAt >= 9 + 2.5 - 0.06 && stopAt <= 9 + 2.5 + 0.11)
        #expect(d.heardSpeech)
    }

    @Test func shortPausesDoNotStop() {
        var d = SilenceDetector()
        let events = run(&d, [(0, 1, voice), (1, 3, quiet), (3, 4, voice), (4, 5.5, quiet), (5.5, 6, voice), (6, 7, quiet)])
        #expect(events.map(\.1) == [.speechStarted])
        #expect(!d.finished)
    }

    @Test func aClickIsNotSpeech() {
        var d = SilenceDetector()
        // 100 ms spike, below the onset time.
        let events = run(&d, [(0, 1, quiet), (1, 1.1, voice), (1.1, 9, quiet)])
        #expect(events.map(\.1) == [.discardNoSpeech])
    }

    @Test func steadyBackgroundNoiseStopsCountingAsSpeech() {
        var d = SilenceDetector()
        let noise: Float = -38
        // Noise from the start, then speech well above it, then noise only.
        let events = run(&d, [(0, 10, noise), (10, 13, -12), (13, 30, noise)])
        #expect(events.last?.1 == .stopForSilence)
        #expect((events.last?.0 ?? 0) < 20)
    }

    @Test func warnsThenStopsAtTheLimit() {
        var config = SilenceDetector.Config()
        config.maxDuration = 20
        config.warnBefore = 5
        var d = SilenceDetector(config: config)
        // Speech has short dips between syllables.
        let talk = stride(from: 0.0, to: 30.0, by: 0.5).flatMap { t in [(t, t + 0.4, voice), (t + 0.4, t + 0.5, quiet)] }
        let events = run(&d, talk)
        #expect(events.map(\.1) == [.speechStarted, .nearLimit, .stopAtLimit])
        #expect(abs((events.first { $0.1 == .nearLimit }?.0 ?? 0) - 15) < 0.06)
    }

    @Test func longerSilenceWindowIsHonoured() {
        var d = SilenceDetector(config: .init(silenceWindow: 6))
        let events = run(&d, [(0, 2, voice), (2, 7.5, quiet), (7.5, 8, voice), (8, 20, quiet)])
        #expect(events.map(\.1) == [.speechStarted, .stopForSilence])
        #expect((events.last?.0 ?? 0) >= 13.9)
    }

    @Test func clipFilter() {
        #expect(ClipFilter.shouldDiscard(duration: 0.5, heardSpeech: true))
        #expect(ClipFilter.shouldDiscard(duration: 5, heardSpeech: false))
        #expect(!ClipFilter.shouldDiscard(duration: 5, heardSpeech: true))
    }

    @Test func levelMeter() {
        #expect(LevelMeter.normalized(-80) == 0)
        #expect(LevelMeter.normalized(0) == 1)
        #expect(LevelMeter.normalized(-30) == 0.5)
        #expect(LevelMeter.normalized(-.infinity) == 0)
    }
}
