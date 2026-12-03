//! The inbox address (`/inbox/...`), see `docs/inbox-address.md`: a
//! secret URL per account; what is posted there becomes a planner item
//! of the account. The routes exist only while `[planner] inbox` is on.
//!
//! The token in the URL is the only credential of the posting route; see
//! `secret_address.rs`. Neither the token nor what is posted is logged.
//!
//! Whoever has the address can post, so a post is bounded before it is
//! read: by the client address, by the inbox address, and in size.

use axum::Router;
use axum::body::Body;
use axum::extract::multipart::{Field, Multipart, MultipartError};
use axum::extract::{DefaultBodyLimit, FromRequest, Path, Query, Request, State};
use axum::http::StatusCode;
use axum::http::header;
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use futures_util::StreamExt;
use resonator_model::id::ParticipantId;
use serde_json::{Value, json};

use super::attachment_handlers::{multipart_error, upload_error};
use super::{AppState, Context, failure, header_str, internal_error, json, secret_address};
use crate::attachment::Upload;
use crate::planner::inbox::{self, InboxError, PostedFile};
use crate::storage::{PlannerStore, SecretKind};

/// Posts one client address may make in ten minutes, to any inbox
/// address, right token or wrong.
pub(super) const POSTS_PER_TEN_MINUTES: u32 = 120;

/// Bytes read of one text field of a form: room for
/// [`inbox::MAX_TEXT`] characters.
const MAX_FIELD_BYTES: usize = inbox::MAX_TEXT * 4;
/// Bytes read of a posted page or text file in a form.
const MAX_PAGE_BYTES: usize = 256 * 1024;
/// Characters of the title in the answer.
const ANSWER_TITLE: usize = 80;

/// The routes; merged into the server's only when the inbox address is
/// on.
pub(super) fn routes(state: &AppState) -> Router<AppState> {
    let limit = usize::try_from(state.config.planner.inbox_max_bytes).unwrap_or(usize::MAX);
    Router::new()
        .route("/inbox/address", get(status).post(renew).delete(remove))
        .route(
            "/inbox/{token}",
            post(receive).layer(DefaultBodyLimit::max(limit)),
        )
}

fn store(state: &AppState) -> PlannerStore {
    state.server.database().planner_store()
}

/// `GET /inbox/address`: `{"exists": true, "created_at": <ms>}`, or
/// `{"exists": false, "created_at": null}`.
async fn status(State(state): State<AppState>, context: Context) -> Response {
    match secret_address::signed_in(&context, false) {
        Ok(identity) => secret_address::status(&store(&state), SecretKind::Inbox, identity).await,
        Err(refusal) => refusal,
    }
}

/// `POST /inbox/address`: makes the caller's inbox address, or a new one
/// in place of the old, which stops working at once. Answers
/// `{"path": "/inbox/<token>", "created_at": <ms>}`; this is the only
/// time the path is told.
async fn renew(State(state): State<AppState>, context: Context) -> Response {
    let identity = match secret_address::signed_in(&context, true) {
        Ok(identity) => identity,
        Err(refusal) => return refusal,
    };
    let now = state.auth.clock().now_millis();
    secret_address::renew(&store(&state), SecretKind::Inbox, identity, now, |token| {
        format!("/inbox/{token}")
    })
    .await
}

/// `DELETE /inbox/address`: drops the caller's inbox address. 204, or
/// 404 if there was none.
async fn remove(State(state): State<AppState>, context: Context) -> Response {
    match secret_address::signed_in(&context, true) {
        Ok(identity) => {
            secret_address::remove(
                &store(&state),
                SecretKind::Inbox,
                identity,
                "No inbox address",
            )
            .await
        }
        Err(refusal) => refusal,
    }
}

/// The query of a post: `name` is the file name of a file posted as the
/// body.
#[derive(Debug, Default, serde::Deserialize)]
pub(super) struct PostQuery {
    name: Option<String>,
}

/// What a post holds, once read.
struct Posted {
    text: String,
    file: Option<PostedFile>,
}

fn too_large(max: u64) -> Response {
    failure(
        StatusCode::PAYLOAD_TOO_LARGE,
        format!("A post may have at most {max} bytes."),
    )
}

fn nothing() -> Response {
    failure(StatusCode::BAD_REQUEST, "Nothing to add.")
}

/// A body read whole, for the kinds that are text: at most `max` bytes.
async fn read_all(body: Body, max: u64) -> Result<Vec<u8>, Response> {
    let limit = usize::try_from(max).unwrap_or(usize::MAX);
    match axum::body::to_bytes(body, limit).await {
        Ok(bytes) => Ok(bytes.to_vec()),
        Err(_) => Err(too_large(max)),
    }
}

