//! What the calendar address and the inbox address share: a secret URL
//! per account. The token in it is the only credential of the public
//! route. It is 32 random bytes, told once when it is made; only its
//! SHA-256 is stored. It is never logged.

use axum::http::StatusCode;
use axum::http::header::{self, HeaderValue};
use axum::response::{IntoResponse, Response};
use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use serde_json::json;
use sha2::{Digest, Sha256};
use subtle::ConstantTimeEq;

use super::{RequestContext, failure, internal_error, json};
use crate::auth::Identity;
use crate::storage::{PlannerStore, SecretAddress, SecretKind, StorageError};

/// Bytes of a token before encoding.
const TOKEN_BYTES: usize = 32;
/// Characters of a token: 32 bytes as base64url without padding.
pub(super) const TOKEN_CHARS: usize = 43;

fn hash(token: &str) -> Vec<u8> {
    Sha256::digest(token.as_bytes()).to_vec()
}

/// Whether the text has the form of a token. Anything else is not
/// looked up.
fn well_formed(token: &str) -> bool {
    token.len() == TOKEN_CHARS
        && token
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

/// The signed-in caller, or the refusal: 401 without one, 403 for a
/// token without the scope (`write` to change, `read` to look).
pub(super) fn signed_in(context: &RequestContext, write: bool) -> Result<&Identity, Response> {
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
        Some(identity) => Ok(identity),
    }
}

/// `{"exists": true, "created_at": <ms>}`, or `{"exists": false,
/// "created_at": null}`. The address itself cannot be shown again: only
/// a hash of it is kept.
pub(super) async fn status(
    store: &PlannerStore,
    kind: SecretKind,
    identity: &Identity,
) -> Response {
    let address = identity.participant.address();
    match store.secret_address_of(kind, address).await {
        Ok(created_at) => json(
            StatusCode::OK,
            json!({"exists": created_at.is_some(), "created_at": created_at}),
        ),
        Err(error) => internal_error(error),
    }
}

/// Makes the caller's address of `kind`, or a new one in place of the
/// old, which stops working at once. Answers `{"path": <path of the
/// token>, "created_at": <ms>}`; this is the only time the path is told.
pub(super) async fn renew(
    store: &PlannerStore,
    kind: SecretKind,
    identity: &Identity,
    now: i64,
    path: impl FnOnce(&str) -> String,
) -> Response {
    let mut bytes = [0u8; TOKEN_BYTES];
    if let Err(error) = getrandom::fill(&mut bytes) {
        return internal_error(error);
    }
    let token = URL_SAFE_NO_PAD.encode(bytes);
    let address = identity.participant.address();
    match store
        .set_secret_address(kind, address, hash(&token), now)
        .await
    {
        Ok(()) => json(
            StatusCode::OK,
            json!({"path": path(&token), "created_at": now}),
        ),
        Err(error) => internal_error(error),
    }
}

/// Drops the caller's address of `kind`. 204, or 404 with `missing` if
/// there was none.
pub(super) async fn remove(
    store: &PlannerStore,
    kind: SecretKind,
    identity: &Identity,
    missing: &str,
) -> Response {
    let address = identity.participant.address();
    match store.drop_secret_address(kind, address).await {
        Ok(true) => StatusCode::NO_CONTENT.into_response(),
        Ok(false) => failure(StatusCode::NOT_FOUND, missing),
        Err(error) => internal_error(error),
    }
}

/// The address of `kind` a presented token belongs to; `None` for
/// anything that is not the token of one.
pub(super) async fn find(
    store: &PlannerStore,
    kind: SecretKind,
    token: &str,
) -> Result<Option<SecretAddress>, StorageError> {
    if !well_formed(token) {
        return Ok(None);
    }
    let presented = hash(token);
    let found = store
        .secret_address_by_hash(kind, presented.clone())
        .await?;
    // The row was found by the hash; compare it once more in constant
    // time, so that nothing depends on how the index compares.
    Ok(found.filter(|found| bool::from(found.token_hash.ct_eq(&presented))))
}

/// 429 with `Retry-After`, for a limiter that says to wait.
pub(super) fn too_many(wait_millis: i64) -> Response {
    let mut response = failure(StatusCode::TOO_MANY_REQUESTS, "Too many requests");
    if let Ok(value) = HeaderValue::from_str(&((wait_millis + 999) / 1000).max(1).to_string()) {
        response.headers_mut().insert(header::RETRY_AFTER, value);
    }
    response
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_token_has_the_length_the_routes_expect() {
        let token = URL_SAFE_NO_PAD.encode([0u8; TOKEN_BYTES]);
        assert_eq!(token.len(), TOKEN_CHARS);
        assert!(well_formed(&token));
        assert!(!well_formed(&token[1..]));
        assert!(!well_formed(&format!("{}/", &token[1..])));
        assert_eq!(hash("a").len(), 32);
        assert_ne!(hash("a"), hash("b"));
    }
}
