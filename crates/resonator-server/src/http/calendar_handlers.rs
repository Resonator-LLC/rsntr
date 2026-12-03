//! The calendar address (`/calendar/...`), see `docs/reminders.md`: a
//! secret URL per account that gives its dated planner items as a
//! calendar file. The routes exist only while `[planner] calendar` is on.
//!
//! The token in the URL is the only credential of the file route. It is
//! 32 random bytes, shown once when it is made; only its SHA-256 is
//! stored. It is never logged.

use axum::Router;
use axum::extract::{Path, State};
use axum::http::StatusCode;
use axum::http::header::{self, HeaderMap, HeaderValue};
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use serde_json::json;
use sha2::{Digest, Sha256};
use subtle::ConstantTimeEq;

use super::{AppState, Context, RequestContext, failure, header_str, internal_error, json};
use crate::auth::Identity;
use crate::planner::Planner;

/// Requests for calendar files one client address may make in ten
/// minutes, right token or wrong.
pub(super) const FILES_PER_TEN_MINUTES: u32 = 30;

/// Bytes of a token before encoding.
const TOKEN_BYTES: usize = 32;
/// Characters of a token: 32 bytes as base64url without padding.
const TOKEN_CHARS: usize = 43;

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
    match &context.identity {
        None => Err(failure(StatusCode::UNAUTHORIZED, "Not logged in")),
        Some(identity) if write && !identity.can_write() => Err(failure(
            StatusCode::FORBIDDEN,
            "The access token lacks the write scope",
        )),
        Some(identity) if !identity.can_read() => Err(failure(
            StatusCode::FORBIDDEN,
            "The access token lacks the read scope",
        )),
        Some(identity) => Ok((planner, identity)),
    }
}

fn hash(token: &str) -> Vec<u8> {
    Sha256::digest(token.as_bytes()).to_vec()
}

/// `GET /calendar/address`: `{"exists": true, "created_at": <ms>}`, or
/// `{"exists": false, "created_at": null}`. The address itself cannot be
/// shown again: only a hash of it is kept.
async fn status(State(state): State<AppState>, context: Context) -> Response {
    let (planner, identity) = match caller(&state, &context, false) {
        Ok(found) => found,
        Err(refusal) => return refusal,
    };
    let address = identity.participant.address();
    match planner.store().calendar_address_of(address).await {
        Ok(created_at) => json(
            StatusCode::OK,
            json!({"exists": created_at.is_some(), "created_at": created_at}),
        ),
        Err(error) => internal_error(error),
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
    let mut bytes = [0u8; TOKEN_BYTES];
    if let Err(error) = getrandom::fill(&mut bytes) {
        return internal_error(error);
    }
    let token = URL_SAFE_NO_PAD.encode(bytes);
    let now = state.auth.clock().now_millis();
    let address = identity.participant.address();
    match planner
        .store()
        .set_calendar_address(address, hash(&token), now)
        .await
    {
        Ok(()) => json(
            StatusCode::OK,
            json!({"path": format!("/calendar/{token}.ics"), "created_at": now}),
        ),
        Err(error) => internal_error(error),
    }
}

/// `DELETE /calendar/address`: drops the caller's calendar address. 204,
/// or 404 if there was none.
async fn remove(State(state): State<AppState>, context: Context) -> Response {
    let (planner, identity) = match caller(&state, &context, true) {
        Ok(found) => found,
        Err(refusal) => return refusal,
    };
    let address = identity.participant.address();
    match planner.store().drop_calendar_address(address).await {
        Ok(true) => StatusCode::NO_CONTENT.into_response(),
        Ok(false) => failure(StatusCode::NOT_FOUND, "No calendar address"),
        Err(error) => internal_error(error),
    }
}

/// The server as the caller reached it, `scheme://host`, for the links
/// in the file. The host is what the request names (what a trusted proxy
/// forwards); if that is missing or odd, the wave domain.
fn origin(state: &AppState, context: &RequestContext, headers: &HeaderMap) -> String {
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
        let mut response = failure(StatusCode::TOO_MANY_REQUESTS, "Too many requests");
        if let Ok(value) = HeaderValue::from_str(&((wait_millis + 999) / 1000).max(1).to_string()) {
            response.headers_mut().insert(header::RETRY_AFTER, value);
        }
        return response;
    }
    let token = file.strip_suffix(".ics").filter(|token| {
        token.len() == TOKEN_CHARS
            && token
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
    });
    let Some(token) = token else {
        return StatusCode::NOT_FOUND.into_response();
    };
    let presented = hash(token);
    let found = match planner
        .store()
        .calendar_address_by_hash(presented.clone())
        .await
    {
        Ok(found) => found,
        Err(error) => return internal_error(error),
    };
    // The row was found by the hash; compare it once more in constant
    // time, so that nothing depends on how the index compares.
    let Some(found) = found.filter(|found| bool::from(found.token_hash.ct_eq(&presented))) else {
        return StatusCode::NOT_FOUND.into_response();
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_token_has_the_length_the_route_expects() {
        assert_eq!(
            URL_SAFE_NO_PAD.encode([0u8; TOKEN_BYTES]).len(),
            TOKEN_CHARS
        );
        assert_eq!(hash("a").len(), 32);
        assert_ne!(hash("a"), hash("b"));
    }
}
