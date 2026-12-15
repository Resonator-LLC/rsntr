// Starts and stops the node and follows the app's life: background,
// foreground, push wakes, pairing links and the push token.
//
// In client mode no node runs: the WebView shows the web client of a
// server (such as rsntr.net). The choice is kept in UserDefaults; the
// client's "Change server" links (resonator:app/servers) show it again.

import Foundation
import UIKit

@MainActor
final class NodeHost: ObservableObject {
    static let shared = NodeHost()

    enum State: Equatable {
        case starting
        case ready(URL)
        case busy(String)
        case failed(String)
        /// Where Resonator runs: on this phone or on a server.
        case choosing(Choice)
    }

    /// The choice as shown: `server` filled in, `checking` while a server
    /// is asked, `error` why the last one was refused, `joinError` why
    /// joining the person's other device (pairing or the recovery phrase)
    /// did not work.
    struct Choice: Equatable {
        var server: String
        var recent: [String]
        var checking = false
        var error: String?
        var joinError: String?
    }

    @Published private(set) var state: State = .starting
    /// Bumped to make the WebView load the start page again.
    @Published private(set) var generation = 0

    private var node: ResonatorNode?
    private var starting = false
    /// What waits for the node that is starting (a pairing link, a code, a
    /// recovery phrase). In memory only, never logged; it runs at most once.
    private var pending: ((ResonatorNode) -> Void)?
    /// The node that is starting is not wanted any more: a server was chosen.
    private var abandoned = false
    /// The server's origin while its client is shown (client mode).
    private var home: URL?

    private static let modeKey = "mode"
    private static let serverKey = "server"
    private static let recentKey = "recent"
    private static let defaultServer = "rsntr.net"
    private static let probeMs: UInt64 = 10_000
    private static let serversLink = "resonator:app/servers"
    /// Calls run one after another, off the main thread.
    private let queue = DispatchQueue(label: "am.resonator.client.node", qos: .userInitiated)

    private static let pushTokenKey = "pushToken"

    /// Settings laid over the device defaults (which allow files up to
    /// 4 GiB): the iroh relay the node keeps a home on, and the push relay
    /// that wakes this device when another needs it (docs/push-relay.md).
    /// Both come from the build settings RESONATOR_IROH_RELAY and
    /// RESONATOR_PUSH_RELAY (Info.plist); an empty value leaves the
    /// default (n0's public relays; push off).
    private static var extraToml: String {
        var toml = ""
        if let relay = infoString("ResonatorIrohRelay") {
            toml += "[federation]\nrelay = \"\(relay)\"\n"
        }
        if let relay = infoString("ResonatorPushRelay") {
            toml += "[push]\nrelay = \"\(relay)\"\n"
        }
        return toml
    }

    private static func infoString(_ key: String) -> String? {
        guard let value = Bundle.main.object(forInfoDictionaryKey: key) as? String else { return nil }
        let trimmed = value.trimmingCharacters(in: .whitespaces)
        return trimmed.isEmpty || trimmed.contains("\"") ? nil : trimmed
    }

    /// The node's directory: Application Support, not backed up (the keys
    /// of this device must not be restored onto another one).
    private static func dataDirectory() throws -> URL {
        var dir = try FileManager.default.url(
            for: .applicationSupportDirectory, in: .userDomainMask, appropriateFor: nil, create: true
        ).appendingPathComponent("resonator", isDirectory: true)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        var values = URLResourceValues()
        values.isExcludedFromBackup = true
        try dir.setResourceValues(values)
        return dir
    }

    // MARK: Where Resonator runs

    private var defaults: UserDefaults { .standard }

    private var inServerMode: Bool { defaults.string(forKey: Self.modeKey) == "server" }

