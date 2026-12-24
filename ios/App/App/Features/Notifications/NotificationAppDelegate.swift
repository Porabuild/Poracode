import UIKit
import UserNotifications

final class NotificationAppDelegate: NSObject, UIApplicationDelegate,
  UNUserNotificationCenterDelegate
{
  func application(
    _ application: UIApplication,
    didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil
  ) -> Bool {
    // Install before any notification can be presented or a cold-launch response delivered.
    UNUserNotificationCenter.current().delegate = self
    releaseSystemFindShortcuts()
    return true
  }

  /// The system Find commands hold Command-F, Command-G and Command-Shift-G,
  /// which the app uses for its own Find, Search and Open Changes. No view here
  /// uses the system Find. UIKit reads this once, as early as possible.
  private func releaseSystemFindShortcuts() {
    guard #available(iOS 26.0, *) else { return }
    let configuration = UIMainMenuSystem.Configuration()
    configuration.findingPreference = .removed
    UIMainMenuSystem.shared.setBuildConfiguration(configuration)
  }

  func application(
    _ application: UIApplication, didRegisterForRemoteNotificationsWithDeviceToken deviceToken: Data
  ) {
    Task { @MainActor in NotificationIngress.shared.receiveAPNSToken(deviceToken) }
  }

  func application(
    _ application: UIApplication, didFailToRegisterForRemoteNotificationsWithError error: Error
  ) {
    // Tokens and credentials are deliberately never included in logs.
  }

  func userNotificationCenter(
    _ center: UNUserNotificationCenter,
    willPresent notification: UNNotification
  ) async -> UNNotificationPresentationOptions {
    NotificationIngress.shared.foregroundPresentationOptions(for: notification.request.content.userInfo)
  }

  func userNotificationCenter(
    _ center: UNUserNotificationCenter,
    didReceive response: UNNotificationResponse
  ) async {
    await MainActor.run {
      NotificationIngress.shared.receiveNotificationResponse(
        userInfo: response.notification.request.content.userInfo
      )
    }
  }
}
