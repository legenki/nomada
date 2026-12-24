import SwiftUI
import NomadaCore
#if os(macOS)
import SafariServices
#endif

struct ContentView: View {
    private let controller = TunnelController()
    @State private var vpnConfigured = false
    @State private var running = false
    @State private var vpnError: String?
    @State private var working = false
    #if os(macOS)
    @State private var extensionEnabled: Bool?
    #endif

    var body: some View {
        #if os(macOS)
        content.frame(width: 440)
        #else
        ScrollView { content }
        #endif
    }

    private var content: some View {
        VStack(alignment: .leading, spacing: 18) {
            HStack(spacing: 12) {
                Image("LargeIcon")
                    .renderingMode(.template) // the artwork is dark: invisible in dark mode as it is
                    .resizable()
                    .frame(width: 44, height: 44)
                VStack(alignment: .leading, spacing: 2) {
                    Text("Nomada")
                        .font(.title2.bold())
                    Text("Location Guard, Locale & Proxy for Safari")
                        .font(.subheadline)
                        .foregroundStyle(.secondary)
                }
            }

            Divider()

            if running {
                VStack(alignment: .leading, spacing: 10) {
                    Label("Nomada is on", systemImage: "checkmark.shield.fill")
                        .font(.headline)
                        .foregroundStyle(.green)
                    Text("Web traffic goes through the proxy you picked in Safari.")
                        .font(.callout)
                        .foregroundStyle(.secondary)
                    Button("Turn off") {
                        Task { await turnOff() }
                    }
                    .buttonStyle(.bordered)
                    .disabled(working)
                }
            }

            // App Store guideline 5.4: what happens to the user's data, before anything is set up.
            VStack(alignment: .leading, spacing: 10) {
                Label("Your data", systemImage: "hand.raised.fill")
                    .font(.headline)
                Text("You bring your own proxy: Nomada has no servers and sends nothing to its developer. Your proxies stay on this device, and a login is sent only to its own proxy. While Nomada is on, your web traffic goes through the proxy you picked, and whoever runs it can see which sites you visit. To show places, Nomada asks ipwho.is where an IP address is: yours while it is off, the proxy's while it is on.")
                    .font(.callout)
                    .foregroundStyle(.secondary)
                Link("Privacy policy", destination: URL(string: "https://github.com/legenki/nomada/blob/main/PRIVACY.md")!)
                    .font(.callout)
            }

            VStack(alignment: .leading, spacing: 10) {
                Label(
                    vpnConfigured ? "VPN configuration is ready" : "Allow the VPN configuration",
                    systemImage: vpnConfigured ? "checkmark.circle.fill" : "1.circle.fill"
                )
                .font(.headline)
                .foregroundStyle(vpnConfigured ? .green : .primary)

                Text("Safari extensions can't set a proxy themselves, so Nomada runs a small tunnel on this device. While it is on, the proxy applies to web traffic from all apps, not only Safari.")
                    .font(.callout)
                    .foregroundStyle(.secondary)

                Button {
                    Task { await setupVPN() }
                } label: {
                    if working {
                        ProgressView().controlSize(.small)
                    } else {
                        Text(vpnConfigured ? "Set up again" : "Allow")
                    }
                }
                .buttonStyle(.borderedProminent)
                .disabled(working)

                if let vpnError {
                    Text(vpnError)
                        .font(.caption)
                        .foregroundStyle(.red)
                }
            }

            VStack(alignment: .leading, spacing: 10) {
                Label("Turn Nomada on in Safari", systemImage: "2.circle.fill")
                    .font(.headline)

                #if os(macOS)
                Text(extensionStatusText)
                    .font(.callout)
                    .foregroundStyle(.secondary)

                Button("Open Safari settings") {
                    SFSafariApplication.showPreferencesForExtension(withIdentifier: "com.legenki.nomada.extension") { _ in }
                }
                .buttonStyle(.bordered)
                #else
                Text("Open Settings → Apps → Safari → Extensions → Nomada, turn it on and allow it on all websites.")
                    .font(.callout)
                    .foregroundStyle(.secondary)
                #endif
            }
        }
        .fixedSize(horizontal: false, vertical: true)
        .padding(24)
        .task {
            while !Task.isCancelled {
                if !working { await refreshStatus() }
                try? await Task.sleep(nanoseconds: 2_000_000_000)
            }
        }
    }

    #if os(macOS)
    private var extensionStatusText: String {
        switch extensionEnabled {
        case .some(true):
            return "Nomada is enabled in Safari. Click the Nomada icon in Safari's toolbar to connect."
        case .some(false):
            return "Nomada is currently disabled in Safari. Turn it on in Safari Settings → Extensions."
        case .none:
            return "Enable Nomada in Safari Settings → Extensions and allow access to all websites."
        }
    }
    #endif

    private func refreshStatus() async {
        vpnConfigured = await controller.hasVPNConfiguration()
        running = await controller.isRunning()
        #if os(macOS)
        let state = try? await SFSafariExtensionManager.stateOfSafariExtension(withIdentifier: "com.legenki.nomada.extension")
        extensionEnabled = state?.isEnabled
        #endif
    }

    private func turnOff() async {
        working = true
        defer { working = false }
        let result = await controller.disable()
        vpnError = result.error
        running = await controller.isRunning()
    }

    private func setupVPN() async {
        working = true
        vpnError = nil
        defer { working = false }
        do {
            try await controller.installAndEnableVPN()
            vpnConfigured = true
        } catch {
            vpnError = error.localizedDescription
        }
    }
}