/// A body that is a file, written to the attachment store as it comes.
async fn read_file(
    state: &AppState,
    account: &ParticipantId,
    body: Body,
    max: u64,
) -> Result<Upload, Response> {
    let mut upload = state
        .attachments
        .begin_upload_for(account)
        .await
        .map_err(upload_error)?;
    let mut stream = body.into_data_stream();
    let mut size: u64 = 0;
    while let Some(chunk) = stream.next().await {
        let Ok(chunk) = chunk else {
            return Err(failure(StatusCode::BAD_REQUEST, "The post broke off."));
        };
        size = size.saturating_add(chunk.len() as u64);
        if size > max {
            return Err(too_large(max));
        }
        upload.write(&chunk).await.map_err(upload_error)?;
    }
    Ok(upload)
}

/// The start of a form field, at most `max` bytes; the rest is read and
/// dropped.
async fn field_start(field: &mut Field<'_>, max: usize) -> Result<Vec<u8>, MultipartError> {
    let mut bytes = Vec::new();
    while let Some(chunk) = field.chunk().await? {
        let room = max - bytes.len();
        bytes.extend_from_slice(&chunk[..chunk.len().min(room)]);
    }
    Ok(bytes)
}

/// The text of a posted page or text file: the title of a page, the
/// text of anything else.
fn page_text(kind: &str, bytes: &[u8]) -> String {
    let text = String::from_utf8_lossy(bytes);
    if kind.contains("html") {
        inbox::page_title(&text).unwrap_or_default()
    } else {
        inbox::clean(&text)
    }
}

/// A body that is not a form, by its media type.
async fn read_plain(
    state: &AppState,
    account: &ParticipantId,
    kind: &str,
    name: Option<&str>,
    body: Body,
    max: u64,
) -> Result<Option<Posted>, Response> {
    let text_only = |text: String| (!text.is_empty()).then_some(Posted { text, file: None });
    if kind == "application/json" {
        let bytes = read_all(body, max).await?;
        let Ok(Value::Object(fields)) = serde_json::from_slice::<Value>(&bytes) else {
            return Err(failure(
                StatusCode::BAD_REQUEST,
                "The body is not a JSON object.",
            ));
        };
        let field = |name: &str| fields.get(name).and_then(Value::as_str);
        return Ok(text_only(inbox::shared_text(
            field("title"),
            field("text"),
            field("url"),
        )));
    }
    if kind == "application/x-www-form-urlencoded" {
        let bytes = read_all(body, max).await?;
        let fields = inbox::form_fields(&bytes);
        let field = |name: &str| {
            fields
                .iter()
                .find(|(key, _)| key == name)
                .map(|(_, value)| value.as_str())
        };
        let text = match (field("title"), field("text"), field("url")) {
            // Not a form of ours: the body is the text, as it stands
            // (`curl -d 'buy milk'` says it sends a form).
            (None, None, None) => inbox::clean(&String::from_utf8_lossy(&bytes)),
            (title, text, url) => inbox::shared_text(title, text, url),
        };
        return Ok(text_only(text));
    }
    if kind.is_empty() || inbox::is_page(kind) {
        let bytes = read_all(body, max).await?;
        return Ok(text_only(page_text(kind, &bytes)));
    }
    let upload = read_file(state, account, body, max).await?;
    if upload.size() == 0 {
        return Ok(None);
    }
    let name = inbox::file_name(name, kind);
    Ok(Some(Posted {
        text: inbox::file_text(kind, &name),
        file: Some(PostedFile { upload, name }),
    }))
}

