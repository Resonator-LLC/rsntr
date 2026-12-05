//! The Files endpoints (see `docs/files.md`); the routes exist only while
//! `[files] enabled` is on.
//!
//! `GET /files/list?query=...` lists the waves a search finds that have
//! files, with their files; `GET /files/of?waveId=...` the files of one
//! wave. `DELETE /attachment/<id>` removes an
//! attachment nothing refers to any more.

use std::collections::HashMap;

use axum::Router;
use axum::extract::{Path, Query, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::routing::{delete, get};
use resonator_model::id::constants::CONVERSATION_ROOT_WAVELET;
use resonator_model::id::{IdSerialiser, ModernIdSerialiser, WaveId, WaveletId, WaveletName};
use serde_json::{Value, json};

use super::{AppState, Context, failure, internal_error, json, secret_address};
use crate::attachment::AttachmentId;
use crate::files::{self, FileEntry};
use crate::waveserver::WaveletProvider;

/// Waves with files returned when the request does not say, and at most.
const DEFAULT_WAVES: usize = 50;
const MAX_WAVES: usize = 200;
/// Waves of the search looked at for one request.
const MAX_SCANNED: usize = 500;
/// Waves asked of the search at a time.
const PAGE: usize = 100;

/// The routes; merged into the server's only when Files is on.
pub(super) fn routes() -> Router<AppState> {
    Router::new()
        .route("/files/list", get(list))
        .route("/files/of", get(of_wave))
        .route("/attachment/{*id}", delete(remove))
}

/// The root conversation wavelet of a wave.
pub(crate) fn root_name(wave_id: &WaveId) -> Option<WaveletName> {
    let wavelet_id = WaveletId::of(wave_id.domain(), CONVERSATION_ROOT_WAVELET).ok()?;
    Some(WaveletName::of(wave_id.clone(), wavelet_id))
}

fn wave_id_text(wave_id: &WaveId) -> String {
    ModernIdSerialiser
        .serialise_wave_id(wave_id)
        .unwrap_or_else(|_| format!("{}/{}", wave_id.domain(), wave_id.id()))
}

fn file_json(file: &FileEntry) -> Value {
    json!({
        "id": file.id.serialise(),
        "name": file.name,
        "mimeType": file.mime_type,
        "size": file.size,
        "created": file.created_at,
        "image": file.image,
    })
}

/// `GET /files/list?query=...&index=...&numResults=...`: the waves the query
/// finds, from the `index`-th on, that have files:
///
/// ```json
/// {"waves": [{"waveId", "title", "lastModified", "files": [
///     {"id", "name", "mimeType", "size", "created", "image"}]}],
///  "next": <index to go on from, or null at the end>}
/// ```
///
/// At most `numResults` waves, and a bounded number of waves is looked at
/// for one request: go on from `next` for more. Token queries only.
async fn list(
    State(state): State<AppState>,
    context: Context,
    Query(params): Query<HashMap<String, String>>,
) -> Response {
    let identity = match secret_address::signed_in(&context, false) {
        Ok(identity) => identity,
        Err(response) => return response,
    };
    let number = |name: &str, default: usize| match params.get(name) {
        None => Ok(default),
        Some(text) => text.trim().parse::<usize>().map_err(|_| {
            failure(
                StatusCode::BAD_REQUEST,
                format!("{name} must be a non-negative number"),
            )
        }),
    };
    let (mut index, wanted) = match (number("index", 0), number("numResults", DEFAULT_WAVES)) {
        (Ok(index), Ok(wanted)) => (index, wanted.clamp(1, MAX_WAVES)),
        (Err(response), _) | (_, Err(response)) => return response,
    };
    let query = params.get("query").map(String::as_str).unwrap_or_default();
    let mut waves = Vec::new();
    let mut scanned = 0;
    let mut next = None;
    'search: while scanned < MAX_SCANNED {
        let page = PAGE.min(MAX_SCANNED - scanned);
        let result = match state
            .search
            .search_as(&identity.participant, query, index, page, false)
            .await
        {
            Ok(result) => result,
            Err(error) => return internal_error(error),
        };
        let found = result.digests.len();
        for (offset, digest) in result.digests.iter().enumerate() {
            let Some(name) = root_name(&digest.wave_id) else {
                continue;
            };
            match state
                .frontend
                .check_access(&identity.participant, &name)
                .await
            {
                Ok(true) => {}
                Ok(false) => continue,
                Err(error) => return internal_error(error),
            }
            let snapshot = match state.server.get_snapshot(&name).await {
                Ok(Some(committed)) => committed.snapshot,
                Ok(None) => continue,
                Err(error) => return internal_error(error),
            };
            let files = match files::of_wavelet(&state.attachments, &snapshot).await {
                Ok(files) => files,
                Err(error) => return internal_error(error),
            };
            if files.is_empty() {
                continue;
            }
            waves.push(json!({
                "waveId": wave_id_text(&digest.wave_id),
                "title": digest.title,
                "lastModified": digest.last_modified,
                "files": files.iter().map(file_json).collect::<Vec<_>>(),
            }));
            if waves.len() >= wanted {
                // More may follow, unless this was the last wave there is.
                if offset + 1 < found || found >= page {
                    next = Some(index + offset + 1);
                }
                break 'search;
            }
        }
        index += found;
        scanned += found;
        if found < page {
            break;
        }
        if scanned >= MAX_SCANNED {
            next = Some(index);
        }
    }
    json(StatusCode::OK, json!({ "waves": waves, "next": next }))
}

