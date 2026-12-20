# Springbud for iPhone and Apple Watch

Native apps that record a voice note and send it to your Springbud server. They use the same API
as the web recorder (see the main README).

- **iPhone** (iOS 26 or later): record from the app, a Control (Control Center, Lock Screen,
  Action Button), Siri, or a Lock Screen widget. Optional on-device transcription in Swedish or
  English. Live status, history and approvals.
- **Apple Watch** (watchOS 26 or later): record from a complication or the Smart Stack; Double
  Tap starts and stops. Uploads straight to the server over Wi-Fi or cellular, or through the
  iPhone when the watch has no network of its own.

## Layout

| Path | What |
| --- | --- |
| `project.yml` | XcodeGen spec; the `.xcodeproj` is generated, not committed |
| `Config/Springbud.xcconfig` | bundle id prefix and team id (override in `Config/Local.xcconfig`) |
| `SpringbudKit/` | shared Swift package: API client, models, upload outbox, recorder, silence detection, Keychain |
| `iOS/` | the iPhone app |
| `Watch/` | the watch app |
| `Widgets/` | widget extensions: iPhone widget, Control and Live Activity; watch complications |
| `Shared/Intents/` | intents built into both the iPhone app and its widget extension |
| `Tests/` | app unit tests (the package has its own) |
| `scripts/` | CI helpers: Xcode and XcodeGen setup, screenshots, TestFlight upload |

Swift 6 with strict concurrency, SwiftUI, no third-party dependencies.

## Building

CI builds, tests and screenshots every change under `apple/`, and uploads `main` to TestFlight
once the App Store Connect secrets exist ([SETUP.md](SETUP.md)). Screenshots of the key screens
in English and Swedish are attached to each run as the `screenshots` artifact.

On a Mac with Xcode 26 or later:

```sh
brew install xcodegen
cd apple
xcodegen generate
open Springbud.xcodeproj
```

For a device build, create `Config/Local.xcconfig` with your team id (and your own bundle prefix
if you are not the project owner):

```
SPRINGBUD_TEAM_ID = A1B2C3D4E5
SPRINGBUD_BUNDLE_PREFIX = com.example
```

The package's tests also run on their own: `cd SpringbudKit && swift test`.

## Triggers

| Where | How |
| --- | --- |
| iPhone app | the big button; stops by itself after a pause |
| Siri | "Record a note in Springbud" / "Spela in en anteckning i Springbud"; "Send a note to Springbud" asks for text |
| Control Center, Lock Screen controls, Action Button | the "Record a note" control |
| Lock Screen and Home Screen widget | opens the app straight into recording |
| Apple Watch | the app's button or Double Tap; complications and the Smart Stack widget open straight into recording |

The record intent starts recording in the background with a Live Activity (stop button in the
Dynamic Island and on the Lock Screen). If the system won't allow that from where it was started,
it opens the app, which starts recording at once.

## Screens for review

Launching an app with `-SpringbudDemo <screen>` renders that screen from built-in demo data, with
no server or microphone. `scripts/screenshots.sh` uses this to capture each screen in both
languages.
