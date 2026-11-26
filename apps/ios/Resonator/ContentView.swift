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

/// Where Resonator runs: on this phone (a node in the app) or on a server.
private struct Chooser: View {
    let host: NodeHost
    let choice: NodeHost.Choice
    @State private var server = ""
    @FocusState private var fieldFocused: Bool

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    Text("You can change this later in Settings.").foregroundStyle(.secondary)
                }
                Section {
                    Text("Resonator runs inside the app. No account to make; your waves stay here and sync with your other devices.")
                        .foregroundStyle(.secondary)
                    Button("Use this phone") { host.useDevice() }
                        .disabled(choice.checking)
                } header: {
                    Text("On this phone")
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
                    Text("On a server")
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
    }

    private func submit(register: Bool) {
        fieldFocused = false
        host.useServer(server, register: register)
    }
}
