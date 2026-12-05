//! The server's HTTP API as `rsntr` uses it: signing in for an access
//! token, then the MCP tools (`POST /mcp`, JSON-RPC, stateless) with it.
//! The bytes of attachments do not go through MCP: they are uploaded and
//! fetched over `/attachment`, with the same token.

use std::io::Write;
use std::path::Path;

use anyhow::{Context, Result, anyhow, bail};
use serde_json::{Value, json};

use crate::config::Account;

fn http() -> Result<reqwest::Client> {
    Ok(reqwest::Client::builder()
        .user_agent(concat!("rsntr/", env!("CARGO_PKG_VERSION")))
        .redirect(reqwest::redirect::Policy::none())
        .build()?)
}

/// The server of an address: `https://<its domain>`.
pub fn server_of(address: &str) -> Result<String> {
    match address.split_once('@') {
        Some((name, domain)) if !name.is_empty() && !domain.is_empty() => {
            Ok(format!("https://{domain}"))
        }
        _ => bail!("{address:?} is not an address like you@rsntr.net"),
    }
}

/// Signs in to `server` and makes an access token named `name` that can
/// read and write.
pub async fn sign_in(server: &str, address: &str, password: &str, name: &str) -> Result<String> {
    let http = http()?;
    let response = http
        .post(format!("{server}/auth/signin"))
        .json(&json!({"address": address, "password": password}))
        .send()
        .await
        .with_context(|| format!("cannot reach {server}"))?;
    match response.status().as_u16() {
        200 => {}
        401 | 403 => bail!("wrong address or password"),
        status => bail!("{server} answered the sign-in with {status}"),
    }
    let cookie = response
        .headers()
        .get_all(reqwest::header::SET_COOKIE)
        .iter()
        .filter_map(|value| value.to_str().ok())
        .filter_map(|value| value.split(';').next())
        .collect::<Vec<_>>()
        .join("; ");
    if cookie.is_empty() {
        bail!("{server} signed in without a session");
    }
    let response = http
        .post(format!("{server}/auth/tokens"))
        .header(reqwest::header::COOKIE, cookie)
        // Token management checks that the request comes from the server's
        // own pages.
        .header(reqwest::header::ORIGIN, server)
        .json(&json!({"name": name, "scopes": ["read", "write"]}))
        .send()
        .await?;
    let status = response.status().as_u16();
    let body: Value = response.json().await.unwrap_or(Value::Null);
    if status != 201 {
        bail!(
            "{server} did not make a token ({status}): {}",
            body["message"].as_str().unwrap_or("no reason given")
        );
    }
    body["token"]
        .as_str()
        .map(str::to_owned)
        .ok_or_else(|| anyhow!("{server} made a token but did not return it"))
}

/// The result of a tool: its text, and whether the tool failed.
pub struct ToolResult {
    pub text: String,
    pub is_error: bool,
}

/// Calls the MCP tool `name` with `arguments`.
pub async fn call(account: &Account, name: &str, arguments: Value) -> Result<ToolResult> {
    let server = &account.server;
    let response = http()?
        .post(format!("{server}/mcp"))
        .bearer_auth(&account.token)
        .header(
            reqwest::header::ACCEPT,
            "application/json, text/event-stream",
        )
        .json(&json!({
            "jsonrpc": "2.0", "id": 1, "method": "tools/call",
            "params": {"name": name, "arguments": arguments},
        }))
        .send()
        .await
        .with_context(|| format!("cannot reach {server}"))?;
    match response.status().as_u16() {
        200 => {}
        401 => bail!("the access token was refused: run `rsntr login` again"),
        403 => bail!("the access token may not do this"),
        404 => bail!("{server} has no MCP endpoint (agents are off there)"),
        status => bail!("{server} answered {status}"),
    }
    let body: Value = response
        .json()
        .await
        .with_context(|| format!("{server} sent something that is not JSON"))?;
    if let Some(error) = body.get("error") {
        bail!("{}", error["message"].as_str().unwrap_or("the call failed"));
    }
    let result = &body["result"];
    let text = result["content"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|item| item["text"].as_str())
        .collect::<Vec<_>>()
        .join("\n");
    Ok(ToolResult {
        text,
        is_error: result["isError"].as_bool().unwrap_or(false),
    })
}

/// `text` as one path segment or query value of a URL.
fn encoded(text: &str) -> String {
    let mut out = String::new();
    for byte in text.bytes() {
        if byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'.' | b'_' | b'~') {
            out.push(char::from(byte));
        } else {
            out.push_str(&format!("%{byte:02X}"));
        }
    }
    out
}

/// What the server said in the body of a refusal, as one line.
async fn reason(response: reqwest::Response) -> String {
    let text = response.text().await.unwrap_or_default();
    let line = text.lines().next().unwrap_or("").trim();
    // An error page is no reason.
    if line.is_empty() || line.starts_with('<') || line.len() > 200 {
        "no reason given".to_owned()
    } else {
        line.to_owned()
    }
}

/// Uploads a file as the attachment `id` of a wave (`POST /attachment`,
/// the form the web client sends). The file is not in any blip yet: the
/// tool `attach_file` puts it into one.
pub async fn upload(
    account: &Account,
    id: &str,
    wave: &str,
    name: &str,
    bytes: Vec<u8>,
) -> Result<()> {
    let server = &account.server;
    let form = reqwest::multipart::Form::new()
        .text("attachmentId", id.to_owned())
        .text("waveRef", wave.to_owned())
        .part(
            "uploadFormElement",
            reqwest::multipart::Part::bytes(bytes).file_name(name.to_owned()),
        );
    let response = http()?
        .post(format!("{server}/attachment/{}", encoded(id)))
        .bearer_auth(&account.token)
        .multipart(form)
        .send()
        .await
        .with_context(|| format!("cannot reach {server}"))?;
    match response.status().as_u16() {
        200 | 201 => Ok(()),
        401 => bail!("the access token was refused: run `rsntr login` again"),
        403 => bail!("you may not attach files to this wave"),
        413 => bail!("{name} is too large for {server}, or your space for files is used up"),
        status => bail!(
            "{server} did not take {name} ({status}): {}",
            reason(response).await
        ),
    }
}

