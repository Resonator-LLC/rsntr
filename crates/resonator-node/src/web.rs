//! The embedded web client: `client/dist`, staged by `build.rs`.

use axum::Router;
use axum::extract::Path;
use axum::http::{HeaderValue, StatusCode, header};
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use resonator_server::http::AppState;
use rust_embed::RustEmbed;

#[derive(RustEmbed)]
#[folder = "$OUT_DIR/client"]
struct Client;

/// Vite gives everything under `assets/` a content hash in its name.
const IMMUTABLE: &str = "public, max-age=31536000, immutable";
/// The page itself must be revalidated so a new build is picked up. The
/// service worker too: a browser must see a new one at once.
const REVALIDATE: &str = "no-cache";

/// What `Cache-Control` a file of the client gets.
fn cache_control(path: &str) -> &'static str {
    if path.starts_with("assets/") {
        IMMUTABLE
    } else {
        REVALIDATE
    }
}

fn content_type(path: &str) -> &'static str {
    match path.rsplit('.').next().unwrap_or_default() {
        "html" => "text/html; charset=utf-8",
        "js" | "mjs" => "text/javascript; charset=utf-8",
        "css" => "text/css; charset=utf-8",
        "svg" => "image/svg+xml",
        "json" | "map" => "application/json",
        "webmanifest" => "application/manifest+json",
        "png" => "image/png",
        "ico" => "image/x-icon",
        "woff2" => "font/woff2",
        "txt" => "text/plain; charset=utf-8",
        _ => "application/octet-stream",
    }
}

fn file(path: &str) -> Response {
    let cache = cache_control(path);
    match Client::get(path) {
        Some(file) => (
            [
                (
                    header::CONTENT_TYPE,
                    HeaderValue::from_static(content_type(path)),
                ),
                (header::CACHE_CONTROL, HeaderValue::from_static(cache)),
            ],
            file.data,
        )
            .into_response(),
        None => StatusCode::NOT_FOUND.into_response(),
    }
}

async fn index() -> Response {
    file("index.html")
}

async fn asset(Path(path): Path<String>) -> Response {
    file(&format!("assets/{path}"))
}

async fn favicon() -> Response {
    file("favicon.svg")
}

/// The web app manifest, for installing the client as an app.
async fn manifest() -> Response {
    file("manifest.webmanifest")
}

/// The service worker of the installed web app (`client/src/platform/sw`).
/// It is served from the root so that its scope is the whole client. Its
/// name has no hash, so it is never cached as immutable.
const SERVICE_WORKER: &str = "sw.js";

async fn service_worker() -> Response {
    file(SERVICE_WORKER)
}

/// The client build this server serves: the file name of the script
/// `index.html` loads (`index-<hash>.js`), which changes with every build.
fn client_build() -> &'static str {
    static BUILD: std::sync::OnceLock<String> = std::sync::OnceLock::new();
    BUILD.get_or_init(|| {
        Client::get("index.html")
            .and_then(|file| build_of(&String::from_utf8_lossy(&file.data)))
            .unwrap_or_default()
    })
}

/// The name of the first `/assets/….js` script in a page.
fn build_of(html: &str) -> Option<String> {
    html.split("/assets/").skip(1).find_map(|rest| {
        let name = &rest[..rest.find(['"', '\''])?];
        (name.ends_with(".js") && !name.contains(['/', ' '])).then(|| name.to_owned())
    })
}

/// `{"client": "<build>"}`: an open page compares it with the build it
/// runs and offers to reload when they differ.
async fn version() -> Response {
    // `build_of` admits no quote, slash or space, and Vite's names are
    // `[A-Za-z0-9_.-]`: nothing to escape.
    (
        [
            (header::CACHE_CONTROL, HeaderValue::from_static("no-store")),
            (
                header::CONTENT_TYPE,
                HeaderValue::from_static("application/json"),
            ),
        ],
        format!(r#"{{"client":"{}"}}"#, client_build().replace('\\', "")),
    )
        .into_response()
}

/// The planner was a web app of its own under `/planator/`, and the info
/// lines it wrote into waves link to `/planator/#wave=<id>`. A fragment
/// never reaches the server, so no redirect of the server can keep those
/// links working. The client build has a small page for that address
/// (`client/planator/index.html`): its script reads the fragment and goes
/// to the same item in the client.
const PLANATOR_PAGE: &str = "planator/index.html";
/// The old app registered a service worker at this address, which answers
/// `/planator/` from its cache. The build has a worker in its place that
/// removes itself, so that browsers which had the old app reach the page.
const PLANATOR_WORKER: &str = "planator/service-worker.js";

/// The embedded file for a path under `/planator/`. `None` for all else,
/// which is then not found: the old robot's `/planator/api/*` is not kept.
fn planator_file(rest: &str) -> Option<&'static str> {
    match rest {
        "" | "index.html" => Some(PLANATOR_PAGE),
        "service-worker.js" => Some(PLANATOR_WORKER),
        _ => None,
    }
}

async fn planator(Path(rest): Path<String>) -> Response {
    match planator_file(&rest) {
        Some(path) => file(path),
        None => StatusCode::NOT_FOUND.into_response(),
    }
}

async fn planator_page() -> Response {
    file(PLANATOR_PAGE)
}

/// `/planator` without the slash: browsers keep the fragment across a
/// redirect, so the page still sees `#wave=<id>`.
async fn planator_slash() -> Response {
    axum::response::Redirect::permanent("/planator/").into_response()
}

