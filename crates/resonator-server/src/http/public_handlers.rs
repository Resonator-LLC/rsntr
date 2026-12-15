//! Public waves (see `docs/public-waves.md`); the routes exist only
//! while `[public_waves] enabled` is on.
//!
//! For participants, signed in:
//! - `GET /waves/public?wave=<id>`: `{"mode": "off"|"link"|"indexed",
//!   "path": "/p/<domain>/<id>", "indexing": <whether "indexed" can be
//!   chosen here>}`.
//! - `POST /waves/public` `{"wave", "mode"}`: changes it; the same answer.
//!
//! For anyone, without a session, 404 unless the wave is public here:
//! - `GET /p/<domain>/<id>`: the page; `GET /p/<domain>/<id>.md`: the
//!   same as Markdown.
//! - `GET /p/<domain>/<id>/v`: what changes when the page would.
//! - `GET /p/<domain>/<id>/a/<n>`, `/t/<n>`: the n-th file shown in the
//!   wave, and its thumbnail.
//! - `GET /robots.txt`, and with `indexing` on `GET /sitemap.xml` and
//!   `GET /llms.txt`: the waves offered to search engines and language
//!   models.
//!
//! A page never holds an address: see [`crate::public_waves::render`].

use std::collections::HashMap;

use axum::Router;
use axum::extract::{Path, Query, State};
use axum::http::header::{self, HeaderMap, HeaderName, HeaderValue};
use axum::http::{Method, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use resonator_model::conversation::Conversation;
use resonator_model::id::WaveId;
use serde_json::json;

use super::{
    AppState, Context, RequestContext, attachment_handlers, calendar_handlers, failure, header_str,
    internal_error, json, secret_address,
};
use crate::attachment::mime::served_content_type;
use crate::files;
use crate::public_waves::render::{self, Shown, ShownFile};
use crate::public_waves::{Mode, PublicError, PublicSnapshot, PublicWaves, public_path, root_name};

/// Requests for public pages and their files one client address may
/// make in ten minutes. A page asks for its version four times a minute
/// and may show many pictures.
pub(super) const REQUESTS_PER_TEN_MINUTES: u32 = 3000;

/// Waves listed in the sitemap, and in `llms.txt`, at most.
const SITEMAP_WAVES: usize = 50_000;
const LLMS_WAVES: usize = 500;

/// The policy of a public page: its own stylesheet, script and media,
/// and nothing else.
const PAGE_POLICY: &str = "default-src 'none'; img-src 'self'; media-src 'self'; style-src 'self'; \
     script-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; \
     frame-ancestors 'none'";

const PAGE_CSS: &str = include_str!("../public_waves/page.css");
const PAGE_JS: &str = include_str!("../public_waves/page.js");

/// The routes; merged into the server's only when public waves are on.
pub(super) fn routes() -> Router<AppState> {
    Router::new()
        .route("/waves/public", get(status).post(change))
        .route("/p/page.css", get(stylesheet))
        .route("/p/page.js", get(script))
        .route("/p/{domain}/{wave}", get(page))
        .route("/p/{domain}/{wave}/v", get(version))
        .route("/p/{domain}/{wave}/a/{n}", get(file))
        .route("/p/{domain}/{wave}/t/{n}", get(thumbnail))
        .route("/robots.txt", get(robots))
        .route("/sitemap.xml", get(sitemap))
        .route("/llms.txt", get(llms))
}

fn not_found() -> Response {
    StatusCode::NOT_FOUND.into_response()
}

fn service(state: &AppState) -> Result<&PublicWaves, Response> {
    state.public_waves.as_ref().ok_or_else(not_found)
}

fn refusal(error: PublicError) -> Response {
    let status = match &error {
        PublicError::NotFound => StatusCode::NOT_FOUND,
        PublicError::NotParticipant => StatusCode::FORBIDDEN,
        PublicError::NoIndexing => StatusCode::CONFLICT,
        PublicError::Failed(cause) => {
            tracing::warn!(%cause, "public waves");
            return failure(StatusCode::INTERNAL_SERVER_ERROR, "Something went wrong.");
        }
    };
    failure(status, error.to_string())
}

fn state_json(public: &PublicWaves, wave: &WaveId, mode: Mode) -> Response {
    json(
        StatusCode::OK,
        json!({
            "mode": mode.as_str(),
            "path": public_path(wave),
            "indexing": public.indexing(),
        }),
    )
}

/// `GET /waves/public?wave=<id>`.
async fn status(
    State(state): State<AppState>,
    context: Context,
    Query(params): Query<HashMap<String, String>>,
) -> Response {
    let public = match service(&state) {
        Ok(public) => public,
        Err(response) => return response,
    };
    let identity = match secret_address::signed_in(&context, false) {
        Ok(identity) => identity,
        Err(response) => return response,
    };
    let wave = params.get("wave").map(String::as_str).unwrap_or_default();
    let Ok(wave) = WaveId::deserialise(wave) else {
        return failure(StatusCode::BAD_REQUEST, "Not a valid wave id.");
    };
    let Some(name) = root_name(&wave) else {
        return failure(StatusCode::BAD_REQUEST, "Not a valid wave id.");
    };
    match state
        .frontend
        .check_access(&identity.participant, &name)
        .await
    {
        Ok(true) => {}
        Ok(false) => return failure(StatusCode::NOT_FOUND, "There is no such wave here."),
        Err(error) => return internal_error(error),
    }
    match public.mode(&wave).await {
        Ok(mode) => state_json(public, &wave, mode),
        Err(error) => refusal(error),
    }
}

#[derive(Debug, serde::Deserialize)]
struct ChangeBody {
    wave: String,
    mode: String,
}

/// `POST /waves/public`.
async fn change(
    State(state): State<AppState>,
    context: Context,
    axum::Json(body): axum::Json<ChangeBody>,
) -> Response {
    let public = match service(&state) {
        Ok(public) => public,
        Err(response) => return response,
    };
    let identity = match secret_address::signed_in(&context, true) {
        Ok(identity) => identity,
        Err(response) => return response,
    };
    let Ok(wave) = WaveId::deserialise(&body.wave) else {
        return failure(StatusCode::BAD_REQUEST, "Not a valid wave id.");
    };
    let Some(mode) = Mode::parse(&body.mode) else {
        return failure(
            StatusCode::BAD_REQUEST,
            "mode must be off, link or indexed.",
        );
    };
    let now = state.auth.clock().now_millis();
    if let Err(error) = public.set(&identity.participant, &wave, mode, now).await {
        return refusal(error);
    }
    tracing::info!(wave = %wave, mode = mode.as_str(), "public state of a wave set");
    match public.mode(&wave).await {
        Ok(mode) => state_json(public, &wave, mode),
        Err(error) => refusal(error),
    }
}

/// Counts a request of a client that is not signed in; the refusal if it
/// asks too often.
fn limited(state: &AppState, context: &RequestContext) -> Result<(), Response> {
    let now = state.auth.clock().now_millis();
    state
        .public_limiter
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .acquire(&context.client.to_string(), now)
        .map_err(secret_address::too_many)
}

/// The public wave a path names, as it is now; 404 for anything else.
async fn shown_wave(
    state: &AppState,
    context: &RequestContext,
    domain: &str,
    wave: &str,
) -> Result<(WaveId, PublicSnapshot), Response> {
    let public = service(state)?;
    limited(state, context)?;
    let wave = WaveId::of(domain, wave).map_err(|_| not_found())?;
    match public.snapshot(&wave).await {
        Ok(Some(snapshot)) => Ok((wave, snapshot)),
        Ok(None) => Err(not_found()),
        Err(error) => {
            tracing::warn!(cause = %error, "cannot read a public wave");
            Err(StatusCode::INTERNAL_SERVER_ERROR.into_response())
        }
    }
}

/// The files the page may show, in the order they are served.
async fn files_of(
    state: &AppState,
    snapshot: &PublicSnapshot,
) -> Result<Vec<files::FileEntry>, Response> {
    files::of_wavelet(&state.attachments, &snapshot.wavelet)
        .await
        .map_err(internal_error)
}

fn set(headers: &mut HeaderMap, name: HeaderName, value: &str) {
    if let Ok(value) = HeaderValue::from_str(value) {
        headers.insert(name, value);
    }
}

const X_ROBOTS_TAG: HeaderName = HeaderName::from_static("x-robots-tag");

/// `GET /p/<domain>/<id>` and `GET /p/<domain>/<id>.md`.
async fn page(
    State(state): State<AppState>,
    context: Context,
    request: HeaderMap,
    Path((domain, wave)): Path<(String, String)>,
) -> Response {
    let (wave, markdown) = match wave.strip_suffix(".md") {
        Some(wave) => (wave, true),
        None => (wave.as_str(), false),
    };
    let (wave, snapshot) = match shown_wave(&state, &context, &domain, wave).await {
        Ok(found) => found,
        Err(response) => return response,
    };
    let etag = format!(
        "\"{}{}{}\"",
        snapshot.version,
        if snapshot.row.indexed { "i" } else { "l" },
        if markdown { "m" } else { "h2" }
    );
    let mut headers = HeaderMap::new();
    set(&mut headers, header::ETAG, &etag);
    // Anyone may keep it, and asks every time whether it is current.
    set(&mut headers, header::CACHE_CONTROL, "public, no-cache");
    set(&mut headers, header::CONTENT_SECURITY_POLICY, PAGE_POLICY);
    set(&mut headers, header::X_CONTENT_TYPE_OPTIONS, "nosniff");
    if !snapshot.row.indexed {
        set(&mut headers, X_ROBOTS_TAG, "noindex, nofollow");
    }
    if header_str(&request, header::IF_NONE_MATCH).is_some_and(|value| {
        value
            .split(',')
            .any(|candidate| candidate.trim().trim_start_matches("W/") == etag)
    }) {
        return (StatusCode::NOT_MODIFIED, headers).into_response();
    }
    let Some(conversation) = Conversation::read(&snapshot.wavelet) else {
        return not_found();
    };
    let addresses = render::addresses(&conversation);
    let names = match state.profiles.show(&addresses).await {
        Ok(profiles) => profiles
            .into_iter()
            .map(|profile| (profile.address, profile.name))
            .collect(),
        Err(error) => return internal_error(error),
    };
    let files = match files_of(&state, &snapshot).await {
        Ok(files) => files,
        Err(response) => return response,
    };
    let shown = Shown {
        path: public_path(&wave),
        origin: calendar_handlers::origin(&state, &context, &request),
        site: state.config.domain.clone(),
        version: snapshot.version.clone(),
        indexed: snapshot.row.indexed,
        names,
        files: files
            .into_iter()
            .map(|file| ShownFile {
                attachment: file.id.serialise(),
                name: file.name,
                image: file.image || served_content_type(&file.mime_type).starts_with("image/"),
                video: served_content_type(&file.mime_type).starts_with("video/"),
                size: file.size,
            })
            .collect(),
        reactions: snapshot.reactions.clone(),
    };
    let (content_type, body) = if markdown {
        (
            "text/markdown; charset=utf-8",
            render::markdown(&conversation, &shown),
        )
    } else {
        (
            "text/html; charset=utf-8",
            render::html(&conversation, &shown),
        )
    };
    set(&mut headers, header::CONTENT_TYPE, content_type);
    (StatusCode::OK, headers, body).into_response()
}

/// `GET /p/<domain>/<id>/v`.
async fn version(
    State(state): State<AppState>,
    context: Context,
    Path((domain, wave)): Path<(String, String)>,
) -> Response {
    match shown_wave(&state, &context, &domain, &wave).await {
        Ok((_, snapshot)) => (
            StatusCode::OK,
            [
                (
                    header::CONTENT_TYPE,
                    HeaderValue::from_static("text/plain; charset=utf-8"),
                ),
                (header::CACHE_CONTROL, HeaderValue::from_static("no-store")),
                (X_ROBOTS_TAG, HeaderValue::from_static("noindex")),
            ],
            snapshot.version,
        )
            .into_response(),
        Err(response) => response,
    }
}

/// The metadata of the `n`-th file shown in a public wave.
async fn nth_file(
    state: &AppState,
    context: &RequestContext,
    domain: &str,
    wave: &str,
    n: &str,
) -> Result<(crate::attachment::AttachmentMetadata, bool), Response> {
    let (_, snapshot) = shown_wave(state, context, domain, wave).await?;
    let n: usize = n.parse().map_err(|_| not_found())?;
    let files = files_of(state, &snapshot).await?;
    let entry = files.get(n).ok_or_else(not_found)?;
    match state.attachments.metadata(&entry.id).await {
        Ok(Some(metadata)) => Ok((metadata, snapshot.row.indexed)),
        Ok(None) => Err(not_found()),
        Err(error) => Err(internal_error(error)),
    }
}

fn unlisted(mut response: Response, indexed: bool) -> Response {
    if !indexed {
        response
            .headers_mut()
            .insert(X_ROBOTS_TAG, HeaderValue::from_static("noindex"));
    }
    response
}

/// `GET /p/<domain>/<id>/a/<n>`.
async fn file(
    State(state): State<AppState>,
    context: Context,
    method: Method,
    request: HeaderMap,
    Path((domain, wave, n)): Path<(String, String, String)>,
) -> Response {
    match nth_file(&state, &context, &domain, &wave, &n).await {
        Ok((metadata, indexed)) => unlisted(
            attachment_handlers::serve_attachment(&state, &method, &request, &metadata).await,
            indexed,
        ),
        Err(response) => response,
    }
}

/// `GET /p/<domain>/<id>/t/<n>`.
async fn thumbnail(
    State(state): State<AppState>,
    context: Context,
    method: Method,
    request: HeaderMap,
    Path((domain, wave, n)): Path<(String, String, String)>,
) -> Response {
    match nth_file(&state, &context, &domain, &wave, &n).await {
        Ok((metadata, indexed)) => unlisted(
            attachment_handlers::serve_thumbnail(&state, &method, &request, &metadata).await,
            indexed,
        ),
        Err(response) => response,
    }
}

fn asset(content_type: &'static str, body: &'static str) -> Response {
    (
        StatusCode::OK,
        [
            (header::CONTENT_TYPE, HeaderValue::from_static(content_type)),
            (
                header::CACHE_CONTROL,
                HeaderValue::from_static("public, max-age=3600"),
            ),
            (
                header::X_CONTENT_TYPE_OPTIONS,
                HeaderValue::from_static("nosniff"),
            ),
        ],
        body,
    )
        .into_response()
}

async fn stylesheet() -> Response {
    asset("text/css; charset=utf-8", PAGE_CSS)
}

async fn script() -> Response {
    asset("text/javascript; charset=utf-8", PAGE_JS)
}

fn text(content_type: &'static str, body: String) -> Response {
    (
        StatusCode::OK,
        [
            (header::CONTENT_TYPE, HeaderValue::from_static(content_type)),
            (
                header::CACHE_CONTROL,
                HeaderValue::from_static("public, max-age=300"),
            ),
        ],
        body,
    )
        .into_response()
}

/// `GET /robots.txt`: the public pages may be read where indexing is on,
/// nothing where it is off.
async fn robots(State(state): State<AppState>, context: Context, request: HeaderMap) -> Response {
    let indexing = state
        .public_waves
        .as_ref()
        .is_some_and(PublicWaves::indexing);
    let body = if indexing {
        let origin = calendar_handlers::origin(&state, &context, &request);
        format!("User-agent: *\nAllow: /p/\nDisallow: /\n\nSitemap: {origin}/sitemap.xml\n")
    } else {
        "User-agent: *\nDisallow: /\n".to_owned()
    };
    text("text/plain; charset=utf-8", body)
}

/// The waves offered for indexing, or the 404 where there are none to
/// offer.
async fn offered(
    state: &AppState,
    context: &RequestContext,
    limit: usize,
) -> Result<Vec<crate::storage::PublicWave>, Response> {
    let public = service(state)?;
    if !public.indexing() {
        return Err(not_found());
    }
    limited(state, context)?;
    public.indexed(limit).await.map_err(|error| {
        tracing::warn!(cause = %error, "cannot list the public waves");
        StatusCode::INTERNAL_SERVER_ERROR.into_response()
    })
}

/// `GET /sitemap.xml`.
async fn sitemap(State(state): State<AppState>, context: Context, request: HeaderMap) -> Response {
    let waves = match offered(&state, &context, SITEMAP_WAVES).await {
        Ok(waves) => waves,
        Err(response) => return response,
    };
    let origin = calendar_handlers::origin(&state, &context, &request);
    let mut body = String::from(
        "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n\
         <urlset xmlns=\"http://www.sitemaps.org/schemas/sitemap/0.9\">\n",
    );
    for row in waves {
        body.push_str(&format!(
            "<url><loc>{}</loc></url>\n",
            render::escape(&format!("{origin}/p/{}", row.wave))
        ));
    }
    body.push_str("</urlset>\n");
    text("application/xml; charset=utf-8", body)
}

/// `GET /llms.txt`: the waves offered, each with the address of its
/// Markdown.
async fn llms(State(state): State<AppState>, context: Context, request: HeaderMap) -> Response {
    let waves = match offered(&state, &context, LLMS_WAVES).await {
        Ok(waves) => waves,
        Err(response) => return response,
    };
    let Some(public) = state.public_waves.as_ref() else {
        return not_found();
    };
    let origin = calendar_handlers::origin(&state, &context, &request);
    let mut body = format!(
        "# {}\n\n> Public waves of this Resonator server: conversations their participants made readable by anyone. Each link is the wave as Markdown.\n\n## Waves\n\n",
        state.config.domain
    );
    for row in waves {
        let Some((domain, id)) = row.wave.split_once('/') else {
            continue;
        };
        let Ok(wave) = WaveId::of(domain, id) else {
            continue;
        };
        let title = match public.snapshot(&wave).await {
            Ok(Some(snapshot)) => Conversation::read(&snapshot.wavelet)
                .map(|conversation| render::title_and_description(&conversation).0),
            _ => None,
        };
        let Some(title) = title else {
            continue;
        };
        body.push_str(&format!(
            "- [{}]({origin}/p/{}.md)\n",
            title.replace(['[', ']'], ""),
            row.wave
        ));
    }
    text("text/markdown; charset=utf-8", body)
}
