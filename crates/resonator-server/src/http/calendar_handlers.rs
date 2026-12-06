//! The calendar address (`/calendar/...`), see `docs/reminders.md`: a
//! secret URL per account that gives its dated planner items as a
//! calendar file. The routes exist only while `[planner] calendar` is on.
//!
//! The token in the URL is the only credential of the file route; see
//! `secret_address.rs`.

use axum::Router;
use axum::extract::{Path, State};
use axum::http::StatusCode;
use axum::http::header::{self, HeaderMap, HeaderValue};
use axum::response::{IntoResponse, Response};
use axum::routing::get;

use super::{AppState, Context, RequestContext, header_str, internal_error, secret_address};
use crate::auth::Identity;
use crate::planner::Planner;
use crate::storage::SecretKind;

/// Requests for calendar files one client address may make in ten
/// minutes, right token or wrong.
pub(super) const FILES_PER_TEN_MINUTES: u32 = 30;

/// The routes; merged into the server's only when the calendar address
/// is on.
pub(super) fn routes() -> Router<AppState> {
    Router::new()
        .route("/calendar/address", get(status).post(renew).delete(remove))
        .route("/calendar/{file}", get(file))
}

/// The job and the caller, or the refusal: 401 without a caller, 403 for
/// a token without the scope (`write` to change, `read` to look).
fn caller<'a>(
    state: &'a AppState,
    context: &'a RequestContext,
    write: bool,
) -> Result<(&'a Planner, &'a Identity), Response> {
    let Some(planner) = state.planner.as_ref() else {
        return Err(StatusCode::NOT_FOUND.into_response());
    };
    Ok((planner, secret_address::signed_in(context, write)?))
}

/// `GET /calendar/address`: `{"exists": true, "created_at": <ms>}`, or
/// `{"exists": false, "created_at": null}`. The address itself cannot be
/// shown again: only a hash of it is kept.
async fn status(State(state): State<AppState>, context: Context) -> Response {
    match caller(&state, &context, false) {
        Ok((planner, identity)) => {
            secret_address::status(planner.store(), SecretKind::Calendar, identity).await
        }
        Err(refusal) => refusal,
    }
}

/// `POST /calendar/address`: makes the caller's calendar address, or a
/// new one in place of the old, which stops working at once. Answers
/// `{"path": "/calendar/<token>.ics", "created_at": <ms>}`; this is the
/// only time the path is told.
async fn renew(State(state): State<AppState>, context: Context) -> Response {
    let (planner, identity) = match caller(&state, &context, true) {
        Ok(found) => found,
        Err(refusal) => return refusal,
    };
    let now = state.auth.clock().now_millis();
    secret_address::renew(
        planner.store(),
        SecretKind::Calendar,
        identity,
        now,
        |token| format!("/calendar/{token}.ics"),
    )
    .await
}

/// `DELETE /calendar/address`: drops the caller's calendar address. 204,
/// or 404 if there was none.
async fn remove(State(state): State<AppState>, context: Context) -> Response {
    match caller(&state, &context, true) {
        Ok((planner, identity)) => {
            secret_address::remove(
                planner.store(),
                SecretKind::Calendar,
                identity,
                "No calendar address",
            )
            .await
        }
        Err(refusal) => refusal,
    }
}

/// The server as the caller reached it, `scheme://host`, for the links
/// in the file. The host is what the request names (what a trusted proxy
/// forwards); if that is missing or odd, the wave domain.
pub(super) fn origin(state: &AppState, context: &RequestContext, headers: &HeaderMap) -> String {
    let forwarded = context
        .trusted_peer
        .then(|| header_str(headers, "x-forwarded-host"))
        .flatten();
    let host = forwarded
        .or_else(|| header_str(headers, header::HOST))
        .filter(|host| {
            !host.is_empty()
                && host.len() <= 255
                && host.bytes().all(|b| {
                    b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-' | b':' | b'[' | b']')
                })
        });
    match host {
        Some(host) => format!("{}://{host}", if context.https { "https" } else { "http" }),
        None => format!("https://{}", state.config.domain),
    }
}

/// `GET /calendar/<token>.ics`: the calendar file of the account the
/// token belongs to. Needs no sign-in. 404 for anything that is not a
/// valid address, 429 for a client that asks too often.
async fn file(
    State(state): State<AppState>,
    context: Context,
    headers: HeaderMap,
    Path(file): Path<String>,
) -> Response {
    let Some(planner) = state.planner.as_ref() else {
        return StatusCode::NOT_FOUND.into_response();
    };
    let now = state.auth.clock().now_millis();
    let limited = state
        .calendar_limiter
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .acquire(&context.client.to_string(), now);
    if let Err(wait_millis) = limited {
        return secret_address::too_many(wait_millis);
    }
    let Some(token) = file.strip_suffix(".ics") else {
        return StatusCode::NOT_FOUND.into_response();
    };
    let found = match secret_address::find(planner.store(), SecretKind::Calendar, token).await {
        Ok(Some(found)) => found,
        Ok(None) => return StatusCode::NOT_FOUND.into_response(),
        Err(error) => return internal_error(error),
    };
    let Ok(account) = resonator_model::id::ParticipantId::of(&found.address) else {
        return StatusCode::NOT_FOUND.into_response();
    };
    let origin = origin(&state, &context, &headers);
    match planner.calendar(&account, &origin).await {
        Ok(calendar) => (
            StatusCode::OK,
            [
                (
                    header::CONTENT_TYPE,
                    HeaderValue::from_static("text/calendar; charset=utf-8"),
                ),
                (
                    header::CONTENT_DISPOSITION,
                    HeaderValue::from_static("inline; filename=\"calendar.ics\""),
                ),
            ],
            calendar,
        )
            .into_response(),
        Err(error) => internal_error(error),
    }
}
