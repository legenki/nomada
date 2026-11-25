import SwiftUI
import NomadaCore
#if os(macOS)
import SafariServices
#endif

struct ContentView: View {
    private let controller = TunnelController()
    @State private var vpnConfigured = false
    @State private var vpnError: String?
    @State private var working = false
    #if os(macOS)
    @State private var extensionEnabled: Bool?
    #endif

    var body: some View {
        VStack(alignment: .leading, spacing: 18) {
            HStack(spacing: 12) {
                Image(systemName: "globe.europe.africa.fill")
                    .font(.system(size: 32))
                    .foregroundStyle(.green)
                VStack(alignment: .leading, spacing: 2) {
                    Text("Nomada")
                        .font(.title2.bold())
                    Text("Location Guard, Locale & Proxy for Safari")
                        .font(.subheadline)
                        .foregroundStyle(.secondary)
                }
            }

            Divider()

            VStack(alignment: .leading, spacing: 10) {
                Label(
                    vpnConfigured ? "VPN Proxy Configuration Ready" : "Step 1: Allow VPN Configuration",
                    systemImage: vpnConfigured ? "checkmark.circle.fill" : "1.circle.fill"
                )
                .font(.headline)
                .foregroundStyle(vpnConfigured ? .green : .primary)

                Text("Safari requires a local VPN tunnel to route traffic through your HTTP, HTTPS, or SOCKS5 proxies.")
                    .font(.callout)
                    .foregroundStyle(.secondary)

                Button {
                    Task { await setupVPN() }
                } label: {
                    if working {
                        ProgressView().controlSize(.small)
                    } else {
                        Text(vpnConfigured ? "Re-verify VPN Configuration" : "Enable VPN Configuration")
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
                Label("Step 2: Enable Nomada in Safari", systemImage: "2.circle.fill")
                    .font(.headline)

                #if os(macOS)
                Text(extensionStatusText)
                    .font(.callout)
                    .foregroundStyle(.secondary)

                Button("Open Safari Extensions Settings") {
                    SFSafariApplication.showPreferencesForExtension(withIdentifier: "com.legenki.nomada.extension") { _ in }
                }
                .buttonStyle(.bordered)
                #else
                Text("Open Settings → Safari → Extensions → Nomada, enable the extension, and allow access to All Websites.")
                    .font(.callout)
                    .foregroundStyle(.secondary)
                #endif
            }
        }
        .padding(24)
        #if os(macOS)
        .frame(width: 440)
        #endif
        .task {
            await refreshStatus()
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
        #if os(macOS)
        let state = try? await SFSafariExtensionManager.stateOfSafariExtension(withIdentifier: "com.legenki.nomada.extension")
        extensionEnabled = state?.isEnabled
        #endif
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
