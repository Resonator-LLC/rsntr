//! The Resonator app for macOS, Windows and Linux: a window on a node that
//! runs inside the app (crates/resonator-ffi, as on phones), or, in client
//! mode, on the web client of a server elsewhere (such as rsntr.net). The
//! start page (`start/index.html`) asks which on the first start; the
//! choice is kept in `app.json`. The client's pages stay in the window;
//! other links open in the browser.

// No console window next to the app on Windows.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::collections::{HashSet, VecDeque};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use resonator_ffi::{NodeConfig, ResonatorNode};
use serde::{Deserialize, Serialize};
use tauri::ipc::CapabilityBuilder;
use tauri::{
    AppHandle, Manager, RunEvent, State, Url, Webview, WebviewUrl, WebviewWindow,
    WebviewWindowBuilder,
};
use tauri_plugin_notification::NotificationExt;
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

/// Notifications shown at most per minute.
const NOTIFICATIONS_PER_MINUTE: usize = 10;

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
    /// When the latest notifications were shown, and the last id.
    notified: Mutex<(VecDeque<Instant>, i32)>,
    /// The servers whose clients may show notifications.
    granted: Mutex<HashSet<String>>,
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
        .plugin(tauri_plugin_notification::init())
        .invoke_handler(tauri::generate_handler![
            opened, choose, use_device, use_server, notify
        ])
        .setup(|app| {
            let handle = app.handle().clone();
            let window =
                WebviewWindowBuilder::new(app, "main", WebviewUrl::App("index.html".into()))
                    .title("Resonator")
                    .inner_size(1200.0, 820.0)
                    .min_inner_size(380.0, 480.0)
                    // Let the page receive file drops. Tauri intercepts them on Windows.
                    .disable_drag_drop_handler()
                    // Ctrl/Cmd + and - zoom the page (WCAG 1.4.4).
                    .zoom_hotkeys_enabled(true)
                    .initialization_script(user_agent_script())
                    .initialization_script(NOTIFICATION_SCRIPT)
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
                notified: Mutex::new((VecDeque::new(), 0)),
                granted: Mutex::new(HashSet::new()),
            });
            let handle = app.handle().clone();
            app.notification().on_action(move |performed| {
                if performed.action_id() == "tap" {
                    clicked(&handle, performed.notification().map(|n| n.id()));
                }
            })?;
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

/// The client's notifications (the browser's `Notification`) as the
/// system's: WKWebView has none, and the others' would ask in their own
/// way. Only on the client's pages (the node's and the server's); the app
/// allows the `notify` command only there (see `capabilities/`).
const NOTIFICATION_SCRIPT: &str = r#"(() => {
  if (!/^https?:$/.test(location.protocol) || location.hostname === "tauri.localhost") return;
  const shown = new Map();
  class AppNotification {
    static get permission() { return "granted"; }
    static requestPermission(callback) {
      if (typeof callback === "function") callback("granted");
      return Promise.resolve("granted");
    }
    constructor(title, options) {
      this.title = String(title);
      this.body = options && options.body ? String(options.body) : "";
      this.tag = options && options.tag ? String(options.tag) : "";
      this.onclick = null;
      this.id = null;
      const internals = window.__TAURI_INTERNALS__;
      if (!internals) return;
      internals.invoke("notify", { title: this.title, body: this.body }).then((id) => {
        this.id = id;
        shown.set(id, this);
        if (shown.size > 100) shown.delete(shown.keys().next().value);
      }, () => {});
    }
    close() { if (this.id !== null) shown.delete(this.id); }
  }
  Object.defineProperty(window, "Notification", { value: AppNotification, configurable: true, writable: true });
  window.__resonatorNotificationClicked = (id) => {
    const notification = shown.get(id);
    if (notification && typeof notification.onclick === "function") notification.onclick(new Event("click"));
  };
})();"#;

/// A click on a notification: the window comes forward, and the page that
/// showed it hears of it (its `onclick`).
fn clicked(app: &AppHandle, id: Option<i32>) {
    let Some(window) = app.get_webview_window("main") else {
        return;
    };
    let _ = window.unminimize();
    let _ = window.show();
    let _ = window.set_focus();
    if let Some(id) = id {
        let _ = window.eval(format!(
            "window.__resonatorNotificationClicked && window.__resonatorNotificationClicked({id});"
        ));
    }
}

/// Whether the page at `url` may show notifications: the node's client (on
/// loopback) or the shown server's (`home`), not the start page.
fn may_notify(url: &Url, home: Option<&Url>) -> bool {
    matches!(url.scheme(), "http" | "https")
        && (matches!(url.host_str(), Some("127.0.0.1" | "localhost"))
            || home.is_some_and(|home| home.origin() == url.origin()))
}

