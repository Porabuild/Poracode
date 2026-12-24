import UIKit
import UserNotifications

final class NotificationAppDelegate: UIResponder, UIApplicationDelegate,
  UNUserNotificationCenterDelegate
{
  func application(
    _ application: UIApplication,
    didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil
  ) -> Bool {
    // Install before any notification can be presented or a cold-launch response delivered.
    UNUserNotificationCenter.current().delegate = self
    return true
  }

  /// The system Find menu holds Command-F and Command-Shift-G, which the app
  /// uses for its own Find and Open Changes. No view here uses the system Find.
  override func buildMenu(with builder: any UIMenuBuilder) {
    super.buildMenu(with: builder)
    guard builder.system == .main else { return }
    builder.remove(menu: .find)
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