/// `GET /files/of?waveId=<domain>/<id>`: the files of one wave,
/// `{"files": [...]}` with the entries of `/files/list`. 404 for a wave
/// that is not there, 403 for one the caller may not read.
async fn of_wave(
    State(state): State<AppState>,
    context: Context,
    Query(params): Query<HashMap<String, String>>,
) -> Response {
    let identity = match secret_address::signed_in(&context, false) {
        Ok(identity) => identity,
        Err(response) => return response,
    };
    let name = params
        .get("waveId")
        .and_then(|text| ModernIdSerialiser.deserialise_wave_id(text).ok())
        .and_then(|wave_id| root_name(&wave_id));
    let Some(name) = name else {
        return failure(StatusCode::BAD_REQUEST, "waveId must name a wave");
    };
    match state
        .frontend
        .check_access(&identity.participant, &name)
        .await
    {
        Ok(true) => {}
        Ok(false) => return StatusCode::FORBIDDEN.into_response(),
        Err(error) => return internal_error(error),
    }
    let snapshot = match state.server.get_snapshot(&name).await {
        Ok(Some(committed)) => committed.snapshot,
        Ok(None) => return StatusCode::NOT_FOUND.into_response(),
        Err(error) => return internal_error(error),
    };
    match files::of_wavelet(&state.attachments, &snapshot).await {
        Ok(files) => json(
            StatusCode::OK,
            json!({ "files": files.iter().map(file_json).collect::<Vec<_>>() }),
        ),
        Err(error) => internal_error(error),
    }
}

/// `DELETE /attachment/<id>`: removes an attachment for good, bytes and
/// all. For whoever may write and can read its wavelet. 204; 404 if there
/// is none; 409 while a blip of the wavelet still refers to it: take the
/// element out first.
async fn remove(
    State(state): State<AppState>,
    context: Context,
    Path(id): Path<String>,
) -> Response {
    let identity = match secret_address::signed_in(&context, true) {
        Ok(identity) => identity,
        Err(response) => return response,
    };
    let not_found = || StatusCode::NOT_FOUND.into_response();
    let Ok(id) = AttachmentId::deserialise(&id) else {
        return not_found();
    };
    let metadata = match state.attachments.metadata(&id).await {
        Ok(Some(metadata)) => metadata,
        Ok(None) => return not_found(),
        Err(error) => return internal_error(error),
    };
    let Some(name) = metadata.wavelet_name() else {
        return StatusCode::FORBIDDEN.into_response();
    };
    match state
        .frontend
        .check_access(&identity.participant, &name)
        .await
    {
        Ok(true) => {}
        Ok(false) => return StatusCode::FORBIDDEN.into_response(),
        Err(error) => return internal_error(error),
    }
    // A copy of another server's attachment is that server's to delete.
    if metadata.origin.is_some() {
        return failure(
            StatusCode::FORBIDDEN,
            "The attachment belongs to another server",
        );
    }
    let serialised = id.serialise();
    match state.server.get_snapshot(&name).await {
        Ok(Some(committed)) => {
            if files::references(&committed.snapshot)
                .iter()
                .any(|reference| reference.attachment == serialised)
            {
                return failure(StatusCode::CONFLICT, "The wave still shows the attachment");
            }
        }
        Ok(None) => {}
        Err(error) => return internal_error(error),
    }
    match state.attachments.delete(&id).await {
        Ok(_) => StatusCode::NO_CONTENT.into_response(),
        Err(error) => internal_error(error),
    }
}
