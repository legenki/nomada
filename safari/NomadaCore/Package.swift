// swift-tools-version: 5.9
import PackageDescription

let package = Package(
    name: "NomadaCore",
    platforms: [
        .macOS(.v13),
        .iOS(.v16),
    ],
    products: [
        .library(
            name: "NomadaCore",
            targets: ["NomadaCore"]
        ),
    ],
    targets: [
        .target(
            name: "NomadaCore",
            path: "Sources/NomadaCore"
        ),
        .testTarget(
            name: "NomadaCoreTests",
            dependencies: ["NomadaCore"],
            path: "Tests/NomadaCoreTests"
        ),
    ]
)
