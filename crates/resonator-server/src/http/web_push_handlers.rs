//! The Web Push routes (`/push/web/...`), see `docs/web-push.md` and
//! [`crate::web_push`]. They exist only while Web Push is on. All are for
//! the signed-in account and its own subscriptions.

use axum::Router;
use axum::body::Bytes;
use axum::extract::{Path, State};
use axum::http::StatusCode;
use axum::http::header::{self, HeaderMap};
use axum::response::{IntoResponse, Response};
use axum::routing::{delete, get};
use serde::Deserialize;
use serde_json::json;

use super::{AppState, Context, RequestContext, failure, internal_error, json};
use crate::auth::Identity;
use crate::storage::{PutOutcome, WebPushSubscription};
use crate::web_push::crypto::{AUTH_LEN, decode_base64url, is_public_key};
use crate::web_push::{PushKind, WebPush};

/// The longest label kept, in bytes.
const MAX_LABEL_BYTES: usize = 100;

/// The routes; merged into the server's only when Web Push is on.
pub(super) fn routes() -> Router<AppState> {
    Router::new()
        .route("/push/web/key", get(key))
        .route("/push/web/subscriptions", get(list).post(add))
        .route("/push/web/subscriptions/{id}", delete(remove))
}

/// The sender and the caller, or the refusal: 401 without a caller, 403
/// for a token without the scope (`write` to change, `read` to look).
fn caller<'a>(
    state: &'a AppState,
    context: &'a RequestContext,
    write: bool,
) -> Result<(&'a WebPush, &'a Identity), Response> {
    let Some(push) = state.web_push.as_ref() else {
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
        Some(identity) => Ok((push, identity)),
    }
}

fn subscription_json(subscription: &WebPushSubscription) -> serde_json::Value {
    json!({
        "id": subscription.id,
        "endpoint": subscription.endpoint,
        "label": subscription.label,
        "kinds": subscription.kinds.split(' ').filter(|kind| !kind.is_empty()).collect::<Vec<_>>(),
        "created_at": subscription.created_at,
        "last_success_at": subscription.last_success_at,
    })
}

/// `GET /push/web/key`: `{"public_key": "<base64url>"}`, the key a
/// browser subscribes with (`applicationServerKey`).
async fn key(State(state): State<AppState>, context: Context) -> Response {
    match caller(&state, &context, false) {
        Ok((push, _)) => json(StatusCode::OK, json!({"public_key": push.public_key()})),
        Err(refusal) => refusal,
    }
}

/// `GET /push/web/subscriptions`: `{"subscriptions": [...]}`, the
/// caller's own, oldest first.
async fn list(State(state): State<AppState>, context: Context) -> Response {
    let (push, identity) = match caller(&state, &context, false) {
        Ok(found) => found,
        Err(refusal) => return refusal,
    };
    match push.store().list(identity.participant.address()).await {
        Ok(subscriptions) => json(
            StatusCode::OK,
            json!({"subscriptions": subscriptions.iter().map(subscription_json).collect::<Vec<_>>()}),
        ),
        Err(error) => internal_error(error),
    }
}

#[derive(Deserialize)]
struct Keys {
    p256dh: String,
    auth: String,
}

/// What `PushSubscription.toJSON()` gives in a browser, plus `label` and
/// `kinds`. Other fields (`expirationTime`) are ignored.
#[derive(Deserialize)]
struct AddSubscription {
    endpoint: String,
    keys: Keys,
    label: Option<String>,
    /// Defaults to every kind.
    kinds: Option<Vec<String>>,
}