    /// The kept mode ("device", "server", or "" if not chosen). An app that
    /// ran a node before client mode existed keeps doing so.
    private func startMode() -> String {
        let mode = defaults.string(forKey: Self.modeKey)
        if mode == "server" && defaults.string(forKey: Self.serverKey) == nil { return "" }
        if mode == nil, let dir = try? NodeHost.dataDirectory(),
            let files = try? FileManager.default.contentsOfDirectory(atPath: dir.path), !files.isEmpty
        {
            return "device"
        }
        return mode ?? ""
    }

    /// `https://rsntr.net` as people type it: `rsntr.net`.
    static func displayServer(_ url: String) -> String {
        url.hasPrefix("https://") ? String(url.dropFirst("https://".count)) : url
    }

    /// Opens what was chosen before, or asks.
    func start() {
        switch startMode() {
        case "device":
            if node != nil { showStartPage() } else { startNode() }
        case "server":
            connect(defaults.string(forKey: Self.serverKey) ?? "")
        default:
            choose(nil)
        }
    }

    /// The choice, with `server` (or the last one used) filled in.
    func choose(_ server: String?, error: String? = nil, joinError: String? = nil) {
        home = nil
        let recent = (defaults.stringArray(forKey: Self.recentKey) ?? []).map(Self.displayServer)
        let fill = server ?? defaults.string(forKey: Self.serverKey).map(Self.displayServer) ?? Self.defaultServer
        state = .choosing(Choice(server: fill, recent: recent, error: error, joinError: joinError))
    }

    /// "Back" from the choice: what was chosen before, if anything.
    func leaveChoice() {
        guard case .choosing = state, !startMode().isEmpty else { return }
        start()
    }

    var canLeaveChoice: Bool { !startMode().isEmpty }

    /// "On this phone".
    func useDevice() {
        defaults.set("device", forKey: Self.modeKey)
        home = nil
        pending = nil
        if node != nil { showStartPage() } else { startNode() }
    }

    /// "Sign in" or "Register" on a server: checks it, keeps it, opens it.
    func useServer(_ input: String, register: Bool) {
        guard case .choosing(var choice) = state else { return }
        choice.server = input
        choice.checking = true
        choice.error = nil
        choice.joinError = nil
        state = .choosing(choice)
        let asked = choice
        queue.async {
            let result = Result { try probeServer(input: input, timeoutMs: NodeHost.probeMs) }
            Task { @MainActor in
                switch result {
                case .success(let info):
                    var recent = (self.defaults.stringArray(forKey: Self.recentKey) ?? []).filter { $0 != info.url }
                    recent.insert(info.url, at: 0)
                    self.defaults.set("server", forKey: Self.modeKey)
                    self.defaults.set(info.url, forKey: Self.serverKey)
                    self.defaults.set(Array(recent.prefix(5)), forKey: Self.recentKey)
                    self.openServer(info.url, register: register)
                case .failure(let error):
                    var refused = asked
                    refused.checking = false
                    refused.error = NodeHost.sentence(NodeHost.describe(error))
                    self.state = .choosing(refused)
                }
            }
        }
    }

    /// The kept server: checks that it answers, then opens its client.
    private func connect(_ server: String) {
        state = .busy("Connecting to \(Self.displayServer(server))…")
        queue.async {
            let result = Result { try probeServer(input: server, timeoutMs: NodeHost.probeMs) }
            Task { @MainActor in
                guard self.inServerMode else { return }
                switch result {
                case .success(let info):
                    self.openServer(info.url, register: false)
                case .failure(let error):
                    self.state = .failed(
                        "Cannot open \(Self.displayServer(server)): \(NodeHost.describe(error)).")
                }
            }
        }
    }

    /// Opens a server's client; the node, if one runs, stops: one at a time.
    private func openServer(_ origin: String, register: Bool) {
        // A node that is still starting is stopped when it is there.
        pending = nil
        abandoned = starting
        if let node {
            self.node = nil
            queue.async { node.stop() }
        }
        guard let url = URL(string: register ? "\(origin)/?auth=register" : "\(origin)/") else {
            state = .failed("The server gave no address to open.")
            return
        }
        home = URL(string: origin)
        state = .ready(url)
        generation += 1
    }

