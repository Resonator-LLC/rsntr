//! The ledger over HTTP (see [`crate::ledger`] and `docs/ledger.md`).
//! The routes exist only where the ledger can be on (`[ledger] enabled`,
//! or device mode); while it is off they answer 404.
//!
//! For a signed-in account, about itself only, reading only:
//! - `GET /ledger/balance`: `{account, server, balance, unit: {name,
//!   decimals}, display}`.
//! - `GET /ledger/entries?before=<id>&limit=<n>`: `{entries, next_before}`,
//!   newest first.
//!
//! Device mode, the owner's switch:
//! - `GET /ledger/settings`: `{enabled, unit}`; `PUT /ledger/settings`
//!   with `{"enabled": true}`.
//!
//! For trusted services, with `Authorization: Bearer <service token>`
//! and the scope named:
//! - `GET /ledger/service/balance?account=` and
//!   `GET /ledger/service/entries?account=&before=&limit=` (`read`);
//! - `POST /ledger/service/credit` and `POST /ledger/service/debit` with
//!   `{account, amount, reference, note?, counterparty?}` (`credit`,
//!   `debit`);
//! - `POST /ledger/service/transfer` with `{from, to, amount, reference,
//!   note?}` (`transfer`).
//!
//! A change answers `{entries, replayed}`. No route lets a session change
//! a balance.

use axum::Router;
use axum::body::Bytes;
use axum::extract::{Query, State};
use axum::http::StatusCode;
use axum::http::header::{self, HeaderMap};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use resonator_model::id::ParticipantId;
use serde::Deserialize;
use serde_json::{Value, json};

use super::{AppState, Context, failure, internal_error, json};
use crate::config::LedgerScope;
use crate::ledger::{Counterparty, LedgerError, Service, display_amount};
use crate::storage::{Applied, LedgerEntry};

/// The path prefix of the trusted services' routes. Their bearer token
/// is a service token, not a personal access token.
pub(super) const SERVICE_PREFIX: &str = "/ledger/service/";

/// Entries one request returns unless it asks for fewer or more.
const DEFAULT_PAGE: usize = 50;

/// Most entries one request returns.
const MAX_PAGE: usize = 200;

/// The ledger's routes; none unless the ledger can be on.
pub(super) fn routes(state: &AppState) -> Router<AppState> {
    if !state.ledger.available() {
        return Router::new();
    }
    Router::new()
        .route("/ledger/balance", get(balance))
        .route("/ledger/entries", get(entries))
        .route("/ledger/settings", get(settings).put(set_settings))
        .route("/ledger/service/balance", get(service_balance))
        .route("/ledger/service/entries", get(service_entries))
        .route("/ledger/service/credit", post(service_credit))
        .route("/ledger/service/debit", post(service_debit))
        .route("/ledger/service/transfer", post(service_transfer))
}

fn not_found() -> Response {
    failure(StatusCode::NOT_FOUND, "Not found")
}

fn coded(status: StatusCode, code: &str, message: impl std::fmt::Display) -> Response {
    json(
        status,
        json!({"status": "FAILED", "error": code, "message": message.to_string()}),
    )
}

/// The answer to a ledger failure.
fn refused(error: LedgerError) -> Response {
    let message = error.to_string();
    match error {
        LedgerError::Off => not_found(),
        LedgerError::Insufficient { balance } => json(
            StatusCode::CONFLICT,
            json!({"status": "FAILED", "error": "insufficient_balance", "message": message,
                   "balance": balance}),
        ),
        LedgerError::NoAccount(_) => coded(StatusCode::NOT_FOUND, "unknown_account", message),
        LedgerError::ReferenceReused => coded(StatusCode::CONFLICT, "reference_reused", message),
        LedgerError::Overflow | LedgerError::Invalid(_) => {
            coded(StatusCode::BAD_REQUEST, "invalid_request", message)
        }
        LedgerError::Storage(error) => internal_error(error),
    }
}

fn unit(state: &AppState) -> Value {
    let config = state.ledger.config();
    json!({"name": config.unit_name, "decimals": config.unit_decimals})
}

fn entry_body(entry: &LedgerEntry) -> Value {
    json!({
        "id": entry.id,
        "account": entry.owner,
        "amount": entry.amount,
        "balance_after": entry.balance_after,
        "kind": entry.kind.as_str(),
        "counterparty": {
            "account": entry.counterparty_account,
            "server": entry.counterparty_server,
        },
        "caller": entry.caller,
        "reference": entry.reference,
        "note": entry.note,
        "time": entry.created_at,
    })
}

