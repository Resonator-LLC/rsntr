import SwiftUI

struct ContentView: View {
    @ObservedObject var host: NodeHost

    var body: some View {
        ZStack {
            Color(uiColor: .systemBackground).ignoresSafeArea()
            switch host.state {
            case .ready(let url):
                WebView(start: url, generation: host.generation, host: host)
                    // A new WebView for another node or server: Back must
                    // not lead to the old one's pages.
                    .id(ContentView.origin(url))
                    .ignoresSafeArea(.container, edges: .bottom)
            case .starting:
                Waiting(text: "Starting Resonator…")
            case .busy(let text):
                Waiting(text: text)
            case .failed(let text):
                VStack(spacing: 16) {
                    Text(text).multilineTextAlignment(.center).foregroundStyle(.secondary)
                    Button("Try again") { host.retry() }.buttonStyle(.borderedProminent)
                    Button("Change server") { host.choose(nil) }.buttonStyle(.bordered)
                }
                .padding(32)
            case .choosing(let choice):
                Chooser(host: host, choice: choice)
            }
        }
    }

    private static func origin(_ url: URL) -> String {
        "\(url.scheme ?? "")://\(url.host ?? ""):\(url.port ?? 0)"
    }
}

private struct Waiting: View {
    let text: String
    var body: some View {
        VStack(spacing: 14) {
            ProgressView()
            Text(text).foregroundStyle(.secondary)
        }
    }
}

/// Where Resonator runs: on this phone with a key of its own, on this
/// phone as one more device of the person, or on a server.
private struct Chooser: View {
    let host: NodeHost
    let choice: NodeHost.Choice
    @State private var server = ""
    @State private var code = ""
    @State private var phrase = ""
    @State private var revokeOld = true
    @State private var scanning = false
    @FocusState private var fieldFocused: Bool

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    Text("You can change this later in Settings.").foregroundStyle(.secondary)
                }
                Section {
                    Text("Resonator runs inside the app, with no account to make. This phone makes its own key, and that key is your address. Messages arrive when this phone is reachable; a silent push wakes it.")
                        .foregroundStyle(.secondary)
                    Button("Start on this phone") { host.useDevice() }
                        .disabled(choice.checking)
                } header: {
                    Text("Start on this phone")
                }
                Section {
                    Text("This phone becomes one more of your devices. On a device you already use, open Settings and choose \"Pair a device\". Then scan its QR code, or type the code or paste the link it shows.")
                        .foregroundStyle(.secondary)
                    Button("Scan the QR code") { scanning = true }
                        .disabled(choice.checking)
                    TextField("Pairing code or link", text: $code)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                        .submitLabel(.go)
                        .onSubmit { join() }
                        .disabled(choice.checking)
                    Button("Join") { join() }
                        .disabled(choice.checking || code.trimmingCharacters(in: .whitespaces).isEmpty)
                    DisclosureGroup("Use my recovery phrase") {
                        Text("Lost your devices? Enter your 24-word recovery phrase: this phone becomes yours again and fetches your waves back from the people you share them with.")
                            .foregroundStyle(.secondary)
                        TextEditor(text: $phrase)
                            .frame(minHeight: 88)
                            .accessibilityLabel("Recovery phrase")
                            .textInputAutocapitalization(.never)
                            .autocorrectionDisabled()
                            .disabled(choice.checking)
                        Toggle("Revoke all my other devices (they were lost or stolen)", isOn: $revokeOld)
                        Button("Recover") { recover() }
                            .disabled(choice.checking || phrase.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                    }
                    if let error = choice.joinError {
                        Text(error).foregroundStyle(.red)
                    }
                } header: {
                    Text("Join my other device")
                }
                Section {
                    Text("Sign in to an account on a server, or make one.").foregroundStyle(.secondary)
                    TextField("rsntr.net", text: $server)
                        .accessibilityLabel("Server address")
                        .keyboardType(.URL)
                        .textContentType(.URL)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                        .submitLabel(.go)
                        .focused($fieldFocused)
                        .onSubmit { submit(register: false) }
                        .disabled(choice.checking)
                    if choice.checking {
                        HStack(spacing: 8) {
                            ProgressView()
                            Text("Checking the server…").foregroundStyle(.secondary)
                        }
                    } else if let error = choice.error {
                        Text(error).foregroundStyle(.red)
                    }
                    Button("Sign in") { submit(register: false) }
                        .disabled(choice.checking)
                    Button("Register") { submit(register: true) }
                        .disabled(choice.checking)
                    if !choice.recent.isEmpty {
                        Menu("Servers used before") {
                            ForEach(choice.recent, id: \.self) { recent in
                                Button(recent) { server = recent }
                            }
                        }
                        .disabled(choice.checking)
                    }
                } header: {
                    Text("Use a server")
                }
            }
            .navigationTitle("Where should Resonator run?")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                if host.canLeaveChoice {
                    ToolbarItem(placement: .cancellationAction) {
                        Button("Cancel") { host.leaveChoice() }
                    }
                }
            }
        }
        .onAppear { server = choice.server }
        .sheet(isPresented: $scanning) {
            QRScannerSheet { link in
                scanning = false
                if let link { host.join(link) }
            }
        }
    }

    private func join() {
        let text = code
        code = ""
        host.join(text)
    }

    private func recover() {
        // The phrase does not stay on the screen.
        let words = phrase
        phrase = ""
        host.recover(words, revokeOld: revokeOld)
    }

    private func submit(register: Bool) {
        fieldFocused = false
        host.useServer(server, register: register)
    }
}
