// The bridge between the client's page and the app: reminders as local
// notifications, notices, and "opened from a notification". The protocol
// is in docs/native-bridge.md; the client's side is
// client/src/platform/native.ts.
//
// The page posts JSON text to the script message handler
// `resonatorNative`; the app answers by calling
// `window.__resonatorNativeReceive(text)`. Only the main frame of a page
// of the node (or of the chosen server) is heard and answered.
//
// Nothing here leaves the phone: the notifications are local.

import Foundation
import UIKit
import UserNotifications
import WebKit

/// The numbers and names of the protocol.
private enum Wire {
    static let version = 1
    /// iOS keeps at most 64 pending local notifications for an app.
    static let maxPending = 64
    /// Identifiers of the notification requests: reminders and notices.
    static let reminderPrefix = "reminder:"
    static let noticePrefix = "notice:"
    static let routeMax = 2000
}

/// A reminder or a notice as the client sends it.
private struct Item: Sendable {
    let id: String
    /// Milliseconds since the epoch; 0 for a notice.
    let at: Double
    let title: String
    let body: String
    let route: String
}

@MainActor
final class NativeBridge: NSObject, WKScriptMessageHandler {
    static let shared = NativeBridge()
    static let handlerName = "resonatorNative"

    private weak var webView: WKWebView?
    /// Whether the page shown has said hello (events can reach it).
    private var connected = false
    /// The route of a tapped notification that no page has taken yet.
    private var pendingRoute: String?

    /// The WebView whose page may use the bridge (the one shown).
    func attach(_ view: WKWebView) {
        webView = view
        connected = false
    }

    /// Another page loads in the WebView: events wait until it says hello.
    func pageStarted(in view: WKWebView) {
        if view === webView { connected = false }
    }

    /// A notification was tapped: tells the page, now or when it says hello.
    func opened(_ route: String) {
        guard route.count <= Wire.routeMax else { return }
        if connected {
            send(["v": Wire.version, "event": "opened", "route": route])
        } else {
            pendingRoute = route
        }
    }

    /// A silent push woke the app: the page may hand over its reminders
    /// again. Returns whether a page was told.
    @discardableResult
    func woke() -> Bool {
        guard connected else { return false }
        send(["v": Wire.version, "event": "wake"])
        return true
    }

