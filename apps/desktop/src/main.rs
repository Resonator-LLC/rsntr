//! The Resonator app for macOS, Windows and Linux: a window on a node that
//! runs inside the app (crates/resonator-ffi, as on phones), or, in client
//! mode, on the web client of a server elsewhere (such as rsntr.net). The
//! start page (`start/index.html`) asks which on the first start; the
//! choice is kept in `app.json`. The client's pages stay in the window;
//! other links open in the browser.

// No console window next to the app on Windows.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use resonator_ffi::{NodeConfig, ResonatorNode};
use serde::{Deserialize, Serialize};
use tauri::{
    AppHandle, Manager, RunEvent, State, Url, WebviewUrl, WebviewWindow, WebviewWindowBuilder,
};
use tauri_plugin_opener::OpenerExt;

/// The iroh relay the node keeps a home on: the official one, unless the
/// build sets `RESONATOR_IROH_RELAY` (empty: iroh's public relays).
const IROH_RELAY: &str = match option_env!("RESONATOR_IROH_RELAY") {
    Some(relay) => relay,
    None => "https://rly.rsntr.net",
};

/// The server offered first in the choice.
const DEFAULT_SERVER: &str = "rsntr.net";

/// How many servers the choice remembers.
const RECENT: usize = 5;

/// How long to wait for a server to answer `/session`.
const PROBE_MS: u64 = 10_000;

/// Where Resonator runs, as kept in `app.json`.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
enum Mode {
    /// Not chosen yet.
    #[default]
    Unset,
    /// The node inside the app.
    Device,
    /// A server's web client (`server`).
    Server,
}

/// The kept choice.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
struct Saved {
    #[serde(default)]
    mode: Mode,
    /// The server's origin, such as `https://rsntr.net`.
    #[serde(default)]
    server: Option<String>,
    /// Servers used before, the last first.
    #[serde(default)]
    recent: Vec<String>,
}

impl Saved {
    fn load(path: &Path) -> Saved {
        std::fs::read(path)
            .ok()
            .and_then(|bytes| serde_json::from_slice(&bytes).ok())
            .unwrap_or_default()
    }

    fn store(&self, path: &Path) -> std::io::Result<()> {
        let text = serde_json::to_vec_pretty(self).map_err(std::io::Error::other)?;
        let partial = path.with_extension("json.new");
        std::fs::write(&partial, text)?;
        std::fs::rename(partial, path)
    }

    fn use_server(&mut self, url: &str) {
        self.mode = Mode::Server;
        self.server = Some(url.to_owned());
        self.recent.retain(|other| other != url);
        self.recent.insert(0, url.to_owned());
        self.recent.truncate(RECENT);
    }

    /// The mode to start in. An app that ran a node before client mode
    /// existed keeps doing so.
    fn start_mode(&self, node_dir: &Path) -> Mode {
        match self.mode {
            Mode::Server if self.server.is_none() => Mode::Unset,
            Mode::Unset if has_files(node_dir) => Mode::Device,
            mode => mode,
        }
    }
}

fn has_files(dir: &Path) -> bool {
    std::fs::read_dir(dir).is_ok_and(|mut entries| entries.next().is_some())
}

/// What the start page shows (see `opened` in `start/index.html`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "view", rename_all = "lowercase")]
enum View {
    /// The choice, with `server` filled in.
    Choose { server: String, recent: Vec<String> },
    /// A line while the app works; it then opens the client or calls
    /// `failed(text)` on the page.
    Status { text: String },
}

/// The app's state.
struct Shell {
    /// `app.json`.
    saved_path: PathBuf,
    /// The node's directory.
    node_dir: PathBuf,
    /// The start page's URL.
    start_page: Url,
    /// The running node.
    node: Mutex<Option<Arc<ResonatorNode>>>,
    /// The server's origin while its client is shown.
    home: Mutex<Option<Url>>,
    /// Set by a `resonator:app/servers` link: the start page shows the
    /// choice next, with this server filled in.
    choosing: Mutex<Option<String>>,
}

impl Shell {
    fn saved(&self) -> Saved {
        Saved::load(&self.saved_path)
    }

    fn choose(&self, server: Option<String>) -> View {
        let saved = self.saved();
        let server = server
            .or_else(|| saved.server.as_deref().map(display_server))
            .unwrap_or_else(|| DEFAULT_SERVER.to_owned());
        View::Choose {
            server,
            recent: saved.recent.iter().map(|url| display_server(url)).collect(),
        }
    }
}

/// `https://rsntr.net` as people type it: `rsntr.net`.
fn display_server(url: &str) -> String {
    url.strip_prefix("https://").unwrap_or(url).to_owned()
}

