import SwiftUI
import UIKit

struct RootView: View {
    @Bindable var model: AppModel
    @Environment(\.scenePhase) private var scenePhase

    var body: some View {
        ZStack {
            Theme.bgDeep.ignoresSafeArea()
            if model.pairing == nil {
                UnpairedView(model: model)
                    .transition(.opacity)
            } else if model.isLocked {
                // Nothing else shows (the app switcher's snapshot included).
                LockedView(model: model)
            } else {
                PairedView(model: model)
                    .transition(.opacity)
            }
        }
        .background(TouchTracker { model.lock.touched() })
        .animation(Theme.fade, value: model.pairing == nil)
        .preferredColorScheme(.dark)
        .tint(Theme.textBase)
        .onOpenURL { model.open($0) }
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
            "Pair again?",
            isPresented: Binding(get: { model.replacePairingURL != nil && !model.isLocked }, set: { if !$0 { model.replacePairingURL = nil } })
        ) {
            Button("Pair") { model.confirmReplacePairing() }
            Button("Cancel", role: .cancel) { model.replacePairingURL = nil }
        } message: {
            Text("This replaces the pairing with \(model.herName).")
        }
    }
}

// MARK: - Not paired

private struct UnpairedView: View {
    var model: AppModel

    var body: some View {
        VStack(spacing: 0) {
            Spacer()
            Image(systemName: "faceid")
                .font(.system(size: 44, weight: .light))
                .foregroundStyle(Theme.textMuted)
                .padding(.bottom, 22)
            Text("Assistant")
                .font(.system(size: 22, weight: .semibold))
                .foregroundStyle(Theme.textBase)
            Text("Approve what Vera asks to do, with Face ID.")
                .font(.system(size: 15))
                .foregroundStyle(Theme.textMuted)
                .multilineTextAlignment(.center)
                .padding(.top, 8)
            Spacer()
            if let status = model.status {
                StatusLine(status: status)
                    .padding(.bottom, 16)
            }
            Button {
                Task { await model.startScan() }
            } label: {
                if model.isPairing {
                    ProgressView().tint(Theme.textContrast)
                } else {
                    Text("Pair with Vera")
                }
            }
            .buttonStyle(WideButtonStyle(prominent: true))
            .disabled(model.isPairing)
            Text("At the PC: Settings › Phone › Pair iPhone.")
                .font(.system(size: 13))
                .foregroundStyle(Theme.textFaint)
                .padding(.top, 14)
        }
        .padding(.horizontal, 24)
        .padding(.bottom, 20)
    }
}

// MARK: - Locked

private struct LockedView: View {
    var model: AppModel

    var body: some View {
        VStack(spacing: 0) {
            Spacer()
            Image(systemName: "lock.fill")
                .font(.system(size: 40, weight: .light))
                .foregroundStyle(Theme.textMuted)
                .padding(.bottom, 22)
            Text("Assistant is locked")
                .font(.system(size: 22, weight: .semibold))
                .foregroundStyle(Theme.textBase)
            Text("Face ID opens it. Then approving is a tap.")
                .font(.system(size: 15))
                .foregroundStyle(Theme.textMuted)
                .multilineTextAlignment(.center)
                .padding(.top, 8)
            Spacer()
            if let failure = model.lock.failure {
                StatusLine(status: AppModel.Status(text: failure, isError: true))
                    .padding(.bottom, 16)
            }
            Button {
                Task { await model.lock.unlock() }
            } label: {
                Label("Unlock with Face ID", systemImage: "faceid")
            }
            .buttonStyle(WideButtonStyle(prominent: true))
            .disabled(model.lock.state != .locked)
        }
        .padding(.horizontal, 24)
        .padding(.bottom, 20)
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

// MARK: - Paired

private struct PairedView: View {
    @Bindable var model: AppModel
    @State private var confirmUnpair = false

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 28) {
                header
                if let status = model.status {
                    StatusLine(status: status)
                }
                VStack(spacing: 12) {
                    if model.pending.isEmpty {
                        Card {
                            Text("Nothing waiting.")
                                .font(.system(size: 15))
                                .foregroundStyle(Theme.textMuted)
                                .frame(maxWidth: .infinity)
                                .padding(.vertical, 18)
                        }
                    } else {
                        ForEach(model.pending) { request in
                            PendingCard(model: model, request: request)
                        }
                    }
                }
                if !model.history.isEmpty {
                    HistoryList(items: model.history)
                }
            }
            .padding(.horizontal, 20)
            .padding(.vertical, 12)
            .animation(Theme.fade, value: model.pending)
        }
        .scrollIndicators(.hidden)
        .refreshable { await model.sync() }
        .confirmationDialog("Unpair this phone?", isPresented: $confirmUnpair, titleVisibility: .visible) {
            Button("Unpair", role: .destructive) { Task { await model.unpair() } }
        } message: {
            Text("\(model.herName) forgets this phone, and sensitive actions are refused until you pair again.")
        }
        .alert("Couldn't reach \(model.herName)", isPresented: $model.unpairUnreached) {
            Button("Forget Anyway", role: .destructive) { model.forget() }
            Button("Cancel", role: .cancel) {}
        } message: {
            Text("She'll still ask this phone until you unpair at the PC (Settings › Phone › Unpair).")
        }
    }

    private var header: some View {
        HStack(spacing: 10) {
            Circle()
                .fill(Theme.success)
                .frame(width: 7, height: 7)
            Text(model.herName)
                .font(.system(size: 17, weight: .semibold))
                .foregroundStyle(Theme.textBase)
            Spacer()
            Menu {
                Button("Unpair", systemImage: "xmark.circle", role: .destructive) { confirmUnpair = true }
            } label: {
                Image(systemName: "ellipsis")
                    .font(.system(size: 15, weight: .medium))
                    .foregroundStyle(Theme.textMuted)
                    .frame(width: 36, height: 36)
                    .background(Theme.layer01, in: Circle())
            }
            .accessibilityLabel("More")
        }
    }
}

