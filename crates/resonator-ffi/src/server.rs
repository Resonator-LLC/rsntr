//! Client mode: the app shows the web client of a server elsewhere (such
//! as rsntr.net) instead of starting a node of its own. These functions
//! turn what the person typed into the server's origin and check that a
//! resonator server answers there.

use std::time::Duration;

use reqwest::Url;

use crate::ResonatorError;

/// A server that answered `GET /session`.
#[derive(Debug, Clone, PartialEq, Eq, uniffi::Record)]
pub struct ServerInfo {
    /// The origin to load, such as `https://rsntr.net` (no trailing slash).
    pub url: String,
    /// The server's wave domain (`domain` of `/session`).
    pub domain: String,
    /// Whether one may register there.
    pub registration_enabled: bool,
}

/// Every failure here is a `Server` error, with a text to show as it is.
fn invalid(detail: impl Into<String>) -> ResonatorError {
    server(detail)
}

fn server(detail: impl Into<String>) -> ResonatorError {
    ResonatorError::Server {
        detail: detail.into(),
    }
}

/// Whether a host is this machine (plain `http` is allowed only there).
fn is_loopback(url: &Url) -> bool {
    match url.host() {
        Some(url::Host::Domain(name)) => name == "localhost",
        Some(url::Host::Ipv4(ip)) => ip.is_loopback(),
        Some(url::Host::Ipv6(ip)) => ip.is_loopback(),
        None => false,
    }
}

/// The origin of `url`, if it is one the app may load: `https`, or `http`
/// on loopback.
fn origin(url: &Url) -> Result<String, ResonatorError> {
    let secure = match url.scheme() {
        "https" => true,
        "http" => false,
        scheme => return Err(invalid(format!("{scheme}: is not a web address"))),
    };
    if url.host_str().is_none_or(str::is_empty) {
        return Err(invalid("the address names no server"));
    }
    if !secure && !is_loopback(url) {
        return Err(invalid("the server must use https"));
    }
    Ok(url.origin().ascii_serialization())
}

/// The server's origin from what the person typed: `rsntr.net`,
/// `https://rsntr.net/some/page` and `ada@rsntr.net` all give
/// `https://rsntr.net`. Plain `http` is refused except on loopback.
#[uniffi::export]
pub fn server_url(input: String) -> Result<String, ResonatorError> {
    let text = input.trim();
    if text.is_empty() {
        return Err(invalid("type the address of a server"));
    }
    if text.chars().any(char::is_whitespace) {
        return Err(invalid("a server address has no spaces"));
    }
    let text = if text.contains("://") {
        text.to_owned()
    } else {
        // An account address (ada@rsntr.net) names its server.
        let host = text.rsplit_once('@').map_or(text, |(_, host)| host);
        format!("https://{host}")
    };
    let url = Url::parse(&text).map_err(|_| invalid("this is not a server address"))?;
    if !url.username().is_empty() || url.password().is_some() {
        return Err(invalid("this is not a server address"));
    }
    origin(&url)
}

/// Checks that a resonator server answers at what the person typed (see
/// [`server_url`]): `GET <origin>/session` must give JSON with a
/// `domain`. Follows redirects; the result names the origin it ended at.
/// Blocks for up to `timeout_ms`.
#[uniffi::export]
pub fn probe_server(input: String, timeout_ms: u64) -> Result<ServerInfo, ResonatorError> {
    let base = server_url(input)?;
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .map_err(|e| server(e.to_string()))?;
    runtime.block_on(probe(&base, Duration::from_millis(timeout_ms)))
}

