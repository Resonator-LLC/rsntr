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
    if !force && path.symlink_metadata().is_ok() {
        return Err(already_there(&path));
    }
    // The bytes go to a file of their own next to the target, so a transfer
    // that breaks neither cuts an old file short nor leaves half a new one.
    let declared = response.content_length();
    let (part, mut file) = part_file(&path)?;
    let part = PartFile(part);
    let mut size = 0u64;
    while let Some(chunk) = response
        .chunk()
        .await
        .with_context(|| format!("the transfer from {server} broke off"))?
    {
        file.write_all(&chunk)
            .with_context(|| format!("cannot write {}", part.0.display()))?;
        size += chunk.len() as u64;
    }
    if let Some(declared) = declared
        && declared != size
    {
        bail!("the transfer from {server} broke off: {size} of {declared} bytes came");
    }
    file.flush()?;
    file.sync_all()
        .with_context(|| format!("cannot write {}", part.0.display()))?;
    drop(file);
    publish(&part.0, &path, force)?;
    Ok(Saved { path, size })
}

fn already_there(path: &Path) -> anyhow::Error {
    anyhow!("{} is there already; --force overwrites it", path.display())
}

/// A download in progress; the file is removed when this is dropped. After
/// a publish the name is gone already and the removal finds nothing.
struct PartFile(std::path::PathBuf);

impl Drop for PartFile {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.0);
    }
}

/// Creates a new file with a random name in the folder of `path`.
fn part_file(path: &Path) -> Result<(std::path::PathBuf, std::fs::File)> {
    let name = path
        .file_name()
        .ok_or_else(|| anyhow!("{} is not a file name", path.display()))?
        .to_string_lossy()
        .into_owned();
    for _ in 0..8 {
        let mut bytes = [0u8; 8];
        getrandom::fill(&mut bytes).map_err(|error| anyhow!("no random numbers: {error}"))?;
        let random: String = bytes.iter().map(|byte| format!("{byte:02x}")).collect();
        let part = path.with_file_name(format!(".{name}.{random}.part"));
        match std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&part)
        {
            Ok(file) => return Ok((part, file)),
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {}
            Err(error) => bail!("cannot write {}: {error}", path.display()),
        }
    }
    bail!("cannot write {}: no free temporary name", path.display())
}

/// Gives the finished file `part` the name `path` in one step. With `force`
/// it replaces what is there. Without, a file made there meanwhile stays:
/// a hard link never replaces, and where the file system has no hard links
/// the name is claimed with an empty new file first.
fn publish(part: &Path, path: &Path, force: bool) -> Result<()> {
    let cannot = |error: std::io::Error| anyhow!("cannot write {}: {error}", path.display());
    if force {
        return std::fs::rename(part, path).map_err(cannot);
    }
    match std::fs::hard_link(part, path) {
        Ok(()) => {
            let _ = std::fs::remove_file(part);
            Ok(())
        }
        Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => Err(already_there(path)),
        Err(_) => {
            match std::fs::OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(path)
            {
                Ok(_) => {}
                Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {
                    return Err(already_there(path));
                }
                Err(error) => return Err(cannot(error)),
            }
            std::fs::rename(part, path).map_err(|error| {
                let _ = std::fs::remove_file(path);
                cannot(error)
            })
        }
    }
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

    /// A server that answers one request with `head` and `body`, then
    /// closes the connection.
    fn one_answer(head: String, body: &'static [u8]) -> String {
        use std::io::Read;
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let mut request = Vec::new();
            let mut buffer = [0u8; 1024];
            while !request.windows(4).any(|window| window == b"\r\n\r\n") {
                let read = stream.read(&mut buffer).unwrap();
                if read == 0 {
                    break;
                }
                request.extend_from_slice(&buffer[..read]);
            }
            stream.write_all(head.as_bytes()).unwrap();
            stream.write_all(body).unwrap();
            stream.flush().unwrap();
        });
        format!("http://{address}")
    }

    /// A server whose one answer declares `length` bytes and sends `body`.
    fn answer_of(length: usize, body: &'static [u8]) -> Account {
        let head = format!(
            "HTTP/1.1 200 OK\r\ncontent-type: application/octet-stream\r\ncontent-length: {length}\r\nconnection: close\r\n\r\n"
        );
        Account {
            server: one_answer(head, body),
            address: String::new(),
            token: "token".into(),
        }
    }

    fn names(folder: &Path) -> Vec<String> {
        let mut names: Vec<String> = std::fs::read_dir(folder)
            .unwrap()
            .map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned())
            .collect();
        names.sort();
        names
    }

    #[tokio::test]
    async fn a_whole_download_is_saved_under_its_name() {
        let folder = tempfile::tempdir().unwrap();
        let path = folder.path().join("file.bin");
        let saved = download(
            &answer_of(10, b"0123456789"),
            "a/b",
            None,
            Some(&path),
            false,
        )
        .await
        .unwrap();
        assert_eq!(saved.size, 10);
        assert_eq!(std::fs::read(&path).unwrap(), b"0123456789");
        assert_eq!(names(folder.path()), ["file.bin"]);
        // It is not replaced without --force, and is with it.
        let error = download(&answer_of(3, b"new"), "a/b", None, Some(&path), false)
            .await
            .err()
            .unwrap();
        assert!(error.to_string().contains("--force"), "{error}");
        assert_eq!(std::fs::read(&path).unwrap(), b"0123456789");
        download(&answer_of(3, b"new"), "a/b", None, Some(&path), true)
            .await
            .unwrap();
        assert_eq!(std::fs::read(&path).unwrap(), b"new");
        assert_eq!(names(folder.path()), ["file.bin"]);
    }

    #[tokio::test]
    async fn a_download_cut_short_with_force_keeps_the_old_file() {
        let folder = tempfile::tempdir().unwrap();
        let path = folder.path().join("file.bin");
        std::fs::write(&path, b"the good old file").unwrap();
        let result = download(&answer_of(10, b"01234"), "a/b", None, Some(&path), true).await;
        assert!(result.is_err());
        assert_eq!(std::fs::read(&path).unwrap(), b"the good old file");
        assert_eq!(names(folder.path()), ["file.bin"]);
    }

    #[tokio::test]
    async fn a_download_cut_short_leaves_nothing_in_the_way_of_a_retry() {
        let folder = tempfile::tempdir().unwrap();
        let path = folder.path().join("file.bin");
        let result = download(&answer_of(10, b"01234"), "a/b", None, Some(&path), false).await;
        assert!(result.is_err());
        assert!(names(folder.path()).is_empty());
        let saved = download(
            &answer_of(10, b"0123456789"),
            "a/b",
            None,
            Some(&path),
            false,
        )
        .await
        .unwrap();
        assert_eq!(saved.size, 10);
        assert_eq!(std::fs::read(&path).unwrap(), b"0123456789");
    }

    #[test]
    fn publishing_without_force_never_replaces_a_file_made_meanwhile() {
        let folder = tempfile::tempdir().unwrap();
        let path = folder.path().join("file.bin");
        let (part, mut file) = part_file(&path).unwrap();
        file.write_all(b"new").unwrap();
        drop(file);
        std::fs::write(&path, b"made meanwhile").unwrap();
        assert!(publish(&part, &path, false).is_err());
        assert_eq!(std::fs::read(&path).unwrap(), b"made meanwhile");
        publish(&part, &path, true).unwrap();
        assert_eq!(std::fs::read(&path).unwrap(), b"new");
    }
}
