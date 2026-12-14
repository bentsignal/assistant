import SwiftUI
import UIKit

/// Not paired: the welcome. Paired and locked: only the lock screen (the
/// app switcher's snapshot too). Unlocked: the tabs.
struct RootView: View {
    @Bindable var model: AppModel
    @Environment(\.scenePhase) private var scenePhase

    var body: some View {
        Group {
            if model.pairing == nil {
                WelcomeView(model: model)
                    .transition(.opacity)
            } else if model.isLocked {
                LockedView(model: model)
            } else {
                MainView(model: model)
                    .transition(.opacity)
            }
        }
        .background(TouchTracker { model.lock.touched() })
        .animation(.smooth(duration: 0.28), value: model.pairing == nil)
        .onOpenURL { model.open($0) }
        // A call from Recents (or Siri's own call handling).
        .onContinueUserActivity("INStartCallIntent") { _ in model.requestCall() }
        .onContinueUserActivity("INStartAudioCallIntent") { _ in model.requestCall() }
        .onChange(of: scenePhase, initial: true) { _, phase in
            model.scenePhaseChanged(phase)
        }
        .onReceive(NotificationCenter.default.publisher(for: UIApplication.protectedDataWillBecomeUnavailableNotification)) { _ in
            // The phone is locking.
            model.lock.lock()
        }
        .fullScreenCover(isPresented: $model.showScanner) {
            ScannerView(onFound: { model.scanned($0) }, onCancel: { model.showScanner = false })
        }
        .alert(
            "Pair Again?",
            isPresented: Binding(get: { model.replacePairingURL != nil && !model.isLocked }, set: { if !$0 { model.replacePairingURL = nil } })
        ) {
            Button("Pair") { model.confirmReplacePairing() }
            Button("Cancel", role: .cancel) { model.replacePairingURL = nil }
        } message: {
            Text("This replaces the pairing with \(model.herName).")
        }
        .sensoryFeedback(trigger: model.feedback) { _, feedback in
            switch feedback?.kind {
            case .approved: .success
            case .denied: .warning
            case .failed: .error
            case nil: nil
            }
        }
    }
}

// MARK: - Tabs

private struct MainView: View {
    @Bindable var model: AppModel

    var body: some View {
        TabView(selection: $model.tab) {
            Tab("Call", systemImage: "phone", value: AppModel.AppTab.call) {
                CallView(model: model)
            }
            Tab("Approvals", systemImage: "checkmark.shield", value: AppModel.AppTab.approvals) {
                ApprovalsView(model: model)
            }
            .badge(model.pending.count)
            Tab("Settings", systemImage: "gearshape", value: AppModel.AppTab.settings) {
                SettingsView(model: model)
            }
        }
    }
}

// MARK: - Not paired

private struct WelcomeView: View {
    var model: AppModel

    var body: some View {
        VStack(spacing: 0) {
            ScrollView {
                VStack(spacing: 0) {
                    VeraMark(size: 92)
                        .padding(.top, 72)
                        .padding(.bottom, 24)
                    Text("Assistant")
                        .font(.largeTitle.bold())
                    Text("Vera, on your iPhone.")
                        .font(.title3)
                        .foregroundStyle(.secondary)
                        .padding(.top, 4)
                    VStack(alignment: .leading, spacing: 26) {
                        Feature(
                            symbol: "faceid",
                            title: "Approve with Face ID",
                            text: "When Vera wants to do something sensitive, like sending mail, she asks here first."
                        )
                        Feature(
                            symbol: "phone",
                            title: "Call her",
                            text: "A real phone call to Vera: the lock screen, Bluetooth and your car, and no phone number."
                        )
                        Feature(
                            symbol: "lock.shield",
                            title: "Straight to your PC",
                            text: "Calls and requests travel sealed over your network or Tailscale. No server in between."
                        )
                    }
                    .padding(.top, 44)
                    .padding(.horizontal, 8)
                }
                .frame(maxWidth: .infinity)
                .padding(.horizontal, 24)
            }
            .scrollBounceBehavior(.basedOnSize)

            VStack(spacing: 14) {
                if let status = model.status {
                    Text(status.text)
                        .font(.footnote)
                        .foregroundStyle(status.isError ? .red : .secondary)
                        .multilineTextAlignment(.center)
                }
                Button {
                    Task { await model.startScan() }
                } label: {
                    Group {
                        if model.isPairing {
                            ProgressView()
                        } else {
                            Text("Pair with Vera")
                        }
                    }
                    .frame(maxWidth: .infinity)
                }
                .prominentWide()
                .disabled(model.isPairing)
                Text("At the PC: Settings › Phone › Pair iPhone.")
                    .font(.footnote)
                    .foregroundStyle(.secondary)
            }
            .padding(.horizontal, 24)
            .padding(.top, 12)
            .padding(.bottom, 8)
        }
        .background(Color(.systemBackground))
    }
}

private struct Feature: View {
    var symbol: String
    var title: String
    var text: String