/// A short name for a browser from its `User-Agent`, such as "Firefox on
/// Linux"; empty if nothing is recognised.
fn label_from_user_agent(user_agent: &str) -> String {
    let has = |part: &str| user_agent.contains(part);
    let browser = [
        ("Firefox/", "Firefox"),
        ("FxiOS/", "Firefox"),
        ("Edg/", "Edge"),
        ("EdgiOS/", "Edge"),
        ("OPR/", "Opera"),
        ("CriOS/", "Chrome"),
        ("Chrome/", "Chrome"),
        ("Safari/", "Safari"),
    ]
    .into_iter()
    .find(|(mark, _)| has(mark))
    .map(|(_, name)| name);
    let system = [
        ("iPhone", "iPhone"),
        ("iPad", "iPad"),
        ("Android", "Android"),
        ("Windows", "Windows"),
        ("CrOS", "ChromeOS"),
        ("Mac OS X", "Mac"),
        ("Linux", "Linux"),
    ]
    .into_iter()
    .find(|(mark, _)| has(mark))
    .map(|(_, name)| name);
    match (browser, system) {
        (Some(browser), Some(system)) => format!("{browser} on {system}"),
        (Some(name), None) | (None, Some(name)) => name.to_owned(),
        (None, None) => String::new(),
    }
}

/// A label as kept: one line without control characters, at most
/// [`MAX_LABEL_BYTES`].
fn clean_label(label: &str) -> String {
    let clean: String = label.chars().filter(|c| !c.is_control()).collect();
    let clean = clean.trim();
    let mut cut = clean.len().min(MAX_LABEL_BYTES);
    while !clean.is_char_boundary(cut) {
        cut -= 1;
    }
    clean[..cut].trim_end().to_owned()
}

/// The kinds as stored: the known names given, in a fixed order, without
/// repeats. `Err` names an unknown one.
fn kinds_text(kinds: Option<&[String]>) -> Result<String, String> {
    let wanted: Vec<PushKind> = match kinds {
        None => PushKind::ALL.to_vec(),
        Some(names) => {
            let mut wanted = Vec::new();
            for name in names {
                match PushKind::parse(name) {
                    Some(kind) => wanted.push(kind),
                    None => return Err(format!("Unknown kind '{name}'")),
                }
            }
            wanted
        }
    };
    Ok(PushKind::ALL
        .into_iter()
        .filter(|kind| wanted.contains(kind))
        .map(PushKind::as_str)
        .collect::<Vec<_>>()
        .join(" "))
}

/// `POST /push/web/subscriptions` with a browser's push subscription:
/// stores it for the caller. 201 with the subscription if it is new, 200
/// if the endpoint was known (it is then the caller's, with the new keys,
/// label and kinds).
async fn add(
    State(state): State<AppState>,
    context: Context,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    let (push, identity) = match caller(&state, &context, true) {
        Ok(found) => found,
        Err(refusal) => return refusal,
    };
    let bad = |message: &str| failure(StatusCode::BAD_REQUEST, message);
    let request: AddSubscription = match serde_json::from_slice(&body) {
        Ok(request) => request,
        Err(_) => return bad("Invalid subscription: expected {endpoint, keys: {p256dh, auth}}"),
    };
    let Some(p256dh) = decode_base64url(&request.keys.p256dh).filter(|key| is_public_key(key))
    else {
        return bad("keys.p256dh is not a P-256 public key");
    };
    let Some(auth) = decode_base64url(&request.keys.auth).filter(|auth| auth.len() == AUTH_LEN)
    else {
        return bad("keys.auth is not a 16-byte secret");
    };
    let kinds = match kinds_text(request.kinds.as_deref()) {
        Ok(kinds) => kinds,
        Err(message) => return bad(&message),
    };
    let label = match &request.label {
        Some(label) => clean_label(label),
        None => label_from_user_agent(
            headers
                .get(header::USER_AGENT)
                .and_then(|value| value.to_str().ok())
                .unwrap_or_default(),
        ),
    };
    if let Err(error) = push
        .settings()
        .policy
        .check_resolving(&request.endpoint)
        .await
    {
        return bad(&format!("Endpoint refused: {error}"));
    }
    let address = identity.participant.address().to_owned();
    let new = WebPushSubscription {
        id: 0,
        address: address.clone(),
        endpoint: request.endpoint.clone(),
        p256dh,
        auth,
        label,
        kinds,
        created_at: state.auth.clock().now_millis(),
        last_success_at: None,
    };
    let (status, id) = match push
        .store()
        .put(new, push.settings().max_subscriptions)
        .await
    {
        Ok(PutOutcome::Added(id)) => (StatusCode::CREATED, id),
        Ok(PutOutcome::Replaced(id)) => (StatusCode::OK, id),
        Ok(PutOutcome::TooMany) => {
            return failure(
                StatusCode::CONFLICT,
                format!(
                    "Too many subscriptions (at most {}); remove one first",
                    push.settings().max_subscriptions
                ),
            );
        }
        Err(error) => return internal_error(error),
    };
    match push.store().list(&address).await {
        Ok(subscriptions) => match subscriptions.iter().find(|s| s.id == id) {
            Some(stored) => json(status, subscription_json(stored)),
            None => failure(
                StatusCode::CONFLICT,
                "The subscription was removed meanwhile",
            ),
        },
        Err(error) => internal_error(error),
    }
}