async fn probe(base: &str, timeout: Duration) -> Result<ServerInfo, ResonatorError> {
    let client = reqwest::Client::builder()
        .timeout(timeout)
        .build()
        .map_err(|e| server(e.to_string()))?;
    let response = client
        .get(format!("{base}/session"))
        .header("Accept", "application/json")
        .send()
        .await
        .map_err(|e| {
            if e.is_timeout() {
                server("the server did not answer in time")
            } else {
                server("the server cannot be reached")
            }
        })?;
    let url = origin(response.url())?;
    if !response.status().is_success() {
        return Err(server(format!(
            "the server answered {}: it is not a Resonator server",
            response.status().as_u16()
        )));
    }
    let not_resonator = || server("this is not a Resonator server");
    let body = response.bytes().await.map_err(|_| not_resonator())?;
    let json: serde_json::Value = serde_json::from_slice(&body).map_err(|_| not_resonator())?;
    let domain = json
        .get("domain")
        .and_then(serde_json::Value::as_str)
        .filter(|domain| !domain.is_empty())
        .ok_or_else(not_resonator)?;
    Ok(ServerInfo {
        url,
        domain: domain.to_owned(),
        registration_enabled: json.get("registration_enabled") == Some(&true.into()),
    })
}

#[cfg(test)]
mod tests {
    use std::io::{Read, Write};
    use std::net::TcpListener;

    use super::*;

    #[test]
    fn what_was_typed_becomes_an_origin() {
        for (input, url) in [
            ("rsntr.net", "https://rsntr.net"),
            ("  RSNTR.net  ", "https://rsntr.net"),
            ("https://rsntr.net/", "https://rsntr.net"),
            ("https://rsntr.net/waves?x=1#y", "https://rsntr.net"),
            ("ada@rsntr.net", "https://rsntr.net"),
            ("wave.example.com:8443", "https://wave.example.com:8443"),
            ("http://127.0.0.1:9898", "http://127.0.0.1:9898"),
            ("http://localhost:9898/", "http://localhost:9898"),
        ] {
            assert_eq!(server_url(input.into()).unwrap(), url, "{input}");
        }
    }

    #[test]
    fn some_addresses_are_refused() {
        for input in [
            "",
            "   ",
            "rsntr .net",
            "http://rsntr.net",
            "ftp://rsntr.net",
            "https://ada:secret@rsntr.net",
            "https://",
        ] {
            assert!(
                matches!(server_url(input.into()), Err(ResonatorError::Server { .. })),
                "{input}"
            );
        }
    }

    /// Answers one request with `response`, on a free loopback port.
    fn serve_once(response: &'static str) -> String {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let mut request = [0u8; 4096];
            let _ = stream.read(&mut request);
            let _ = stream.write_all(response.as_bytes());
        });
        format!("http://127.0.0.1:{port}")
    }

    fn json(body: &str) -> String {
        format!(
            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
            body.len()
        )
    }

    #[test]
    fn a_resonator_server_answers() {
        let body = json(r#"{"domain":"example.com","registration_enabled":true,"id":"x"}"#);
        let base = serve_once(Box::leak(body.into_boxed_str()));
        let info = probe_server(format!("{base}/"), 3_000).unwrap();
        assert_eq!(
            info,
            ServerInfo {
                url: base,
                domain: "example.com".into(),
                registration_enabled: true,
            }
        );
    }

    #[test]
    fn other_servers_are_not_resonator() {
        let page = "HTTP/1.1 200 OK\r\nContent-Type: text/html\r\nContent-Length: 5\r\nConnection: close\r\n\r\nhello";
        let missing = "HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n";
        let no_domain = json(r#"{"name":"x"}"#);
        for response in [page, missing, Box::leak(no_domain.into_boxed_str())] {
            let base = serve_once(response);
            let error = probe_server(base, 3_000).unwrap_err();
            assert!(matches!(error, ResonatorError::Server { .. }), "{error}");
        }
    }

    #[test]
    fn nobody_answering_is_a_server_error() {
        let port = TcpListener::bind("127.0.0.1:0")
            .unwrap()
            .local_addr()
            .unwrap()
            .port();
        let error = probe_server(format!("http://127.0.0.1:{port}"), 2_000).unwrap_err();
        assert!(matches!(error, ResonatorError::Server { .. }), "{error}");
    }
}