/// Whether one more notification may be shown at `now`, given when the
/// latest were; if so, it is counted.
fn within_limit(shown: &mut VecDeque<Instant>, now: Instant) -> bool {
    while shown
        .front()
        .is_some_and(|at| now.duration_since(*at) >= Duration::from_secs(60))
    {
        shown.pop_front();
    }
    if shown.len() >= NOTIFICATIONS_PER_MINUTE {
        return false;
    }
    shown.push_back(now);
    true
}

/// `text` cut to `max` characters.
fn cut(text: &str, max: usize) -> String {
    match text.char_indices().nth(max) {
        Some((at, _)) => format!("{}...", &text[..at]),
        None => text.to_owned(),
    }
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

// ---- the client's command (capabilities/node.json, open_server) ----

/// Shows a notification for the client (`NOTIFICATION_SCRIPT`); returns
/// its id, which a click reports back.
#[tauri::command]
fn notify(
    app: AppHandle,
    webview: Webview,
    shell: State<'_, Shell>,
    title: String,
    body: String,
) -> Result<i32, String> {
    let url = webview.url().map_err(|error| error.to_string())?;
    let home = shell.home.lock().ok().and_then(|home| home.clone());
    if !may_notify(&url, home.as_ref()) {
        return Err("not from this page".into());
    }
    let id = {
        let mut notified = shell.notified.lock().map_err(|e| e.to_string())?;
        if !within_limit(&mut notified.0, Instant::now()) {
            return Err("too many notifications".into());
        }
        notified.1 = notified.1.wrapping_add(1).max(1);
        notified.1
    };
    app.notification()
        .builder()
        .id(id)
        .title(cut(title.trim(), 200))
        .body(cut(body.trim(), 1000))
        .show()
        .map_err(|error| error.to_string())?;
    Ok(id)
}

// ---- commands of the start page (capabilities/start.json) ----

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
    allow_notifications(app, &shell, &home);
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

/// Lets the server's client call `notify` (as `capabilities/node.json` lets
/// the node's).
fn allow_notifications(app: &AppHandle, shell: &Shell, home: &Url) {
    let origin = home.origin().ascii_serialization();
    let Ok(mut granted) = shell.granted.lock() else {
        return;
    };
    if !granted.insert(origin.clone()) {
        return;
    }
    let capability = CapabilityBuilder::new(format!("server-{}", granted.len()))
        .local(false)
        .remote(remote_pattern(home))
        .window("main")
        .permission("allow-notify");
    // Tauri panics on a pattern it cannot read: the server still opens,
    // only without notifications.
    let added = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        app.add_capability(capability)
    }));
    if !matches!(added, Ok(Ok(()))) {
        eprintln!("notifications of {origin} not allowed");
    }
}

/// The URL pattern of the pages of `home`'s origin: what the pattern
/// syntax reads specially (the colons of an IPv6 address) escaped.
fn remote_pattern(home: &Url) -> String {
    let host: String = home
        .host_str()
        .unwrap_or_default()
        .chars()
        .flat_map(|c| {
            let special = matches!(c, ':' | '*' | '(' | ')' | '{' | '}' | '?' | '+' | '\\');
            special.then_some('\\').into_iter().chain([c])
        })
        .collect();
    let port = home
        .port()
        .map(|port| format!(":{port}"))
        .unwrap_or_default();
    format!("{}://{host}{port}/*", home.scheme())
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
    fn only_the_clients_pages_notify() {
        let home = url("https://rsntr.net");
        assert!(may_notify(&url("http://127.0.0.1:53211/"), None));
        assert!(may_notify(&url("https://rsntr.net/#w"), Some(&home)));
        for page in [
            "tauri://localhost/index.html",
            "http://tauri.localhost/index.html",
            "https://rsntr.net/",
            "about:blank",
        ] {
            assert!(!may_notify(&url(page), None), "{page}");
        }
        assert!(!may_notify(&url("https://evil.example/"), Some(&home)));
        assert!(!may_notify(&url("http://tauri.localhost/"), Some(&home)));
    }

    #[test]
    fn remote_patterns() {
        assert_eq!(
            remote_pattern(&url("https://rsntr.net")),
            "https://rsntr.net/*"
        );
        assert_eq!(
            remote_pattern(&url("http://127.0.0.1:8080")),
            "http://127.0.0.1:8080/*"
        );
        assert_eq!(
            remote_pattern(&url("http://[::1]:18765")),
            r"http://[\:\:1]:18765/*"
        );
    }

    #[test]
    fn notifications_are_limited_per_minute() {
        let mut shown = VecDeque::new();
        let start = Instant::now();
        for _ in 0..NOTIFICATIONS_PER_MINUTE {
            assert!(within_limit(&mut shown, start));
        }
        assert!(!within_limit(&mut shown, start + Duration::from_secs(30)));
        assert!(within_limit(&mut shown, start + Duration::from_secs(60)));
        assert_eq!(cut("abcdef", 3), "abc...");
        assert_eq!(cut("abc", 3), "abc");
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