    // MARK: Messages of the page

    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        guard message.name == Self.handlerName, message.frameInfo.isMainFrame,
            let view = message.webView, view === webView,
            Self.isHome(message.frameInfo.securityOrigin),
            let text = message.body as? String, let data = text.data(using: .utf8),
            let request = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
            // Without an id there is nothing to answer.
            let id = (request["id"] as? NSNumber)?.intValue
        else { return }
        guard (request["v"] as? NSNumber)?.intValue == Wire.version else {
            reply(id, ["ok": false, "error": "version"])
            return
        }
        switch request["type"] as? String {
        case "hello":
            connected = true
            let opened: Any = pendingRoute.map { $0 as Any } ?? NSNull()
            pendingRoute = nil
            reply(id, ["ok": true, "platform": "ios", "maxPending": Wire.maxPending, "opened": opened])
        case "permissionStatus":
            answerPermission(id)
        case "requestPermission":
            UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound]) { _, _ in
                Task { @MainActor in self.answerPermission(id) }
            }
        case "schedule":
            let list = (request["reminders"] as? [Any]) ?? []
            schedule(id, list.compactMap { Self.item($0) })
        case "cancel":
            if let reminder = request["reminderId"] as? String {
                UNUserNotificationCenter.current()
                    .removePendingNotificationRequests(withIdentifiers: [Wire.reminderPrefix + reminder])
            }
            reply(id, ["ok": true])
        case "notify":
            notify(id, Self.item(request["notice"] as Any))
        default:
            reply(id, ["ok": false, "error": "unknown"])
        }
    }

    /// Whether `origin` is the node's, or the chosen server's.
    private static func isHome(_ origin: WKSecurityOrigin) -> Bool {
        // A port of 0 is the scheme's own.
        let port = origin.port == 0 ? "" : ":\(origin.port)"
        guard let url = URL(string: "\(origin.protocol)://\(origin.host)\(port)/") else { return false }
        return NodeHost.shared.isNodeURL(url)
    }

    private static func item(_ value: Any) -> Item? {
        guard let fields = value as? [String: Any], let id = fields["id"] as? String, !id.isEmpty, id.count <= 200
        else { return nil }
        var route = fields["route"] as? String ?? ""
        if route.hasPrefix("#") { route.removeFirst() }
        if route.count > Wire.routeMax { route = "" }
        return Item(
            id: id,
            at: (fields["at"] as? NSNumber)?.doubleValue ?? 0,
            title: String((fields["title"] as? String ?? "").prefix(200)),
            body: String((fields["body"] as? String ?? "").prefix(500)),
            route: route)
    }

    nonisolated private static func permission(_ status: UNAuthorizationStatus) -> String {
        switch status {
        case .authorized, .provisional, .ephemeral: return "granted"
        case .denied: return "denied"
        case .notDetermined: return "default"
        @unknown default: return "default"
        }
    }

    private func answerPermission(_ id: Int) {
        UNUserNotificationCenter.current().getNotificationSettings { settings in
            let permission = NativeBridge.permission(settings.authorizationStatus)
            Task { @MainActor in self.reply(id, ["ok": true, "permission": permission]) }
        }
    }

    nonisolated private static func content(_ item: Item, kind: String) -> UNMutableNotificationContent {
        let content = UNMutableNotificationContent()
        content.title = item.title
        content.body = item.body
        content.sound = .default
        content.userInfo = ["route": item.route, "kind": kind]
        return content
    }

    /// Replaces the schedule: the soonest still to come, at most 64.
    private func schedule(_ id: Int, _ items: [Item]) {
        let now = Date().timeIntervalSince1970 * 1000
        var byId: [String: Item] = [:]
        for item in items where item.at > now { byId[item.id] = item }
        let soonest = byId.values
            .sorted { $0.at != $1.at ? $0.at < $1.at : $0.id < $1.id }
            .prefix(Wire.maxPending)
        let wanted = Array(soonest)
        let keep = Set(wanted.map { Wire.reminderPrefix + $0.id })
        UNUserNotificationCenter.current().getPendingNotificationRequests { requests in
            let center = UNUserNotificationCenter.current()
            // A request with the identifier of a pending one replaces it,
            // so only those no longer wanted are removed.
            let stale = requests.map(\.identifier)
                .filter { $0.hasPrefix(Wire.reminderPrefix) && !keep.contains($0) }
            center.removePendingNotificationRequests(withIdentifiers: stale)
            let group = DispatchGroup()
            let added = Counter()
            for item in wanted {
                let seconds = max(1, (item.at - Date().timeIntervalSince1970 * 1000) / 1000)
                let request = UNNotificationRequest(
                    identifier: Wire.reminderPrefix + item.id,
                    content: NativeBridge.content(item, kind: "reminder"),
                    trigger: UNTimeIntervalNotificationTrigger(timeInterval: seconds, repeats: false))
                group.enter()
                center.add(request) { error in
                    if error == nil { added.increment() }
                    group.leave()
                }
            }
            group.notify(queue: .main) {
                let count = added.value
                Task { @MainActor in self.reply(id, ["ok": true, "scheduled": count]) }
            }
        }
    }

    /// Shows a notice at once, unless the app is in front.
    private func notify(_ id: Int, _ notice: Item?) {
        guard let notice, UIApplication.shared.applicationState != .active else {
            reply(id, ["ok": true, "shown": false])
            return
        }
        let request = UNNotificationRequest(
            identifier: Wire.noticePrefix + notice.id, content: Self.content(notice, kind: "notice"), trigger: nil)
        UNUserNotificationCenter.current().add(request) { error in
            let shown = error == nil
            Task { @MainActor in self.reply(id, ["ok": true, "shown": shown]) }
        }
    }

    // MARK: Messages to the page

    private func reply(_ id: Int, _ fields: [String: Any]) {
        var message = fields
        message["v"] = Wire.version
        message["re"] = id
        send(message)
    }

    /// Hands a message to the page, if the page shown is still ours.
    private func send(_ message: [String: Any]) {
        guard let view = webView, let url = view.url, NodeHost.shared.isNodeURL(url),
            let data = try? JSONSerialization.data(withJSONObject: message),
            let text = String(data: data, encoding: .utf8),
            // The text as a JavaScript string: the one element of a JSON array.
            let quoted = try? JSONSerialization.data(withJSONObject: [text]),
            let literal = String(data: quoted, encoding: .utf8)
        else { return }
        view.evaluateJavaScript(
            "(function(a){var f=window.__resonatorNativeReceive;if(typeof f==='function'){f(a[0]);}})(\(literal));",
            completionHandler: nil)
    }
}

/// Counts from several threads.
private final class Counter: @unchecked Sendable {
    private let lock = NSLock()
    private var count = 0

    func increment() {
        lock.lock()
        count += 1
        lock.unlock()
    }

    var value: Int {
        lock.lock()
        defer { lock.unlock() }
        return count
    }
}

/// What iOS asks about notifications: a tap opens the notification's
/// route in the client; a reminder that comes due while the app is in
/// front is shown all the same.
final class NotificationDelegate: NSObject, UNUserNotificationCenterDelegate {
    func userNotificationCenter(
        _ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse,
        withCompletionHandler completionHandler: @escaping () -> Void
    ) {
        let route = response.notification.request.content.userInfo["route"] as? String
        if response.actionIdentifier == UNNotificationDefaultActionIdentifier, let route {
            Task { @MainActor in NativeBridge.shared.opened(route) }
        }
        completionHandler()
    }

    func userNotificationCenter(
        _ center: UNUserNotificationCenter, willPresent notification: UNNotification,
        withCompletionHandler completionHandler: @escaping (UNNotificationPresentationOptions) -> Void
    ) {
        let kind = notification.request.content.userInfo["kind"] as? String
        completionHandler(kind == "reminder" ? [.banner, .list, .sound] : [])
    }
}