async fn balance_body(state: &AppState, account: &str) -> Response {
    match state.ledger.balance(account).await {
        Ok(balance) => json(
            StatusCode::OK,
            json!({
                "account": account,
                "server": state.ledger.server(),
                "balance": balance,
                "unit": unit(state),
                "display": display_amount(balance, state.ledger.config()),
            }),
        ),
        Err(error) => refused(error),
    }
}

#[derive(Deserialize)]
struct Page {
    #[serde(default)]
    account: Option<String>,
    #[serde(default)]
    before: Option<i64>,
    #[serde(default)]
    limit: Option<usize>,
}

async fn entries_body(state: &AppState, account: &str, page: &Page) -> Response {
    let limit = page.limit.unwrap_or(DEFAULT_PAGE).clamp(1, MAX_PAGE);
    match state.ledger.entries(account, page.before, limit).await {
        Ok(entries) => {
            let next = (entries.len() == limit)
                .then(|| entries.last().map(|entry| entry.id))
                .flatten();
            json(
                StatusCode::OK,
                json!({
                    "account": account,
                    "entries": entries.iter().map(entry_body).collect::<Vec<_>>(),
                    "next_before": next,
                    "unit": unit(state),
                }),
            )
        }
        Err(error) => refused(error),
    }
}

/// The signed-in caller, when the ledger is on.
fn reader(state: &AppState, context: &Context) -> Result<ParticipantId, Response> {
    if !state.ledger.enabled() {
        return Err(not_found());
    }
    match &context.identity {
        Some(identity) if identity.can_read() => Ok(identity.participant.clone()),
        _ => Err(StatusCode::FORBIDDEN.into_response()),
    }
}

async fn balance(State(state): State<AppState>, context: Context) -> Response {
    match reader(&state, &context) {
        Ok(me) => balance_body(&state, me.address()).await,
        Err(response) => response,
    }
}

async fn entries(
    State(state): State<AppState>,
    context: Context,
    Query(page): Query<Page>,
) -> Response {
    // `account` is for services; a session reads its own entries only.
    if page.account.is_some() {
        return coded(
            StatusCode::BAD_REQUEST,
            "invalid_request",
            "An account reads its own entries; leave `account` out.",
        );
    }
    match reader(&state, &context) {
        Ok(me) => entries_body(&state, me.address(), &page).await,
        Err(response) => response,
    }
}

fn settings_body(state: &AppState) -> Response {
    json(
        StatusCode::OK,
        json!({"enabled": state.ledger.enabled(), "unit": unit(state)}),
    )
}

/// The device's owner, on a device.
fn owner(state: &AppState, context: &Context, write: bool) -> Result<(), Response> {
    if !state.ledger.has_switch() {
        return Err(not_found());
    }
    match &context.identity {
        Some(identity)
            if state.device_account() == Some(&identity.participant)
                && (if write {
                    identity.can_write()
                } else {
                    identity.can_read()
                }) =>
        {
            Ok(())
        }
        _ => Err(StatusCode::FORBIDDEN.into_response()),
    }
}

async fn settings(State(state): State<AppState>, context: Context) -> Response {
    match owner(&state, &context, false) {
        Ok(()) => settings_body(&state),
        Err(response) => response,
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Settings {
    enabled: bool,
}

async fn set_settings(State(state): State<AppState>, context: Context, request: Bytes) -> Response {
    if let Err(response) = owner(&state, &context, true) {
        return response;
    }
    let Ok(request) = serde_json::from_slice::<Settings>(&request) else {
        return coded(
            StatusCode::BAD_REQUEST,
            "invalid_request",
            "Give {\"enabled\": true} or {\"enabled\": false}.",
        );
    };
    match state.ledger.set_enabled(request.enabled).await {
        Ok(()) => settings_body(&state),
        Err(error) => refused(error),
    }
}

// ---- Trusted services ----

/// The service a request's token belongs to, if it has `scope`.
fn service<'a>(
    state: &'a AppState,
    headers: &HeaderMap,
    scope: LedgerScope,
) -> Result<&'a Service, Response> {
    if !state.ledger.enabled() {
        return Err(not_found());
    }
    let Some(service) = super::bearer_token(headers).and_then(|t| state.ledger.authenticate(t))
    else {
        return Err((
            StatusCode::UNAUTHORIZED,
            [(header::WWW_AUTHENTICATE, "Bearer")],
        )
            .into_response());
    };
    if !service.may(scope) {
        return Err(coded(
            StatusCode::FORBIDDEN,
            "missing_scope",
            "The token does not have the scope for this.",
        ));
    }
    Ok(service)
}