    /// What went wrong, in words (the bindings' own text is `Server(detail: ...)`).
    private static func describe(_ error: Error) -> String {
        switch error as? ResonatorError {
        case .Config(let detail): return "invalid configuration: \(detail)"
        case .Node(let detail), .Server(let detail): return detail
        case .Stopped: return "the node is stopped"
        case nil: return error.localizedDescription
        }
    }

    private static func sentence(_ text: String) -> String {
        let capital = text.prefix(1).uppercased() + text.dropFirst()
        return capital.hasSuffix(".") ? capital : capital + "."
    }

    // MARK: The node

    /// Starts the node, then shows its client, or runs `then` with it.
    /// While a start is under way `then` waits for that one; it runs once,
    /// or not at all when the start fails or a server is chosen meanwhile.
    private func startNode(then: ((ResonatorNode) -> Void)? = nil) {
        if let node {
            then?(node)
            return
        }
        abandoned = false
        if let then { pending = then }
        guard !starting else { return }
        starting = true
        state = .starting
        let name = UIDevice.current.name
        queue.async {
            let result: Result<ResonatorNode, Error> = Result {
                let dir = try NodeHost.dataDirectory()
                return try ResonatorNode.start(
                    config: NodeConfig(
                        dataDir: dir.path, account: nil, deviceName: name, allowRemote: false,
                        extraToml: NodeHost.extraToml))
            }
            Task { @MainActor in
                self.starting = false
                let waiting = self.pending
                self.pending = nil
                if self.abandoned {
                    self.abandoned = false
                    if case .success(let node) = result { self.queue.async { node.stop() } }
                    return
                }
                switch result {
                case .success(let node):
                    self.node = node
                    self.sendStoredPushToken()
                    if let waiting { waiting(node) } else { self.showStartPage() }
                case .failure(let error):
                    let text = "The node did not start: \(NodeHost.describe(error))"
                    if waiting != nil { self.joinFailed(text) } else { self.state = .failed(text) }
                }
            }
        }
    }

    func retry() {
        if inServerMode {
            start()
        } else if node == nil {
            startNode()
        } else {
            showStartPage()
        }
    }

    /// The node's sign-in URL (with this start's token) for the WebView.
    private func showStartPage() {
        guard let node else { return }
        if let text = node.signedInUrl(), let url = URL(string: text) {
            state = .ready(url)
            generation += 1
        } else {
            state = .failed("The node gave no address to open.")
        }
    }

    /// Whether `url` is the node's own, or the server's in client mode
    /// (stays in the WebView).
    func isNodeURL(_ url: URL) -> Bool {
        if let home {
            return url.scheme == home.scheme && url.host == home.host && Self.port(url) == Self.port(home)
        }
        guard case .ready(let start) = state else { return false }
        return url.host == start.host && url.port == start.port
    }

    private static func port(_ url: URL) -> Int? {
        url.port ?? (url.scheme == "https" ? 443 : url.scheme == "http" ? 80 : nil)
    }

    // MARK: Life cycle

    func background() {
        guard let node else { return }
        let app = UIApplication.shared
        var task: UIBackgroundTaskIdentifier = .invalid
        task = app.beginBackgroundTask(withName: "resonator-handover") {
            app.endBackgroundTask(task)
            task = .invalid
        }
        queue.async {
            _ = try? node.enterBackground(budgetMs: 20_000)
            DispatchQueue.main.async {
                if task != .invalid { app.endBackgroundTask(task) }
            }
        }
    }

    func foreground() {
        // A server's client looks after itself.
        if inServerMode { return }
        if case .choosing = state { return }
        guard let node else {
            startNode()
            return
        }
        if !node.isRunning() {
            self.node = nil
            startNode()
            return
        }
        queue.async { _ = try? node.enterForeground(budgetMs: 10_000) }
        // iOS may close the node's listening socket while the app is
        // suspended; the page then cannot reach it ("Connecting…" for
        // ever). Ask the node; if it does not answer, start it again (a
        // new port, and the page loads afresh).
        guard case .ready(let url) = state else { return }
        Task { @MainActor in
            if await NodeHost.answers(url) {
                NSLog("resonator: foreground: node answers /healthz")
                return
            }
            NSLog("resonator: foreground: node does not answer /healthz; restarting it")
            guard self.node === node else { return }
            self.node = nil
            self.queue.async { node.stop() }
            self.startNode()
        }
    }