/// The app icons of the manifest and of iOS's home screen.
const ICONS: [&str; 3] = ["icon-180.png", "icon-192.png", "icon-512.png"];

/// `/`, `/assets/*`, `/favicon.svg`, `/manifest.webmanifest`, `/sw.js`,
/// the `/icon-<size>.png` app icons, and the page at `/planator/` that
/// sends old planner links on.
pub fn routes() -> Router<AppState> {
    routes_for()
}

fn routes_for<S: Clone + Send + Sync + 'static>() -> Router<S> {
    let mut router = Router::new()
        .route("/", get(index))
        .route("/assets/{*path}", get(asset))
        .route("/favicon.svg", get(favicon))
        .route("/manifest.webmanifest", get(manifest))
        .route(&format!("/{SERVICE_WORKER}"), get(service_worker))
        .route("/version", get(version))
        .route("/planator", get(planator_slash))
        .route("/planator/", get(planator_page))
        .route("/planator/{*rest}", get(planator));
    for icon in ICONS {
        router = router.route(&format!("/{icon}"), get(move || async move { file(icon) }));
    }
    router
}

#[cfg(test)]
mod tests {
    use axum::body::Body;
    use axum::http::{Request, StatusCode, header};
    use tower::ServiceExt;

    use super::{
        Client, IMMUTABLE, PLANATOR_PAGE, PLANATOR_WORKER, REVALIDATE, SERVICE_WORKER, build_of,
        cache_control, content_type, planator_file, routes_for,
    };

    async fn get(path: &str) -> axum::response::Response {
        routes_for::<()>()
            .oneshot(Request::get(path).body(Body::empty()).unwrap())
            .await
            .unwrap()
    }

    #[test]
    fn only_the_page_and_the_worker_live_under_the_old_planner_address() {
        assert_eq!(planator_file(""), Some(PLANATOR_PAGE));
        assert_eq!(planator_file("index.html"), Some(PLANATOR_PAGE));
        assert_eq!(planator_file("service-worker.js"), Some(PLANATOR_WORKER));
        // The old robot's API and the old app's files are gone.
        for rest in [
            "api/push/key",
            "api/calendar/abc.ics",
            "api/inbox/abc",
            "_app/immutable/x.js",
            "../index.html",
            "index.html/",
        ] {
            assert_eq!(planator_file(rest), None, "{rest}");
        }
        assert_eq!(content_type(PLANATOR_PAGE), "text/html; charset=utf-8");
        assert_eq!(
            content_type(PLANATOR_WORKER),
            "text/javascript; charset=utf-8"
        );
        // Neither has a hash in its name.
        assert_eq!(cache_control(PLANATOR_PAGE), REVALIDATE);
        assert_eq!(cache_control(PLANATOR_WORKER), REVALIDATE);
    }

    #[tokio::test]
    async fn the_old_planner_address_serves_the_page_of_the_build() {
        // A build without the client (the placeholder) has no such page.
        let built = Client::get(PLANATOR_PAGE).is_some();
        let expected = if built {
            StatusCode::OK
        } else {
            StatusCode::NOT_FOUND
        };
        for path in ["/planator/", "/planator/index.html"] {
            let response = get(path).await;
            assert_eq!(response.status(), expected, "{path}");
            if built {
                assert_eq!(
                    response.headers()[header::CONTENT_TYPE],
                    "text/html; charset=utf-8"
                );
                assert_eq!(response.headers()[header::CACHE_CONTROL], REVALIDATE);
            }
        }
        assert_eq!(
            get("/planator/service-worker.js").await.status(),
            if Client::get(PLANATOR_WORKER).is_some() {
                StatusCode::OK
            } else {
                StatusCode::NOT_FOUND
            }
        );
        // Without the slash: on to the page, and the browser keeps `#wave=`.
        let response = get("/planator").await;
        assert_eq!(response.status(), StatusCode::PERMANENT_REDIRECT);
        assert_eq!(response.headers()[header::LOCATION], "/planator/");
        // The old robot's API is not kept, whatever the build.
        for path in [
            "/planator/api/push/key",
            "/planator/api/calendar/abc.ics",
            "/planator/api/inbox/abc",
            "/planator/api/",
        ] {
            assert_eq!(get(path).await.status(), StatusCode::NOT_FOUND, "{path}");
        }
        let post = routes_for::<()>()
            .oneshot(
                Request::post("/planator/api/inbox/abc")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert!(post.status().is_client_error());
    }

    #[test]
    fn the_service_worker_is_a_script_that_is_revalidated() {
        assert_eq!(
            content_type(SERVICE_WORKER),
            "text/javascript; charset=utf-8"
        );
        assert_eq!(cache_control(SERVICE_WORKER), REVALIDATE);
        assert_eq!(cache_control("index.html"), REVALIDATE);
        assert_eq!(cache_control("assets/index-B3h3E6m_.js"), IMMUTABLE);
    }

    #[test]
    fn the_build_is_the_name_of_the_page_script() {
        let page = r#"<link rel="stylesheet" href="/assets/index-Ab1.css">
<script type="module" crossorigin src="/assets/index-B3h3E6m_.js"></script>"#;
        assert_eq!(build_of(page).as_deref(), Some("index-B3h3E6m_.js"));
        assert_eq!(build_of("<p>no script</p>"), None);
    }
}