/// The file name of a `Content-Disposition` header, without any folder.
fn disposition_name(header: &str) -> Option<String> {
    let mut plain = None;
    for part in header.split(';').map(str::trim) {
        if let Some(value) = part.strip_prefix("filename*=") {
            // RFC 5987: charset'language'percent-encoded.
            let value = value.rsplit('\'').next().unwrap_or(value);
            let mut bytes = Vec::new();
            let mut rest = value.as_bytes();
            while let Some((&byte, tail)) = rest.split_first() {
                let hex = (byte == b'%' && tail.len() >= 2)
                    .then(|| std::str::from_utf8(&tail[..2]).ok())
                    .flatten()
                    .and_then(|hex| u8::from_str_radix(hex, 16).ok());
                match hex {
                    Some(decoded) => {
                        bytes.push(decoded);
                        rest = &tail[2..];
                    }
                    None => {
                        bytes.push(byte);
                        rest = tail;
                    }
                }
            }
            if let Ok(name) = String::from_utf8(bytes) {
                return base_name(&name);
            }
        } else if let Some(value) = part.strip_prefix("filename=") {
            plain = base_name(value.trim_matches('"'));
        }
    }
    plain
}

/// The last part of a path a server names, if it can be a file's name.
fn base_name(name: &str) -> Option<String> {
    let name = name.rsplit(['/', '\\']).next().unwrap_or("").trim();
    (!name.is_empty() && name != "." && name != "..").then(|| name.to_owned())
}

/// A fetched attachment: where it was saved and how many bytes.
pub struct Saved {
    pub path: std::path::PathBuf,
    pub size: u64,
}

/// Fetches the attachment `id` (`GET /attachment/<id>`) into `to`, or into
/// the current folder under the name the server gives it. An existing file
/// is left alone unless `force`. `wave` is for a file of a wave of another
/// server that this server has not fetched yet.
pub async fn download(
    account: &Account,
    id: &str,
    wave: Option<&str>,
    to: Option<&Path>,
    force: bool,
) -> Result<Saved> {
    let server = &account.server;
    let mut url = format!("{server}/attachment/{}", encoded(id));
    if let Some(wave) = wave {
        url.push_str(&format!("?waveRef={}", encoded(wave)));
    }
    let mut response = http()?
        .get(url)
        .bearer_auth(&account.token)
        .send()
        .await
        .with_context(|| format!("cannot reach {server}"))?;
    match response.status().as_u16() {
        200 => {}
        401 => bail!("the access token was refused: run `rsntr login` again"),
        403 => bail!("you may not read the attachment {id}"),
        404 => bail!("there is no attachment {id} on {server}"),
        status => bail!("{server} answered {status}: {}", reason(response).await),
    }
    let path = match to {
        Some(path) => path.to_owned(),
        None => response
            .headers()
            .get(reqwest::header::CONTENT_DISPOSITION)
            .and_then(|value| value.to_str().ok())
            .and_then(disposition_name)
            .or_else(|| base_name(id))
            .ok_or_else(|| anyhow!("the server gave no file name; give one with -o"))?
            .into(),
    };
    let mut options = std::fs::OpenOptions::new();
    options.write(true);
    if force {
        options.create(true).truncate(true);
    } else {
        options.create_new(true);
    }
    let mut file = options.open(&path).map_err(|error| {
        if error.kind() == std::io::ErrorKind::AlreadyExists {
            anyhow!("{} is there already; --force overwrites it", path.display())
        } else {
            anyhow!("cannot write {}: {error}", path.display())
        }
    })?;
    let mut size = 0u64;
    while let Some(chunk) = response.chunk().await? {
        file.write_all(&chunk)?;
        size += chunk.len() as u64;
    }
    file.flush()?;
    Ok(Saved { path, size })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_addresss_server_is_its_domain_over_https() {
        assert_eq!(server_of("me@rsntr.net").unwrap(), "https://rsntr.net");
        assert!(server_of("me").is_err());
        assert!(server_of("@rsntr.net").is_err());
        assert!(server_of("me@").is_err());
    }

    #[test]
    fn the_servers_file_name_is_kept_without_folders() {
        assert_eq!(
            disposition_name("attachment; filename=\"notes.txt\"").as_deref(),
            Some("notes.txt")
        );
        assert_eq!(
            disposition_name(
                "attachment; filename=\"plan.pdf\"; filename*=UTF-8''%D5%A2%D5%A1%D6%80%D5%A5%D6%82%20a.pdf"
            )
            .as_deref(),
            Some("\u{562}\u{561}\u{580}\u{565}\u{582} a.pdf")
        );
        assert_eq!(
            disposition_name("attachment; filename=\"../../etc/passwd\"").as_deref(),
            Some("passwd")
        );
        assert_eq!(disposition_name("attachment; filename=\"..\""), None);
        assert_eq!(disposition_name("inline"), None);
        assert_eq!(encoded("rsntr.net/a b+c"), "rsntr.net%2Fa%20b%2Bc");
    }
}
