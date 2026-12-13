import SwiftUI
import UIKit
import UserNotifications

@main
struct ApproverApp: App {
    @UIApplicationDelegateAdaptor(AppDelegate.self) private var delegate

    var body: some Scene {
        WindowGroup {
            RootView(model: AppModel.shared)
        }
    }
}

final class AppDelegate: NSObject, UIApplicationDelegate, UNUserNotificationCenterDelegate {
    func application(_ application: UIApplication, didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil) -> Bool {
        UNUserNotificationCenter.current().delegate = self
        Task { await AppModel.shared.registerForPushIfAllowed() }
        return true
    }

    func application(_ application: UIApplication, didRegisterForRemoteNotificationsWithDeviceToken deviceToken: Data) {
        AppModel.shared.didRegister(token: deviceToken)
    }

    func application(_ application: UIApplication, didFailToRegisterForRemoteNotificationsWithError error: Error) {
        AppModel.shared.didFailToRegister()
    }

    /// In front when a push comes: the request shows in the app itself, so
    /// just the sound.
    nonisolated func userNotificationCenter(_ center: UNUserNotificationCenter, willPresent notification: UNNotification) async -> UNNotificationPresentationOptions {
        let info = notification.request.content.userInfo
        let core = info["core"] as? String
        let rid = info["rid"] as? String
        Task { await AppModel.shared.openedFromPush(core: core, rid: rid) }
        return [.list, .sound]
    }

    /// He tapped the push (it carries `core` and `rid`).
    nonisolated func userNotificationCenter(_ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse) async {
        let info = response.notification.request.content.userInfo
        let core = info["core"] as? String
        let rid = info["rid"] as? String
        await AppModel.shared.openedFromPush(core: core, rid: rid)
    }
}