/// `DELETE /push/web/subscriptions/{id}`: removes one of the caller's
/// subscriptions. 204, or 404 if the caller has none with that id.
async fn remove(
    State(state): State<AppState>,
    context: Context,
    Path(id): Path<String>,
) -> Response {
    let (push, identity) = match caller(&state, &context, true) {
        Ok(found) => found,
        Err(refusal) => return refusal,
    };
    let Ok(id) = id.parse::<i64>() else {
        return failure(StatusCode::NOT_FOUND, "No such subscription");
    };
    match push
        .store()
        .remove(identity.participant.address(), id)
        .await
    {
        Ok(true) => StatusCode::NO_CONTENT.into_response(),
        Ok(false) => failure(StatusCode::NOT_FOUND, "No such subscription"),
        Err(error) => internal_error(error),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn browsers_get_a_label_from_their_user_agent() {
        for (user_agent, label) in [
            (
                "Mozilla/5.0 (X11; Linux x86_64; rv:140.0) Gecko/20100101 Firefox/140.0",
                "Firefox on Linux",
            ),
            (
                "Mozilla/5.0 (iPhone; CPU iPhone OS 18_5 like Mac OS X) AppleWebKit/605.1.15 \
                 (KHTML, like Gecko) Version/18.5 Mobile/15E148 Safari/604.1",
                "Safari on iPhone",
            ),
            (
                "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, \
                 like Gecko) Chrome/140.0.0.0 Safari/537.36",
                "Chrome on Mac",
            ),
            (
                "Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 (KHTML, like \
                 Gecko) Chrome/140.0.0.0 Mobile Safari/537.36",
                "Chrome on Android",
            ),
            (
                "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like \
                 Gecko) Chrome/140.0.0.0 Safari/537.36 Edg/140.0.0.0",
                "Edge on Windows",
            ),
            ("curl/8.5.0", ""),
            ("", ""),
        ] {
            assert_eq!(label_from_user_agent(user_agent), label);
        }
    }

    #[test]
    fn labels_are_one_short_line() {
        assert_eq!(clean_label("  Work\n laptop\t "), "Work laptop");
        let long = "\u{0540}".repeat(80);
        let clean = clean_label(&long);
        assert!(clean.len() <= MAX_LABEL_BYTES && clean.len() >= MAX_LABEL_BYTES - 1);
    }

    #[test]
    fn kinds_default_to_all_and_must_be_known() {
        assert_eq!(kinds_text(None).unwrap(), "message added reminder");
        let given = [
            "reminder".to_owned(),
            "message".to_owned(),
            "message".to_owned(),
        ];
        assert_eq!(kinds_text(Some(&given)).unwrap(), "message reminder");
        assert_eq!(kinds_text(Some(&[])).unwrap(), "");
        assert!(kinds_text(Some(&["other".to_owned()])).is_err());
    }
}
