import SwiftUI
import UIKit

/// The pairing (who, where, how), pairing again, unpairing, and the version.
struct SettingsView: View {
    @Bindable var model: AppModel
    @State private var confirmUnpair = false
    @Environment(\.openURL) private var openURL

    var body: some View {
        NavigationStack {
            Form {
                if let pairing = model.pairing {
                    Section {
                        HStack(spacing: 14) {
                            VeraMark(size: 58)
                            VStack(alignment: .leading, spacing: 2) {
                                Text(pairing.name)
                                    .font(.title2.weight(.semibold))
                                Text("Paired with this iPhone")
                                    .font(.subheadline)
                                    .foregroundStyle(.secondary)
                            }
                        }
                        .padding(.vertical, 4)
                    }

                    Section {
                        LabeledContent("Address", value: Self.host(pairing.urls.first))
                        LabeledContent("Approval Key", value: pairing.keyKind == .secureEnclave ? "Secure Enclave" : "Software (Simulator)")
                        LabeledContent("Notifications") {
                            switch model.notificationsAllowed {
                            case true?: Text("On")
                            case false?:
                                Button("Turn On") {
                                    if let url = URL(string: UIApplication.openNotificationSettingsURLString) { openURL(url) }
                                }
                            case nil: Text("…")
                            }
                        }
                    } header: {
                        Text("Connection")
                    } footer: {
                        Text("This iPhone reaches \(pairing.name) directly on your PC, over your network or Tailscale.")
                    }

                    Section {
                        Button("Lock Now", systemImage: "lock") { model.lock.lock() }
                        Button("Pair Again…", systemImage: "qrcode.viewfinder") {
                            Task { await model.startScan() }
                        }
                    }

                    Section {
                        Button("Unpair This iPhone", role: .destructive) { confirmUnpair = true }
                    } footer: {
                        Text("\(pairing.name) forgets this iPhone, and sensitive actions are refused until you pair again.")
                    }
                }

                Section("About") {
                    LabeledContent("Version", value: Self.version)
                    LabeledContent("Build", value: Self.build)
                    LabeledContent("Protocol", value: "v\(ApproverCrypto.protocolVersion)")
                }
            }
            .navigationTitle("Settings")
            .task { await model.refreshNotificationSettings() }
            .confirmationDialog("Unpair this iPhone?", isPresented: $confirmUnpair, titleVisibility: .visible) {
                Button("Unpair", role: .destructive) { Task { await model.unpair() } }
            } message: {
                Text("\(model.herName) forgets this iPhone, and sensitive actions are refused until you pair again.")
            }
            .alert("Couldn't Reach \(model.herName)", isPresented: $model.unpairUnreached) {
                Button("Forget Anyway", role: .destructive) { model.forget() }
                Button("Cancel", role: .cancel) {}
            } message: {
                Text("She'll still ask this iPhone until you unpair at the PC (Settings › Phone › Unpair).")
            }
        }
    }

    static func host(_ url: String?) -> String {
        guard let url, let host = URL(string: url)?.host() else { return "—" }
        return host
    }

    static var version: String {
        Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "—"
    }

    static var build: String {
        Bundle.main.object(forInfoDictionaryKey: "CFBundleVersion") as? String ?? "—"
    }
}