fn main() {
    let app = tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .invoke_handler(tauri::generate_handler![
            opened, choose, use_device, use_server
        ])
        .setup(|app| {
            let handle = app.handle().clone();
            let window =
                WebviewWindowBuilder::new(app, "main", WebviewUrl::App("index.html".into()))
                    .title("Resonator")
                    .inner_size(1200.0, 820.0)
                    .min_inner_size(380.0, 480.0)
                    // Ctrl/Cmd + and - zoom the page (WCAG 1.4.4).
                    .zoom_hotkeys_enabled(true)
                    .initialization_script(user_agent_script())
                    .on_navigation(move |url| navigating(&handle, url))
                    .build()?;
            let dir = app.path().app_data_dir()?;
            std::fs::create_dir_all(&dir)?;
            app.manage(Shell {
                saved_path: dir.join("app.json"),
                node_dir: dir.join("node"),
                start_page: window.url()?,
                node: Mutex::new(None),
                home: Mutex::new(None),
                choosing: Mutex::new(None),
            });
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("the app could not start");
    app.run(|app, event| {
        if let RunEvent::Exit = event
            && let Some(node) = take_node(&app.state::<Shell>())
        {
            node.stop();
        }
    });
}

/// The client shows the app's links (`resonator:app/servers`) when the
/// user agent names the app. WebViews have no way to add to their own
/// user agent, so the pages see it added here.
fn user_agent_script() -> String {
    format!(
        "Object.defineProperty(navigator, 'userAgent', {{ value: navigator.userAgent + ' ResonatorApp/{}', configurable: true }});",
        env!("CARGO_PKG_VERSION")
    )
}

/// Whether the window may go to `url`; links that leave go elsewhere.
fn navigating(app: &AppHandle, url: &Url) -> bool {
    let Some(shell) = app.try_state::<Shell>() else {
        return stays_in_app(url, None);
    };
    if let Some(server) = servers_link(url) {
        if let Ok(mut choosing) = shell.choosing.lock() {
            *choosing = Some(server.unwrap_or_default());
        }
        if let Ok(mut home) = shell.home.lock() {
            *home = None;
        }
        let page = shell.start_page.clone();
        if let Some(window) = app.get_webview_window("main") {
            // Not from inside this callback: it runs on the event loop.
            std::thread::spawn(move || {
                let _ = window.navigate(page);
            });
        }
        return false;
    }
    let home = shell.home.lock().ok().and_then(|home| home.clone());
    if stays_in_app(url, home.as_ref()) {
        return true;
    }
    open_outside(app, url);
    false
}

/// A `resonator:app/servers` link: Some, with the server it names, if any.
fn servers_link(url: &Url) -> Option<Option<String>> {
    if url.scheme() != "resonator" || url.path() != "app/servers" {
        return None;
    }
    let server = url
        .query_pairs()
        .find(|(key, _)| key == "server")
        .map(|(_, value)| value.into_owned())
        .filter(|value| !value.is_empty());
    Some(server)
}

/// The app's own pages, the node's (on loopback) and the server's (`home`)
/// stay in the window.
fn stays_in_app(url: &Url, home: Option<&Url>) -> bool {
    match url.scheme() {
        "tauri" | "about" | "data" | "blob" => true,
        "http" | "https" => {
            matches!(
                url.host_str(),
                Some("127.0.0.1" | "localhost" | "tauri.localhost")
            ) || home.is_some_and(|home| home.origin() == url.origin())
        }
        _ => false,
    }
}

/// Opens a link in the system's browser (or mail app); only web and mail
/// links.
fn open_outside(app: &AppHandle, url: &Url) {
    if matches!(url.scheme(), "http" | "https" | "mailto") {
        let _ = app.opener().open_url(url.as_str(), None::<&str>);
    }
}

// ---- commands of the start page (Tauri refuses them to other pages) ----

/// The start page loaded: what it should show. Starts the kept choice.
#[tauri::command]
fn opened(app: AppHandle, shell: State<'_, Shell>) -> View {
    if let Some(server) = shell.choosing.lock().ok().and_then(|mut c| c.take()) {
        return shell.choose((!server.is_empty()).then_some(server));
    }
    let saved = shell.saved();
    match saved.start_mode(&shell.node_dir) {
        Mode::Unset => shell.choose(None),
        Mode::Device => start_device(app),
        Mode::Server => {
            let server = saved.server.unwrap_or_default();
            let text = format!("Connecting to {}...", display_server(&server));
            std::thread::spawn(move || connect_saved(&app, &server));
            View::Status { text }
        }
    }
}

/// "Change server" after a failure.
#[tauri::command]
fn choose(shell: State<'_, Shell>) -> View {
    shell.choose(None)
}

/// "On this computer".
#[tauri::command]
fn use_device(app: AppHandle, shell: State<'_, Shell>) -> Result<View, String> {
    let mut saved = shell.saved();
    saved.mode = Mode::Device;
    saved
        .store(&shell.saved_path)
        .map_err(|error| format!("Cannot keep the choice: {error}"))?;
    Ok(start_device(app))
}

/// "Sign in" or "Register" on a server: checks it, keeps the choice and
/// opens its client; or says what is wrong.
#[tauri::command]
async fn use_server(app: AppHandle, input: String, register: bool) -> Result<(), String> {
    let info =
        tauri::async_runtime::spawn_blocking(move || resonator_ffi::probe_server(input, PROBE_MS))
            .await
            .map_err(|error| error.to_string())?
            .map_err(|error| error.to_string())?;
    let shell = app.state::<Shell>();
    let mut saved = shell.saved();
    saved.use_server(&info.url);
    saved
        .store(&shell.saved_path)
        .map_err(|error| format!("Cannot keep the choice: {error}"))?;
    open_server(&app, &info.url, register)
}

// ---- starting ----

fn start_device(app: AppHandle) -> View {
    std::thread::spawn(move || {
        let shell = app.state::<Shell>();
        match node(&shell).and_then(|node| node.signed_in_url().ok_or_else(no_address)) {
            Ok(url) => navigate(&app, &url, None),
            Err(error) => failed(&app, &error),
        }
    });
    View::Status {
        text: "Starting Resonator...".into(),
    }
}

fn no_address() -> String {
    "The node gave no address to open.".into()
}

/// The running node, or a new one (it blocks until it serves).
fn node(shell: &Shell) -> Result<Arc<ResonatorNode>, String> {
    let mut slot = shell.node.lock().map_err(|e| e.to_string())?;
    if let Some(node) = slot.as_ref().filter(|node| node.is_running()) {
        return Ok(node.clone());
    }
    std::fs::create_dir_all(&shell.node_dir)
        .map_err(|error| format!("cannot create {}: {error}", shell.node_dir.display()))?;
    let node = ResonatorNode::start(NodeConfig {
        data_dir: shell.node_dir.to_string_lossy().into_owned(),
        account: None,
        device_name: Some(gethostname::gethostname().to_string_lossy().into_owned()),
        allow_remote: false,
        extra_toml: extra_toml(),
    })
    .map_err(|error| format!("The node did not start: {error}"))?;
    *slot = Some(node.clone());
    Ok(node)
}

fn take_node(shell: &Shell) -> Option<Arc<ResonatorNode>> {
    shell.node.lock().ok().and_then(|mut node| node.take())
}

/// The kept server: checks that it answers, then opens its client.
fn connect_saved(app: &AppHandle, server: &str) {
    match resonator_ffi::probe_server(server.to_owned(), PROBE_MS) {
        Ok(info) => {
            if let Err(error) = open_server(app, &info.url, false) {
                failed(app, &error);
            }
        }
        Err(error) => failed(
            app,
            &format!("Cannot open {}: {error}.", display_server(server)),
        ),
    }
}

/// Opens a server's client (its registration with `register`); the node,
/// if one runs, stops: one at a time.
fn open_server(app: &AppHandle, origin: &str, register: bool) -> Result<(), String> {
    let home = Url::parse(origin).map_err(|error| error.to_string())?;
    let shell = app.state::<Shell>();
    if let Some(node) = take_node(&shell) {
        std::thread::spawn(move || node.stop());
    }
    let page = if register {
        format!("{origin}/?auth=register")
    } else {
        format!("{origin}/")
    };
    navigate(app, &page, Some(home));
    Ok(())
}

/// Opens `url` in the window; `home` is the server's origin, if any.
fn navigate(app: &AppHandle, url: &str, home: Option<Url>) {
    let shell = app.state::<Shell>();
    if let Ok(mut slot) = shell.home.lock() {
        *slot = home;
    }
    let result = Url::parse(url)
        .map_err(|error| error.to_string())
        .and_then(|url| {
            app.get_webview_window("main")
                .ok_or_else(|| "no window".to_owned())?
                .navigate(url)
                .map_err(|error| error.to_string())
        });
    if let Err(error) = result {
        failed(app, &format!("Cannot open the page: {error}"));
    }
}

/// Shows a failure on the start page, with "Try again" and "Change
/// server".
fn failed(app: &AppHandle, text: &str) {
    if let Some(window) = app.get_webview_window("main") {
        show_failure(&window, text);
    }
}

fn show_failure(window: &WebviewWindow, text: &str) {
    let text = serde_json::to_string(text).unwrap_or_default();
    let _ = window.eval(format!("window.failed && window.failed({text});"));
}

/// Settings laid over the device defaults.
fn extra_toml() -> Option<String> {
    let relay = IROH_RELAY.trim();
    (!relay.is_empty() && !relay.contains('"'))
        .then(|| format!("[federation]\nrelay = \"{relay}\"\n"))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn url(text: &str) -> Url {
        Url::parse(text).unwrap()
    }

    #[test]
    fn only_the_apps_and_the_nodes_pages_stay_in_the_window() {
        for url in [
            "tauri://localhost/index.html",
            "http://tauri.localhost/index.html",
            "http://127.0.0.1:53211/?token=x",
            "about:blank",
        ] {
            assert!(stays_in_app(&Url::parse(url).unwrap(), None), "{url}");
        }
        for url in [
            "https://rsntr.net/",
            "https://example.com/127.0.0.1",
            "mailto:me@rsntr.net",
            "file:///etc/passwd",
            "resonator:app/servers",
        ] {
            assert!(!stays_in_app(&Url::parse(url).unwrap(), None), "{url}");
        }
    }

    #[test]
    fn a_servers_pages_stay_in_the_window_while_it_is_shown() {
        let home = url("https://rsntr.net");
        assert!(stays_in_app(&url("https://rsntr.net/#wave"), Some(&home)));
        assert!(stays_in_app(
            &url("https://rsntr.net/attachment/x"),
            Some(&home)
        ));
        assert!(stays_in_app(&url("http://127.0.0.1:1/"), Some(&home)));
        assert!(!stays_in_app(&url("http://rsntr.net/"), Some(&home)));
        assert!(!stays_in_app(
            &url("https://rsntr.net.evil.com/"),
            Some(&home)
        ));
        assert!(!stays_in_app(
            &url("https://resonator.network/"),
            Some(&home)
        ));
    }

    #[test]
    fn servers_links() {
        assert_eq!(servers_link(&url("resonator:app/servers")), Some(None));
        assert_eq!(
            servers_link(&url("resonator:app/servers?server=resonator.network")),
            Some(Some("resonator.network".into()))
        );
        assert_eq!(
            servers_link(&url("resonator:app/servers?server=")),
            Some(None)
        );
        assert_eq!(servers_link(&url("resonator:contact/ada@rsntr.net")), None);
        assert_eq!(servers_link(&url("https://rsntr.net/app/servers")), None);
    }

    #[test]
    fn the_choice_is_kept() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("app.json");
        assert_eq!(Saved::load(&path), Saved::default());
        let mut saved = Saved::default();
        for server in [
            "https://a.example",
            "https://rsntr.net",
            "https://a.example",
        ] {
            saved.use_server(server);
        }
        saved.store(&path).unwrap();
        let loaded = Saved::load(&path);
        assert_eq!(loaded.mode, Mode::Server);
        assert_eq!(loaded.server.as_deref(), Some("https://a.example"));
        assert_eq!(loaded.recent, ["https://a.example", "https://rsntr.net"]);
        for n in 0..10 {
            saved.use_server(&format!("https://{n}.example"));
        }
        assert_eq!(saved.recent.len(), RECENT);
        std::fs::write(&path, "not json").unwrap();
        assert_eq!(Saved::load(&path), Saved::default());
    }

    #[test]
    fn an_app_with_a_node_keeps_it() {
        let dir = tempfile::tempdir().unwrap();
        let node = dir.path().join("node");
        let unset = Saved::default();
        assert_eq!(unset.start_mode(&node), Mode::Unset);
        std::fs::create_dir_all(&node).unwrap();
        assert_eq!(unset.start_mode(&node), Mode::Unset);
        std::fs::write(node.join("resonator.db"), "").unwrap();
        assert_eq!(unset.start_mode(&node), Mode::Device);
        let mut server = Saved::default();
        server.use_server("https://rsntr.net");
        assert_eq!(server.start_mode(&node), Mode::Server);
        server.server = None;
        assert_eq!(server.start_mode(&node), Mode::Unset);
    }

    #[test]
    fn the_relay_is_a_federation_setting() {
        assert_eq!(
            extra_toml().as_deref(),
            Some("[federation]\nrelay = \"https://rly.rsntr.net\"\n")
        );
    }
}
