import AppIntents

/// "Hey Siri, call Vera with Assistant", and the Shortcuts app's action.
/// Calls from Recents come in as an `INStartCallIntent` user activity
/// (RootView).
struct CallVeraIntent: AppIntent {
    static let title: LocalizedStringResource = "Call Vera"
    static let description = IntentDescription("Calls Vera on your PC.")
    static let openAppWhenRun = true

    @MainActor
    func perform() async throws -> some IntentResult {
        AppModel.shared.requestCall()
        return .result()
    }
}

struct AssistantShortcuts: AppShortcutsProvider {
    static var appShortcuts: [AppShortcut] {
        AppShortcut(
            intent: CallVeraIntent(),
            phrases: [
                "Call Vera with \(.applicationName)",
                "Call Vera on \(.applicationName)",
                "Call \(.applicationName)",
            ],
            shortTitle: "Call Vera",
            systemImageName: "phone.fill"
        )
    }
}
