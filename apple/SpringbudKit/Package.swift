// swift-tools-version: 6.2
import PackageDescription

// Shared code for the iPhone app, the watch app and their extensions: the server API, models,
// the upload outbox, the recorder and its silence detection, and credential storage.
// No third-party dependencies.
let package = Package(
    name: "SpringbudKit",
    defaultLocalization: "en",
    platforms: [.iOS(.v26), .watchOS(.v26), .macOS(.v26)],
    products: [
        .library(name: "SpringbudKit", targets: ["SpringbudKit"]),
    ],
    targets: [
        .target(
            name: "SpringbudKit",
            swiftSettings: [.swiftLanguageMode(.v6)]
        ),
        .testTarget(
            name: "SpringbudKitTests",
            dependencies: ["SpringbudKit"],
            swiftSettings: [.swiftLanguageMode(.v6)]
        ),
    ]
)
