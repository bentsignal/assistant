import SwiftUI

/// Calling her: one big button, and while the call is up, the phone's own
/// controls (mute, speaker, end).
struct CallView: View {
    var model: AppModel
    private var calls: CallManager { model.calls }

    var body: some View {
        NavigationStack {
            VStack(spacing: 0) {
                Spacer()
                VeraMark(size: 120)
                    .scaleEffect(calls.herState == "speaking" ? 1.04 : 1)
                    .animation(.easeInOut(duration: 0.6).repeatForever(autoreverses: true), value: calls.herState == "speaking")
                    .padding(.bottom, 22)
                Text(calls.isActive ? calls.name : model.herName)
                    .font(.largeTitle.bold())
                status
                    .font(.title3)
                    .foregroundStyle(.secondary)
                    .padding(.top, 4)
                    .contentTransition(.numericText())
                if let failure = calls.failure, !calls.isActive {
                    Text(failure)
                        .font(.footnote)
                        .foregroundStyle(.red)
                        .multilineTextAlignment(.center)
                        .padding(.top, 14)
                        .padding(.horizontal, 32)
                }
                Spacer()
                controls
                    .padding(.bottom, 36)
            }
            .frame(maxWidth: .infinity)
            .navigationTitle("Call")
            .navigationBarTitleDisplayMode(.inline)
            .animation(.smooth, value: calls.phase)
            .sensoryFeedback(.impact(weight: .medium), trigger: calls.isActive)
        }
    }

    @ViewBuilder
    private var status: some View {
        switch calls.phase {
        case .idle:
            Text("On your PC")
        case .connecting:
            Text("Calling…")
        case .reconnecting:
            Text("Reconnecting…")
        case let .connected(since):
            TimelineView(.periodic(from: since, by: 1)) { context in
                HStack(spacing: 6) {
                    Text(Self.duration(context.date.timeIntervalSince(since)))
                        .monospacedDigit()
                    if let state = Self.describe(calls.herState) {
                        Text("·")
                        Text(state)
                    }
                }
            }
        }
    }

    @ViewBuilder
    private var controls: some View {
        if calls.isActive {
            HStack(spacing: 34) {
                RoundButton(
                    symbol: calls.muted ? "mic.slash.fill" : "mic.fill",
                    label: "Mute",
                    selected: calls.muted
                ) { calls.toggleMute() }
                RoundButton(
                    symbol: "speaker.wave.2.fill",
                    label: "Speaker",
                    selected: calls.speaker
                ) { calls.toggleSpeaker() }
                RoundButton(symbol: "phone.down.fill", label: "End", tint: .red) { calls.hangUp() }
            }
            .transition(.opacity)
        } else {
            RoundButton(symbol: "phone.fill", label: "Call", tint: .green, size: 84) {
                model.requestCall()
            }
            .transition(.opacity)
        }
    }

    private static func duration(_ seconds: TimeInterval) -> String {
        let s = max(0, Int(seconds))
        return s >= 3600
            ? String(format: "%d:%02d:%02d", s / 3600, s / 60 % 60, s % 60)
            : String(format: "%d:%02d", s / 60, s % 60)
    }

    private static func describe(_ state: String?) -> String? {
        switch state {
        case "listening": "Listening"
        case "thinking": "Thinking"
        case "speaking": "Speaking"
        case "working": "Working"
        default: nil
        }
    }
}

/// The Phone app's round call buttons: a filled circle and a caption.
private struct RoundButton: View {
    var symbol: String
    var label: String
    var tint: Color?
    var selected = false
    var size: CGFloat = 72
    var action: () -> Void

    var body: some View {
        Button(action: action) {
            VStack(spacing: 8) {
                Image(systemName: symbol)
                    .font(.system(size: size * 0.36, weight: .medium))
                    .foregroundStyle(tint != nil ? .white : selected ? Color(.systemBackground) : .primary)
                    .frame(width: size, height: size)
                    .background {
                        Circle().fill(tint.map { AnyShapeStyle($0) } ?? (selected ? AnyShapeStyle(.primary) : AnyShapeStyle(.fill.secondary)))
                    }
                Text(label)
                    .font(.footnote)
                    .foregroundStyle(.secondary)
            }
        }
        .buttonStyle(.plain)
        .accessibilityLabel(label)
        .accessibilityAddTraits(selected ? .isSelected : [])
    }
}