    var body: some View {
        HStack(alignment: .top, spacing: 16) {
            Image(systemName: symbol)
                .font(.title)
                .foregroundStyle(.tint)
                .frame(width: 40)
            VStack(alignment: .leading, spacing: 2) {
                Text(title)
                    .font(.headline)
                Text(text)
                    .font(.subheadline)
                    .foregroundStyle(.secondary)
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
    }
}

// MARK: - Locked

private struct LockedView: View {
    var model: AppModel

    var body: some View {
        VStack(spacing: 0) {
            Spacer()
            Image(systemName: "lock.fill")
                .font(.system(size: 52))
                .foregroundStyle(.secondary)
                .padding(.bottom, 20)
            Text("Assistant Is Locked")
                .font(.title2.bold())
            Text("Face ID opens it. Then approving is a tap.")
                .font(.body)
                .foregroundStyle(.secondary)
                .multilineTextAlignment(.center)
                .padding(.top, 6)
            Spacer()
            VStack(spacing: 14) {
                if model.calls.isActive {
                    // The call goes on while it's locked; he can always end it.
                    Button(role: .destructive) {
                        model.calls.hangUp()
                    } label: {
                        Label("End Call with \(model.calls.name)", systemImage: "phone.down.fill")
                            .frame(maxWidth: .infinity)
                    }
                    .buttonStyle(.bordered)
                    .controlSize(.large)
                    .buttonBorderShape(.capsule)
                }
                if let failure = model.lock.failure {
                    Text(failure)
                        .font(.footnote)
                        .foregroundStyle(.red)
                        .multilineTextAlignment(.center)
                }
                Button {
                    Task { await model.lock.unlock() }
                } label: {
                    Label("Unlock with Face ID", systemImage: "faceid")
                        .frame(maxWidth: .infinity)
                }
                .prominentWide()
                .disabled(model.lock.state != .locked)
            }
            .padding(.bottom, 8)
        }
        .padding(.horizontal, 24)
        .frame(maxWidth: .infinity)
        .background(Color(.systemBackground))
    }
}

// MARK: - Shared

/// Vera's mark (the app icon's), on the icon's dark tile.
struct VeraMark: View {
    var size: CGFloat

    var body: some View {
        Image("Mark")
            .resizable()
            .scaledToFit()
            .foregroundStyle(.white)
            .padding(size * 0.2)
            .frame(width: size, height: size)
            .background(
                LinearGradient(colors: [Color(white: 0.095), Color(white: 0.04)], startPoint: .top, endPoint: .bottom),
                in: RoundedRectangle(cornerRadius: size * 0.225, style: .continuous)
            )
            .overlay {
                RoundedRectangle(cornerRadius: size * 0.225, style: .continuous)
                    .strokeBorder(.separator, lineWidth: 0.5)
            }
            .accessibilityHidden(true)
    }
}

extension View {
    /// A screen's main action: large, full width, filled (Liquid Glass on iOS 26).
    @ViewBuilder
    func prominentWide() -> some View {
        if #available(iOS 26, *) {
            buttonStyle(.glassProminent)
                .controlSize(.large)
                .buttonBorderShape(.capsule)
        } else {
            buttonStyle(.borderedProminent)
                .controlSize(.large)
                .buttonBorderShape(.capsule)
        }
    }
}

/// Sees every touch in the window, without taking any, for the idle lock.
private struct TouchTracker: UIViewRepresentable {
    let onTouch: @MainActor () -> Void

    func makeUIView(context: Context) -> TrackerView {
        TrackerView(onTouch: onTouch)
    }

    func updateUIView(_ view: TrackerView, context: Context) {}

    final class TrackerView: UIView {
        private let recognizer: TouchRecognizer

        init(onTouch: @escaping @MainActor () -> Void) {
            recognizer = TouchRecognizer(onTouch: onTouch)
            super.init(frame: .zero)
            isUserInteractionEnabled = false
        }

        required init?(coder: NSCoder) { nil }

        override func didMoveToWindow() {
            super.didMoveToWindow()
            recognizer.view?.removeGestureRecognizer(recognizer)
            window?.addGestureRecognizer(recognizer)
        }
    }

    final class TouchRecognizer: UIGestureRecognizer, UIGestureRecognizerDelegate {
        private let onTouch: @MainActor () -> Void

        init(onTouch: @escaping @MainActor () -> Void) {
            self.onTouch = onTouch
            super.init(target: nil, action: nil)
            cancelsTouchesInView = false
            delaysTouchesBegan = false
            delaysTouchesEnded = false
            delegate = self
        }

        override func touchesBegan(_ touches: Set<UITouch>, with event: UIEvent) {
            onTouch()
            // Never recognizes: every touch goes on as if it weren't here.
            state = .failed
        }

        func gestureRecognizer(_ g: UIGestureRecognizer, shouldRecognizeSimultaneouslyWith other: UIGestureRecognizer) -> Bool {
            true
        }
    }
}