    /// Whether the node at `start` answers `/healthz` (within 3 s, twice).
    private static func answers(_ start: URL) async -> Bool {
        var components = URLComponents(url: start, resolvingAgainstBaseURL: false)
        components?.path = "/healthz"
        components?.query = nil
        guard let url = components?.url else { return true }
        let configuration = URLSessionConfiguration.ephemeral
        configuration.timeoutIntervalForRequest = 3
        let session = URLSession(configuration: configuration)
        defer { session.finishTasksAndInvalidate() }
        for _ in 0..<2 {
            if let (_, response) = try? await session.data(from: url),
                let http = response as? HTTPURLResponse, http.statusCode < 500
            {
                return true
            }
        }
        return false
    }

    /// A silent push: about 30 seconds to catch up and hand over again.
    func wake(_ done: @escaping (Bool) -> Void) {
        guard let node else {
            done(false)
            return
        }
        queue.async {
            let synced = try? node.enterForeground(budgetMs: 15_000)
            if UIApplication.shared.applicationState != .active {
                _ = try? node.enterBackground(budgetMs: 8_000)
            }
            let changed = (synced?.waveletsUpdated ?? 0) > 0 || (synced?.pendingSent ?? 0) > 0
            DispatchQueue.main.async { done(changed) }
        }
    }

    // MARK: Push token

    func pushToken(_ hex: String) {
        UserDefaults.standard.set(hex, forKey: Self.pushTokenKey)
        sendStoredPushToken()
    }

    private func sendStoredPushToken() {
        guard let node, let hex = UserDefaults.standard.string(forKey: Self.pushTokenKey) else { return }
        #if DEBUG
            let platform = PushPlatform.apnsSandbox
        #else
            let platform = PushPlatform.apns
        #endif
        queue.async { try? node.setPushToken(platform: platform, token: hex) }
    }

    // MARK: Links

    /// `resonator:app/servers` shows the choice; `resonator:pair/…` pairs
    /// this device; other links go to the client.
    func open(_ url: URL) {
        let text = url.absoluteString
        if text == Self.serversLink || text.hasPrefix(Self.serversLink + "?") {
            let server = URLComponents(string: text)?.queryItems?
                .first(where: { $0.name == "server" })?.value
            choose(server?.isEmpty == false ? server : nil)
        } else if text.hasPrefix("resonator:pair/") {
            pair(text)
        }
    }

    private func pair(_ link: String) {
        if inServerMode {
            choose(
                nil,
                error: "Pairing needs Resonator on this phone. Choose On this phone first, then open the pairing link again."
            )
            return
        }
        guard let node else {
            // No node yet (the choice is shown): start one and join with it.
            join(link)
            return
        }
        state = .busy("Pairing this device…")
        let name = UIDevice.current.name
        queue.async {
            let result = Result { try node.pairJoin(codeOrLink: link, deviceName: name, waitMs: 180_000) }
            Task { @MainActor in
                switch result {
                case .success:
                    // The node restarted as a device of that person, at
                    // the same address with the same token.
                    self.showStartPage()
                case .failure(let error):
                    self.state = .failed("Pairing failed: \(error.localizedDescription)")
                }
            }
        }
    }

    // MARK: Join my other device (the first-run screen)
    //
    // The code, the link and the phrase are never logged and never kept.

    /// Runs `then` with the node, starting it first if none runs.
    private func withNode(_ then: @escaping (ResonatorNode) -> Void) {
        if let node { then(node) } else { startNode(then: then) }
    }

