import SwiftUI
import UIKit

/// What Vera is waiting on, and what was decided lately.
struct ApprovalsView: View {
    var model: AppModel

    private var isEmpty: Bool { model.pending.isEmpty && model.history.isEmpty && model.status == nil }

    var body: some View {
        NavigationStack {
            List {
                if let status = model.status {
                    Section {
                        StatusRow(status: status)
                    }
                }
                if !isEmpty {
                    Section("Waiting") {
                        if model.pending.isEmpty {
                            Label("Nothing waiting", systemImage: "checkmark.circle")
                                .foregroundStyle(.secondary)
                        }
                        ForEach(model.pending) { request in
                            PendingRow(model: model, request: request)
                        }
                    }
                }
                if !model.history.isEmpty {
                    Section("Recent") {
                        ForEach(model.history) { item in
                            HistoryRow(item: item)
                        }
                    }
                }
            }
            .overlay {
                if isEmpty {
                    ContentUnavailableView {
                        Label("Nothing Waiting", systemImage: "checkmark.shield")
                    } description: {
                        Text("When \(model.herName) needs your OK, it shows here.")
                    }
                }
            }
            .animation(.default, value: model.pending)
            .refreshable { await model.sync() }
            .navigationTitle("Approvals")
        }
    }
}

private struct StatusRow: View {
    var status: AppModel.Status

    var body: some View {
        Label {
            Text(status.text)
        } icon: {
            Image(systemName: status.isError ? "exclamationmark.triangle.fill" : "checkmark.circle.fill")
                .foregroundStyle(status.isError ? .orange : .green)
        }
    }
}

private struct PendingRow: View {
    var model: AppModel
    var request: PendingRequest

    var body: some View {
        TimelineView(.periodic(from: .now, by: 1)) { context in
            let left = TimeInterval(request.expiresAt) / 1000 - context.date.timeIntervalSince1970
            let expired = left <= 0
            let busy = model.isAnswering(request)
            VStack(alignment: .leading, spacing: 12) {
                HStack(alignment: .firstTextBaseline) {
                    Text("\(model.herName) wants to")
                        .font(.subheadline)
                        .foregroundStyle(.secondary)
                    Spacer()
                    Label(expired ? "Expired" : Self.clock(left), systemImage: "timer")
                        .font(.subheadline.monospacedDigit())
                        .labelStyle(.titleAndIcon)
                        .foregroundStyle(!expired && left < 20 ? .red : .secondary)
                        .contentTransition(.numericText(countsDown: true))
                }
                VStack(alignment: .leading, spacing: 4) {
                    Text(request.action)
                        .font(.headline)
                        .fixedSize(horizontal: false, vertical: true)
                    if let tool = request.tool, !tool.isEmpty {
                        Text(tool)
                            .font(.caption.monospaced())
                            .foregroundStyle(.secondary)
                            .lineLimit(2)
                    }
                }
                HStack(spacing: 12) {
                    Button(role: .cancel) {
                        Task { await model.deny(request) }
                    } label: {
                        Text("Deny").frame(maxWidth: .infinity)
                    }
                    .buttonStyle(.bordered)
                    Button {
                        Task { await model.approve(request) }
                    } label: {
                        Group {
                            if busy {
                                ProgressView()
                            } else {
                                Text("Approve")
                            }
                        }
                        .frame(maxWidth: .infinity)
                    }
                    .buttonStyle(.borderedProminent)
                }
                .controlSize(.large)
                .buttonBorderShape(.capsule)
                .disabled(busy || expired)
            }
            .padding(.vertical, 6)
        }
        .listRowBackground(
            model.focusRid == request.rid
                ? Color.accentColor.opacity(0.12)
                : Color(.secondarySystemGroupedBackground)
        )
        .swipeActions(edge: .leading) {
            Button("Approve", systemImage: "checkmark") {
                Task { await model.approve(request) }
            }
            .tint(.green)
        }
        .swipeActions(edge: .trailing) {
            Button("Deny", systemImage: "xmark") {
                Task { await model.deny(request) }
            }
            .tint(.red)
        }
    }

    private static func clock(_ seconds: TimeInterval) -> String {
        let s = max(0, Int(seconds.rounded(.up)))
        return String(format: "%d:%02d", s / 60, s % 60)
    }
}

private struct HistoryRow: View {
    var item: HistoryItem

    var body: some View {
        HStack(spacing: 14) {
            Image(systemName: Self.symbol(item.decision))
                .font(.title2)
                .foregroundStyle(Self.color(item.decision))
                .frame(width: 30)
            VStack(alignment: .leading, spacing: 2) {
                Text(item.action)
                    .lineLimit(2)
                HStack(spacing: 4) {
                    Text(Self.label(item.decision))
                    Text("·")
                    Text(Date(timeIntervalSince1970: TimeInterval(item.at) / 1000), format: .relative(presentation: .named))
                }
                .font(.subheadline)
                .foregroundStyle(.secondary)
            }
        }
        .padding(.vertical, 2)
        .accessibilityElement(children: .combine)
        .contextMenu {
            Button("Copy", systemImage: "doc.on.doc") {
                UIPasteboard.general.string = item.action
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

    private static func symbol(_ decision: String) -> String {
        switch decision {
        case "approved": "checkmark.circle.fill"
        case "denied": "xmark.circle.fill"
        case "timeout": "clock.badge.xmark"
        default: "exclamationmark.circle"
        }
    }

    private static func color(_ decision: String) -> Color {
        switch decision {
        case "approved": .green
        case "denied": .red
        default: .secondary
        }
    }
}