/// An account's address as stored: `name@domain`, or a bare name of this
/// server.
fn account(state: &AppState, text: &str) -> Result<String, Response> {
    let full = if text.contains('@') {
        text.to_owned()
    } else {
        format!("{text}@{}", state.config.domain)
    };
    match ParticipantId::of(&full) {
        Ok(participant) if !text.is_empty() => Ok(participant.address().to_owned()),
        _ => Err(coded(
            StatusCode::BAD_REQUEST,
            "invalid_request",
            "That is not an account's address.",
        )),
    }
}

fn applied_body(applied: &Applied) -> Response {
    json(
        StatusCode::OK,
        json!({
            "entries": applied.entries.iter().map(entry_body).collect::<Vec<_>>(),
            "replayed": applied.replayed,
        }),
    )
}

async fn service_balance(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(page): Query<Page>,
) -> Response {
    if let Err(response) = service(&state, &headers, LedgerScope::Read) {
        return response;
    }
    match account(&state, page.account.as_deref().unwrap_or("")) {
        Ok(account) => balance_body(&state, &account).await,
        Err(response) => response,
    }
}

async fn service_entries(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(page): Query<Page>,
) -> Response {
    if let Err(response) = service(&state, &headers, LedgerScope::Read) {
        return response;
    }
    match account(&state, page.account.as_deref().unwrap_or("")) {
        Ok(account) => entries_body(&state, &account, &page).await,
        Err(response) => response,
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct CounterpartyBody {
    account: String,
    server: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ChangeRequest {
    account: String,
    amount: i64,
    reference: String,
    #[serde(default)]
    note: String,
    /// The other side, if it is not the service itself: for example the
    /// account on another server a payment came from.
    #[serde(default)]
    counterparty: Option<CounterpartyBody>,
}

fn bad_body(error: &serde_json::Error) -> Response {
    coded(
        StatusCode::BAD_REQUEST,
        "invalid_request",
        format!("The request body is not what this route takes: {error}"),
    )
}

async fn service_change(
    state: AppState,
    headers: HeaderMap,
    request: Bytes,
    scope: LedgerScope,
) -> Response {
    let service = match service(&state, &headers, scope) {
        Ok(service) => service,
        Err(response) => return response,
    };
    let request: ChangeRequest = match serde_json::from_slice(&request) {
        Ok(request) => request,
        Err(error) => return bad_body(&error),
    };
    let owner = match account(&state, &request.account) {
        Ok(owner) => owner,
        Err(response) => return response,
    };
    let counterparty = match request.counterparty {
        Some(other) => Counterparty {
            account: other.account,
            server: other.server,
        },
        None => state.ledger.here(&service.name),
    };
    let caller = service.caller();
    let (reference, note) = (&request.reference, &request.note);
    let ledger = &state.ledger;
    let result = if scope == LedgerScope::Credit {
        ledger
            .credit(
                &caller,
                &owner,
                request.amount,
                counterparty,
                reference,
                note,
            )
            .await
    } else {
        ledger
            .debit(
                &caller,
                &owner,
                request.amount,
                counterparty,
                reference,
                note,
            )
            .await
    };
    match result {
        Ok(applied) => applied_body(&applied),
        Err(error) => refused(error),
    }
}

async fn service_credit(
    State(state): State<AppState>,
    headers: HeaderMap,
    request: Bytes,
) -> Response {
    service_change(state, headers, request, LedgerScope::Credit).await
}

async fn service_debit(
    State(state): State<AppState>,
    headers: HeaderMap,
    request: Bytes,
) -> Response {
    service_change(state, headers, request, LedgerScope::Debit).await
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct TransferRequest {
    from: String,
    to: String,
    amount: i64,
    reference: String,
    #[serde(default)]
    note: String,
}

async fn service_transfer(
    State(state): State<AppState>,
    headers: HeaderMap,
    request: Bytes,
) -> Response {
    let service = match service(&state, &headers, LedgerScope::Transfer) {
        Ok(service) => service,
        Err(response) => return response,
    };
    let request: TransferRequest = match serde_json::from_slice(&request) {
        Ok(request) => request,
        Err(error) => return bad_body(&error),
    };
    let (from, to) = match (account(&state, &request.from), account(&state, &request.to)) {
        (Ok(from), Ok(to)) => (from, to),
        (Err(response), _) | (_, Err(response)) => return response,
    };
    match state
        .ledger
        .transfer(
            &service.caller(),
            &from,
            &to,
            request.amount,
            &request.reference,
            &request.note,
        )
        .await
    {
        Ok(applied) => applied_body(&applied),
        Err(error) => refused(error),
    }
}