/// A form (`multipart/form-data`): the fields `title`, `text` and `url`,
/// and a file in the part `file`.
async fn read_form(
    state: &AppState,
    account: &ParticipantId,
    mut form: Multipart,
) -> Result<Option<Posted>, Response> {
    let mut texts: [Option<String>; 3] = [None, None, None];
    // A file to keep, with its media type.
    let mut file: Option<(PostedFile, String)> = None;
    // A page or a text file, read for its words.
    let mut page: Option<(String, Vec<u8>)> = None;
    loop {
        let mut field = match form.next_field().await {
            Ok(Some(field)) => field,
            Ok(None) => break,
            Err(error) => return Err(multipart_error(error)),
        };
        let name = field.name().unwrap_or("").to_owned();
        let slot = ["title", "text", "url"]
            .iter()
            .position(|known| *known == name);
        if name == "file" && field.file_name().is_some() && file.is_none() && page.is_none() {
            let kind = match inbox::media_type(field.content_type().unwrap_or("")) {
                kind if kind.is_empty() => "application/octet-stream".to_owned(),
                kind => kind,
            };
            if inbox::is_page(&kind) {
                let bytes = field_start(&mut field, MAX_PAGE_BYTES)
                    .await
                    .map_err(multipart_error)?;
                page = Some((kind, bytes));
                continue;
            }
            let given = field.file_name().map(str::to_owned);
            let mut upload = state
                .attachments
                .begin_upload_for(account)
                .await
                .map_err(upload_error)?;
            loop {
                match field.chunk().await {
                    Ok(Some(chunk)) => upload.write(&chunk).await.map_err(upload_error)?,
                    Ok(None) => break,
                    Err(error) => return Err(multipart_error(error)),
                }
            }
            if upload.size() > 0 {
                let name = inbox::file_name(given.as_deref(), &kind);
                file = Some((PostedFile { upload, name }, kind));
            }
        } else if let Some(slot) = slot.filter(|_| field.file_name().is_none()) {
            let bytes = field_start(&mut field, MAX_FIELD_BYTES)
                .await
                .map_err(multipart_error)?;
            texts[slot] = Some(String::from_utf8_lossy(&bytes).into_owned());
        } else {
            // Not one of ours: read past it.
            field_start(&mut field, 0).await.map_err(multipart_error)?;
        }
    }
    let [title, text, url] = &texts;
    let text = inbox::shared_text(title.as_deref(), text.as_deref(), url.as_deref());
    // A saved page that came along with its link or title adds nothing.
    let file = file.filter(|(_, kind)| text.is_empty() || !kind.contains("webarchive"));
    if let Some((file, kind)) = file {
        let text = if text.is_empty() {
            inbox::file_text(&kind, &file.name)
        } else {
            text
        };
        return Ok(Some(Posted {
            text,
            file: Some(file),
        }));
    }
    let text = match page {
        Some((kind, bytes)) if text.is_empty() => page_text(&kind, &bytes),
        _ => text,
    };
    Ok((!text.is_empty()).then_some(Posted { text, file: None }))
}

/// `POST /inbox/<token>`: makes an item of the account the token belongs
/// to from what is posted. Needs no sign-in. Answers 201 with
/// `{"ok": true, "title": <the item's first line>}`.
///
/// 404 with an empty body for anything that is not a valid address, 429
/// for a client or an address that posts too often, 413 for a post that
/// is too large, 400 for one with nothing in it.
async fn receive(
    State(state): State<AppState>,
    context: Context,
    Path(token): Path<String>,
    Query(query): Query<PostQuery>,
    request: Request,
) -> Response {
    let store = store(&state);
    let now = state.auth.clock().now_millis();
    let limited = state
        .inbox_client_limiter
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .acquire(&context.client.to_string(), now);
    if let Err(wait_millis) = limited {
        return secret_address::too_many(wait_millis);
    }
    let found = match secret_address::find(&store, SecretKind::Inbox, &token).await {
        Ok(Some(found)) => found,
        Ok(None) => return StatusCode::NOT_FOUND.into_response(),
        Err(error) => return internal_error(error),
    };
    let Ok(account) = ParticipantId::of(&found.address) else {
        return StatusCode::NOT_FOUND.into_response();
    };
    let limited = state
        .inbox_limiter
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .acquire(&found.address, now);
    if let Err(wait_millis) = limited {
        return secret_address::too_many(wait_millis);
    }
    let max = state.config.planner.inbox_max_bytes;
    let headers = request.headers();
    let declared = header_str(headers, header::CONTENT_LENGTH)
        .and_then(|length| length.trim().parse::<u64>().ok());
    if declared.is_some_and(|length| length > max) {
        return too_large(max);
    }
    let kind = inbox::media_type(header_str(headers, header::CONTENT_TYPE).unwrap_or(""));
    let posted = if kind == "multipart/form-data" {
        match Multipart::from_request(request, &state).await {
            Ok(form) => read_form(&state, &account, form).await,
            Err(_) => Err(failure(
                StatusCode::BAD_REQUEST,
                "The post is not a valid form.",
            )),
        }
    } else {
        let name = query.name.as_deref();
        read_plain(&state, &account, &kind, name, request.into_body(), max).await
    };
    let posted = match posted {
        Ok(Some(posted)) => posted,
        Ok(None) => return nothing(),
        Err(refusal) => return refusal,
    };
    let title: String = posted
        .text
        .lines()
        .next()
        .unwrap_or("")
        .chars()
        .take(ANSWER_TITLE)
        .collect();
    let added = inbox::add_item(
        &state.server,
        &state.attachments,
        now,
        &account,
        &posted.text,
        posted.file,
    )
    .await;
    match added {
        Ok(added) => {
            tracing::debug!(participant = %account, wave = %added.wave_id, "inbox item created");
            json(StatusCode::CREATED, json!({"ok": true, "title": title}))
        }
        Err(InboxError::Attachment(error)) => upload_error(error),
        Err(error) => internal_error(error),
    }
}