    /// Back to the choice with why it did not work. A phone that had not
    /// chosen before asks again at its next start, though the node has
    /// made its files by now.
    private func joinFailed(_ text: String) {
        if defaults.string(forKey: Self.modeKey) == nil { defaults.set("", forKey: Self.modeKey) }
        choose(nil, joinError: NodeHost.sentence(text))
    }

    /// The node is a device of the person now: its client, from the start.
    private func joined() {
        defaults.set("device", forKey: Self.modeKey)
        home = nil
        showStartPage()
    }

    /// Makes this phone one more device of the person: by the pairing
    /// code the other device shows, or its `resonator:pair/...` link
    /// (typed, pasted or scanned).
    func join(_ codeOrLink: String) {
        let text = codeOrLink.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty else {
            choose(nil, joinError: "Type the pairing code or paste the link first.")
            return
        }
        let name = UIDevice.current.name
        withNode { node in
            self.state = .busy("Pairing this device…")
            self.queue.async {
                let result = Result { try node.pairJoin(codeOrLink: text, deviceName: name, waitMs: 180_000) }
                Task { @MainActor in
                    switch result {
                    case .success:
                        // The node restarted as a device of that person,
                        // at the same address with the same token.
                        self.joined()
                    case .failure(let error):
                        self.joinFailed("Pairing failed: \(NodeHost.describe(error))")
                    }
                }
            }
        }
    }

    /// Makes this phone the person of a recovery phrase, through the
    /// node's own `POST /person/recover` on loopback (what the client's
    /// Settings page calls). The node then restarts by itself.
    func recover(_ phrase: String, revokeOld: Bool) {
        let words = phrase.split(whereSeparator: { $0.isWhitespace }).map { String($0) }
        guard words.count >= 12 else {
            choose(nil, joinError: "Enter every word of the recovery phrase.")
            return
        }
        withNode { node in
            self.state = .busy("Recovering…")
            guard let signIn = node.signedInUrl().flatMap({ URL(string: $0) }),
                let target = URL(string: node.localUrl() + "/person/recover")
            else {
                self.joinFailed("The node gave no address to open.")
                return
            }
            Task { @MainActor in
                let refusal = await NodeHost.postRecover(
                    signIn: signIn, target: target, phrase: words.joined(separator: " "), revokeOld: revokeOld)
                if let refusal {
                    self.joinFailed(refusal)
                    return
                }
                // The node restarts at the same address; wait for the new one.
                for _ in 0..<20 {
                    try? await Task.sleep(nanoseconds: 1_000_000_000)
                    if node.isRunning(), let page = node.signedInUrl().flatMap({ URL(string: $0) }),
                        await NodeHost.answers(page)
                    {
                        break
                    }
                }
                self.joined()
            }
        }
    }

    /// Signs in on loopback with the node's token and posts the phrase.
    /// Returns the node's refusal in words, or nil if it took the phrase.
    private static func postRecover(signIn: URL, target: URL, phrase: String, revokeOld: Bool) async -> String? {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.timeoutIntervalForRequest = 60
        let session = URLSession(configuration: configuration)
        defer { session.finishTasksAndInvalidate() }
        do {
            // The node answers the token with the session cookie, which
            // this session keeps (in memory only).
            _ = try await session.data(from: signIn)
            var request = URLRequest(url: target)
            request.httpMethod = "POST"
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
            let body: [String: Any] = ["phrase": phrase, "revoke_old": revokeOld, "peers": [String]()]
            request.httpBody = try JSONSerialization.data(withJSONObject: body)
            let (data, response) = try await session.data(for: request)
            let status = (response as? HTTPURLResponse)?.statusCode ?? 0
            if (200..<300).contains(status) { return nil }
            let said = ((try? JSONSerialization.jsonObject(with: data)) as? [String: Any])?["message"] as? String
            if let said, !said.isEmpty { return said }
            return "The node answered with error \(status)."
        } catch {
            return error.localizedDescription
        }
    }
}