private struct PendingCard: View {
    var model: AppModel
    var request: PendingRequest

    var body: some View {
        TimelineView(.periodic(from: .now, by: 1)) { context in
            let left = TimeInterval(request.expiresAt) / 1000 - context.date.timeIntervalSince1970
            let expired = left <= 0
            let busy = model.isAnswering(request)
            Card(highlighted: model.focusRid == request.rid) {
                VStack(alignment: .leading, spacing: 14) {
                    HStack {
                        Text("\(model.herName) wants to")
                            .font(.system(size: 13, weight: .medium))
                            .foregroundStyle(Theme.textMuted)
                        Spacer()
                        Text(expired ? "Expired" : Self.clock(left))
                            .font(.system(size: 13, weight: .medium).monospacedDigit())
                            .foregroundStyle(!expired && left < 20 ? Theme.danger : Theme.textFaint)
                    }
                    VStack(alignment: .leading, spacing: 6) {
                        Text(request.action)
                            .font(.system(size: 17, weight: .medium))
                            .foregroundStyle(Theme.textBase)
                            .fixedSize(horizontal: false, vertical: true)
                        if let tool = request.tool, !tool.isEmpty {
                            Text(tool)
                                .font(.system(size: 12, design: .monospaced))
                                .foregroundStyle(Theme.textFaint)
                                .lineLimit(2)
                        }
                    }
                    HStack(spacing: 10) {
                        Button("Deny") { Task { await model.deny(request) } }
                            .buttonStyle(WideButtonStyle(prominent: false))
                        Button {
                            Task { await model.approve(request) }
                        } label: {
                            Text("Approve")
                        }
                        .buttonStyle(WideButtonStyle(prominent: true))
                    }
                    .disabled(busy || expired)
                    .opacity(busy || expired ? 0.5 : 1)
                }
            }
        }
    }

    private static func clock(_ seconds: TimeInterval) -> String {
        let s = max(0, Int(seconds.rounded(.up)))
        return String(format: "%d:%02d", s / 60, s % 60)
    }
}

private struct HistoryList: View {
    var items: [HistoryItem]

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            Text("Recent")
                .font(.system(size: 13, weight: .medium))
                .foregroundStyle(Theme.textFaint)
                .padding(.leading, 4)
            Card {
                VStack(alignment: .leading, spacing: 0) {
                    ForEach(Array(items.enumerated()), id: \.element.id) { index, item in
                        if index > 0 {
                            Rectangle().fill(Theme.borderWeak).frame(height: 1).padding(.vertical, 12)
                        }
                        VStack(alignment: .leading, spacing: 4) {
                            Text(item.action)
                                .font(.system(size: 15))
                                .foregroundStyle(Theme.textBase)
                                .lineLimit(2)
                            HStack(spacing: 6) {
                                Text(Self.label(item.decision))
                                    .foregroundStyle(Self.color(item.decision))
                                Text("·").foregroundStyle(Theme.textFaint)
                                Text(Date(timeIntervalSince1970: TimeInterval(item.at) / 1000), format: .relative(presentation: .named))
                                    .foregroundStyle(Theme.textFaint)
                            }
                            .font(.system(size: 12, weight: .medium))
                        }
                    }
                }
            }
        }
    }

    private static func label(_ decision: String) -> String {
        switch decision {
        case "approved": "Approved"
        case "denied": "Denied"
        case "timeout": "No answer"
        case "unavailable": "Couldn't ask"
        default: decision.capitalized
        }
    }

    private static func color(_ decision: String) -> Color {
        switch decision {
        case "approved": Theme.success
        case "denied": Theme.danger
        default: Theme.textMuted
        }
    }
}

private struct StatusLine: View {
    var status: AppModel.Status

    var body: some View {
        Text(status.text)
            .font(.system(size: 13, weight: .medium))
            .foregroundStyle(status.isError ? Theme.danger : Theme.textMuted)
            .multilineTextAlignment(.center)
            .frame(maxWidth: .infinity)
    }
}
