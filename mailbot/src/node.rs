//! The robot's side of the server: operations (`/robot/rpc`), the event
//! stream (`/robot/events`) and attachment files. See `docs/robots.md`.

use std::time::Duration;

use anyhow::{Context, Result, anyhow, bail};
use futures_util::StreamExt;
use serde_json::{Value, json};
use tokio::sync::mpsc;

/// The events the robot is registered for.
pub const EVENTS: [&str; 4] = [
    "WAVELET_SELF_ADDED",
    "WAVELET_BLIP_CREATED",
    "DOCUMENT_CHANGED",
    "BLIP_REACTIONS_CHANGED",
];

/// What the event stream tells.
#[derive(Debug)]
pub enum Heard {
    /// The stream is open (again): events before it may have been missed.
    Connected,
    /// A bundle of events.
    Bundle(Value),
}

/// The server answered, and refused an operation: the wave is gone, the
/// robot is not on it, the request is not allowed. Unlike a server that
/// cannot be reached, asking again mostly gives the same.
#[derive(Debug)]
pub struct Refused(pub String);

impl std::fmt::Display for Refused {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.0)
    }
}

impl std::error::Error for Refused {}

#[derive(Clone)]
pub struct Node {
    http: reqwest::Client,
    url: String,
    token: String,
    address: String,
    domain: String,
}

/// A file in a message.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Attached {
    pub id: String,
    pub caption: String,
}

/// A message as `robot.fetchWave` shows it.
#[derive(Debug, Clone, Default)]
pub struct Blip {
    pub version: Option<i64>,
    pub id: String,
    pub creator: String,
    /// The text, starting with a line break.
    pub content: String,
    /// The message this one's thread hangs on; none at the root.
    pub parent: Option<String>,
    pub thread: String,
    pub files: Vec<Attached>,
}

impl Blip {
    pub(crate) fn read(id: &str, blip: &Value) -> Self {
        Self {
            version: blip["version"].as_i64(),
            id: id.to_owned(),
            creator: blip["creator"].as_str().unwrap_or_default().to_owned(),
            content: blip["content"].as_str().unwrap_or_default().to_owned(),
            parent: blip["parentBlipId"]
                .as_str()
                .filter(|p| !p.is_empty())
                .map(str::to_owned),
            thread: blip["threadId"].as_str().unwrap_or_default().to_owned(),
            files: blip["elements"]
                .as_object()
                .map(|elements| {
                    let mut found: Vec<(i64, Attached)> = elements
                        .iter()
                        .filter(|(_, e)| e["type"] == "ATTACHMENT")
                        .filter_map(|(at, e)| {
                            let properties = &e["properties"];
                            Some((
                                at.parse().unwrap_or(0),
                                Attached {
                                    id: properties["attachmentId"].as_str()?.to_owned(),
                                    caption: properties["caption"]
                                        .as_str()
                                        .unwrap_or_default()
                                        .to_owned(),
                                },
                            ))
                        })
                        .collect();
                    found.sort_by_key(|(at, _)| *at);
                    found.into_iter().map(|(_, file)| file).collect()
                })
                .unwrap_or_default(),
        }
    }

    /// The conversation snapshot bundled with a reaction can already
    /// contain a later edit. Only accept an unambiguous earlier version.
    pub(crate) fn approved(id: &str, data: &Value, event: &Value) -> Option<Self> {
        let modified = data["lastModifiedTime"].as_i64()?;
        let reacted = event["timestamp"].as_i64()?;
        if modified < 0 || modified >= reacted || data["version"].as_i64()? < 0 {
            return None;
        }
        data["content"].as_str()?;
        Some(Self::read(id, data))
    }

    pub(crate) fn matches_approval(&self, approved: &Self) -> bool {
        self.id == approved.id
            && self.version.is_some()
            && self.version == approved.version
            && self.content == approved.content
            && self.files == approved.files
    }
}

/// A wave as `robot.fetchWave` shows it.
#[derive(Debug, Clone, Default)]
pub struct Wave {
    pub root_blip: String,
    pub participants: Vec<String>,
    blips: Vec<Blip>,
    /// The messages of each thread, in order; "" is the root thread.
    threads: Vec<(String, Vec<String>)>,
    /// (message, emoji, who).
    reactions: Vec<(String, String, Vec<String>)>,
}

impl Wave {
    fn read(data: &Value) -> Wave {
        let strings = |value: &Value| -> Vec<String> {
            value
                .as_array()
                .map(|list| {
                    list.iter()
                        .filter_map(|v| v.as_str().map(str::to_owned))
                        .collect()
                })
                .unwrap_or_default()
        };
        let blips: Vec<Blip> = data["blips"]
            .as_object()
            .map(|blips| {
                blips
                    .iter()
                    .map(|(id, blip)| Blip::read(id, blip))
                    .collect()
            })
            .unwrap_or_default();
        let mut threads: Vec<(String, Vec<String>)> = data["threads"]
            .as_object()
            .map(|threads| {
                threads
                    .iter()
                    .map(|(id, thread)| (id.clone(), strings(&thread["blipIds"])))
                    .collect()
            })
            .unwrap_or_default();
        let root = &data["waveletData"]["rootThread"];
        if root.is_object() {
            threads.push((String::new(), strings(&root["blipIds"])));
        }
        let reactions = data["reactions"]
            .as_object()
            .map(|by_blip| {
                by_blip
                    .iter()
                    .flat_map(|(blip, list)| {
                        list.as_array().into_iter().flatten().map(|reaction| {
                            (
                                blip.clone(),
                                reaction["emoji"].as_str().unwrap_or_default().to_owned(),
                                strings(&reaction["by"]),
                            )
                        })
                    })
                    .collect()
            })
            .unwrap_or_default();
        Wave {
            root_blip: data["waveletData"]["rootBlipId"]
                .as_str()
                .unwrap_or_default()
                .to_owned(),
            participants: strings(&data["waveletData"]["participants"]),
            blips,
            threads,
            reactions,
        }
    }

    pub fn blip(&self, id: &str) -> Option<&Blip> {
        self.blips.iter().find(|blip| blip.id == id)
    }

    pub fn blips(&self) -> &[Blip] {
        &self.blips
    }

    /// The messages before `blip` in its thread, nearest first.
    pub fn before_in_thread(&self, blip: &str) -> Vec<&str> {
        self.threads
            .iter()
            .find_map(|(_, ids)| {
                let at = ids.iter().position(|id| id == blip)?;
                Some(ids[..at].iter().rev().map(String::as_str).collect())
            })
            .unwrap_or_default()
    }

    /// Whether the message is in the root thread.
    pub fn at_root(&self, blip: &str) -> bool {
        self.blip(blip)
            .is_some_and(|b| b.parent.is_none() && b.thread.is_empty())
    }

    /// Whether `who` has a thumbs-up on the message.
    pub fn thumbs_up(&self, blip: &str, who: &str) -> bool {
        self.reactions
            .iter()
            .any(|(on, emoji, by)| on == blip && is_thumbs_up(emoji) && by.iter().any(|b| b == who))
    }
}

/// A thumbs-up of any skin tone.
pub fn is_thumbs_up(emoji: &str) -> bool {
    emoji.starts_with('\u{1F44D}')
}

fn random_token() -> String {
    let mut bytes = [0u8; 12];
    getrandom::fill(&mut bytes).expect("random bytes");
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

fn encoded(text: &str) -> String {
    text.bytes()
        .map(|byte| match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' | b'/' => {
                (byte as char).to_string()
            }
            _ => format!("%{byte:02X}"),
        })
        .collect()
}

fn http() -> Result<reqwest::Client> {
    Ok(reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(20))
        .build()?)
}

/// Registers the robot `name` with a person's access token and returns
/// the robot's token.
pub async fn register(url: &str, person_token: &str, name: &str) -> Result<(String, String)> {
    let url = url.trim_end_matches('/');
    let response = http()?
        .post(format!("{url}/robot/register"))
        .bearer_auth(person_token)
        .json(&json!({"name": name, "events": EVENTS}))
        .send()
        .await
        .with_context(|| format!("cannot reach {url}"))?;
    let status = response.status().as_u16();
    let body: Value = response.json().await.unwrap_or_default();
    if status != 201 {
        bail!("{url} did not register the robot ({status}): {body}");
    }
    let field = |name: &str| {
        body[name]
            .as_str()
            .map(str::to_owned)
            .ok_or_else(|| anyhow!("the answer has no {name}"))
    };
    Ok((field("address")?, field("token")?))
}

impl Node {
    pub fn new(url: &str, address: &str, token: &str) -> Result<Node> {
        Ok(Node {
            http: http()?,
            url: url.trim_end_matches('/').to_owned(),
            token: token.to_owned(),
            address: address.to_owned(),
            domain: address.rsplit('@').next().unwrap_or_default().to_owned(),
        })
    }

    /// The robot's own address.
    pub fn address(&self) -> &str {
        &self.address
    }

    fn wavelet(&self, wave: &str) -> String {
        let domain = wave.split('/').next().unwrap_or(&self.domain);
        format!("{domain}/conv+root")
    }

    /// Runs operations; the data of each, or the first error.
    pub async fn rpc(&self, operations: Value) -> Result<Vec<Value>> {
        let response = self
            .http
            .post(format!("{}/robot/rpc", self.url))
            .bearer_auth(&self.token)
            .timeout(Duration::from_secs(60))
            .json(&operations)
            .send()
            .await
            .with_context(|| format!("cannot reach {}", self.url))?;
        let status = response.status().as_u16();
        let text = response.text().await.unwrap_or_default();
        if status != 200 {
            bail!("{} answered {status}: {}", self.url, text.trim());
        }
        let answers: Vec<Value> = serde_json::from_str(&text).context("not a list of answers")?;
        for answer in &answers {
            if let Some(error) = answer.get("error") {
                let message = error["message"].as_str().unwrap_or("unknown error");
                return Err(
                    Refused(format!("the server refused {}: {message}", answer["id"])).into(),
                );
            }
        }
        Ok(answers.into_iter().map(|a| a["data"].clone()).collect())
    }

    fn new_blip(data: &Value) -> Result<String> {
        data["newBlipId"]
            .as_str()
            .map(str::to_owned)
            .ok_or_else(|| anyhow!("the message was not created"))
    }

    fn blip_data(&self, wave: &str, text: &str) -> Value {
        let text = text.replace("\r\n", "\n").replace('\r', "\n");
        json!({"waveId": wave, "waveletId": self.wavelet(wave), "blipId": "TBD_new",
               "content": format!("\n{}", text.trim_end_matches('\n'))})
    }

    /// A new wave with the robot and `participants` on it, a title line
    /// and text; returns (wave, root message).
    pub async fn create_wave(
        &self,
        participants: &[&str],
        title: &str,
        text: &str,
    ) -> Result<(String, String)> {
        let wave = format!("{}/TBD_wave", self.domain);
        let wavelet = format!("{}/conv+root", self.domain);
        let mut all = vec![self.address.as_str()];
        all.extend(participants);
        let title = title.trim().replace('\n', " ");
        let mut content = title.clone();
        if !text.trim().is_empty() {
            content.push('\n');
            content.push_str(text.trim_end());
        }
        let mut operations = vec![
            json!({"id": "create", "method": "robot.createWavelet", "params": {"waveletData": {
                "waveId": wave, "waveletId": wavelet, "rootBlipId": "TBD_blip",
                "participants": all}}}),
            json!({"id": "write", "method": "document.modify", "params": {
                "waveId": wave, "waveletId": wavelet, "blipId": "TBD_blip",
                "modifyAction": {"modifyHow": "INSERT_AFTER", "values": [content]}}}),
        ];
        if !title.is_empty() {
            operations.push(
                json!({"id": "title", "method": "wavelet.setTitle", "params": {
                "waveId": wave, "waveletId": wavelet, "waveletTitle": title}}),
            );
        }
        let data = self.rpc(Value::Array(operations)).await?;
        let text = |name: &str| {
            data[0][name]
                .as_str()
                .map(str::to_owned)
                .ok_or_else(|| anyhow!("the wave was not created"))
        };
        Ok((text("waveId")?, text("blipId")?))
    }

    /// A new message at the end of the wave.
    pub async fn append(&self, wave: &str, text: &str) -> Result<String> {
        let data = self
            .rpc(
                json!([{"id": "append", "method": "wavelet.appendBlip", "params": {
                "waveId": wave, "waveletId": self.wavelet(wave),
                "blipData": self.blip_data(wave, text)}}]),
            )
            .await?;
        Self::new_blip(&data[0])
    }

    /// A reply under a message (a new thread on it), or with `continues`
    /// the next message of the thread the message is in.
    pub async fn reply(
        &self,
        wave: &str,
        blip: &str,
        text: &str,
        continues: bool,
    ) -> Result<String> {
        let method = if continues {
            "blip.continueThread"
        } else {
            "blip.createChild"
        };
        let data = self
            .rpc(json!([{"id": "reply", "method": method, "params": {
                "waveId": wave, "waveletId": self.wavelet(wave), "blipId": blip,
                "blipData": self.blip_data(wave, text)}}]))
            .await?;
        Self::new_blip(&data[0])
    }

    /// Operations that make stretches of a message bold. The ranges are
    /// UTF-16 code units of the message's text, whose first one (0) is
    /// its leading line break.
    fn bold_ops(&self, wave: &str, blip: &str, ranges: &[(usize, usize)]) -> Vec<Value> {
        ranges
            .iter()
            .enumerate()
            .map(|(index, (start, end))| {
                json!({"id": format!("bold{index}"), "method": "document.modify", "params": {
                    "waveId": wave, "waveletId": self.wavelet(wave), "blipId": blip,
                    "range": {"start": start, "end": end},
                    "modifyAction": {"modifyHow": "ANNOTATE",
                                     "annotationKey": "style/fontWeight", "values": ["bold"]}}})
            })
            .collect()
    }

    /// Makes stretches of a message bold.
    pub async fn bold(&self, wave: &str, blip: &str, ranges: &[(usize, usize)]) -> Result<()> {
        if !ranges.is_empty() {
            self.rpc(Value::Array(self.bold_ops(wave, blip, ranges)))
                .await?;
        }
        Ok(())
    }

    /// Puts text at the top of a message, before what is there, with the
    /// stretches `bold` of it (UTF-16 code units of the text) in bold,
    /// and `end`, if any, after what is there.
    pub async fn insert_at_top(
        &self,
        wave: &str,
        blip: &str,
        text: &str,
        bold: &[(usize, usize)],
        end: &str,
    ) -> Result<()> {
        let mut operations = vec![json!({"id": "top", "method": "document.modify", "params": {
            "waveId": wave, "waveletId": self.wavelet(wave), "blipId": blip, "index": 1,
            "modifyAction": {"modifyHow": "INSERT", "values": [text]}}})];
        let shifted: Vec<(usize, usize)> = bold.iter().map(|(s, e)| (s + 1, e + 1)).collect();
        operations.extend(self.bold_ops(wave, blip, &shifted));
        if !end.is_empty() {
            operations.push(json!({"id": "end", "method": "document.modify", "params": {
                "waveId": wave, "waveletId": self.wavelet(wave), "blipId": blip,
                "modifyAction": {"modifyHow": "INSERT_AFTER", "values": [end]}}}));
        }
        self.rpc(Value::Array(operations)).await?;
        Ok(())
    }

    /// Puts texts into a message, each at its place (UTF-16 code units
    /// of the message as it is; the last place first), then makes the
    /// stretches `bold` of the new text bold.
    pub async fn insert_many(
        &self,
        wave: &str,
        blip: &str,
        inserts: &[(usize, String)],
        bold: &[(usize, usize)],
    ) -> Result<()> {
        let mut operations: Vec<Value> = inserts
            .iter()
            .enumerate()
            .map(|(index, (at, text))| {
                json!({"id": format!("put{index}"), "method": "document.modify", "params": {
                    "waveId": wave, "waveletId": self.wavelet(wave), "blipId": blip, "index": at,
                    "modifyAction": {"modifyHow": "INSERT", "values": [text]}}})
            })
            .collect();
        operations.extend(self.bold_ops(wave, blip, bold));
        if !operations.is_empty() {
            self.rpc(Value::Array(operations)).await?;
        }
        Ok(())
    }

    /// Adds text at the end of a message.
    pub async fn append_text(&self, wave: &str, blip: &str, text: &str) -> Result<()> {
        self.rpc(
            json!([{"id": "end", "method": "document.modify", "params": {
            "waveId": wave, "waveletId": self.wavelet(wave), "blipId": blip,
            "modifyAction": {"modifyHow": "INSERT_AFTER", "values": [text]}}}]),
        )
        .await?;
        Ok(())
    }

    pub async fn fetch(&self, wave: &str) -> Result<Wave> {
        let data = self
            .rpc(
                json!([{"id": "fetch", "method": "robot.fetchWave", "params": {
                "waveId": wave, "waveletId": self.wavelet(wave), "returnReactions": true}}]),
            )
            .await?;
        Ok(Wave::read(&data[0]))
    }

    /// Sets the robot's own reaction to a message.
    pub async fn react(&self, wave: &str, blip: &str, emoji: &str) -> Result<()> {
        self.rpc(
            json!([{"id": "react", "method": "blip.setReaction", "params": {
            "waveId": wave, "waveletId": self.wavelet(wave), "blipId": blip, "emoji": emoji}}]),
        )
        .await?;
        Ok(())
    }

    /// Uploads a file for a wave and puts it at the end of a message, on
    /// a line of its own.
    pub async fn attach(&self, wave: &str, blip: &str, name: &str, bytes: Vec<u8>) -> Result<()> {
        let id = format!("{}/{}", self.domain, random_token());
        let form = reqwest::multipart::Form::new()
            .text("attachmentId", id.clone())
            .text("waveRef", wave.to_owned())
            .part(
                "uploadFormElement",
                reqwest::multipart::Part::bytes(bytes).file_name(name.to_owned()),
            );
        let response = self
            .http
            .post(format!("{}/attachment/{}", self.url, encoded(&id)))
            .bearer_auth(&self.token)
            .multipart(form)
            .send()
            .await
            .with_context(|| format!("cannot reach {}", self.url))?;
        let status = response.status().as_u16();
        if status != 200 && status != 201 {
            let reason = response.text().await.unwrap_or_default();
            bail!(
                "the server did not take {name} ({status}): {}",
                reason.trim()
            );
        }
        let place = |id_of_op: &str, element: Value| {
            json!({"id": id_of_op, "method": "document.modify", "params": {
                "waveId": wave, "waveletId": self.wavelet(wave), "blipId": blip,
                "modifyAction": {"modifyHow": "INSERT_AFTER", "elements": [element]}}})
        };
        self.rpc(json!([
            place("line", json!({"type": "LINE", "properties": {}})),
            place(
                "file",
                json!({"type": "ATTACHMENT",
                                 "properties": {"attachmentId": id, "caption": name}})
            ),
        ]))
        .await?;
        Ok(())
    }

    /// The bytes of an attachment, and the name the server gives it.
    pub async fn download(&self, id: &str) -> Result<(Option<String>, Vec<u8>)> {
        let response = self
            .http
            .get(format!("{}/attachment/{}", self.url, encoded(id)))
            .bearer_auth(&self.token)
            .send()
            .await
            .with_context(|| format!("cannot reach {}", self.url))?;
        let status = response.status().as_u16();
        if status != 200 {
            bail!("cannot read the attachment {id} ({status})");
        }
        let name = response
            .headers()
            .get(reqwest::header::CONTENT_DISPOSITION)
            .and_then(|value| value.to_str().ok())
            .and_then(disposition_name);
        Ok((name, response.bytes().await?.to_vec()))
    }

    /// Listens on the event stream for good, connecting again when it
    /// ends. Returns when nobody reads `heard` any more.
    pub async fn listen(&self, heard: mpsc::Sender<Heard>) {
        let mut wait = Duration::from_secs(1);
        loop {
            match self.listen_once(&heard).await {
                Ok(true) => return,
                Ok(false) => {
                    tracing::info!("the event stream ended; connecting again");
                    wait = Duration::from_secs(1);
                }
                Err(error) => {
                    tracing::warn!("event stream: {error:#}");
                    wait = (wait * 2).min(Duration::from_secs(60));
                }
            }
            tokio::time::sleep(wait).await;
        }
    }

    /// One connection; true when the reader is gone.
    async fn listen_once(&self, heard: &mpsc::Sender<Heard>) -> Result<bool> {
        let response = self
            .http
            .get(format!("{}/robot/events", self.url))
            .bearer_auth(&self.token)
            .send()
            .await
            .with_context(|| format!("cannot reach {}", self.url))?;
        if response.status() != 200 {
            bail!("{} answered {}", self.url, response.status());
        }
        if heard.send(Heard::Connected).await.is_err() {
            return Ok(true);
        }
        let mut stream = response.bytes_stream();
        let mut buffer: Vec<u8> = Vec::new();
        // The server sends a keep-alive every 15 s.
        while let Some(chunk) = tokio::time::timeout(Duration::from_secs(90), stream.next())
            .await
            .context("the stream went quiet")?
        {
            buffer.extend_from_slice(&chunk?);
            while let Some(end) = buffer.windows(2).position(|w| w == b"\n\n") {
                let event: Vec<u8> = buffer.drain(..end + 2).collect();
                let event = String::from_utf8_lossy(&event);
                let data: Vec<&str> = event
                    .lines()
                    .filter_map(|line| line.strip_prefix("data:"))
                    .map(|data| data.strip_prefix(' ').unwrap_or(data))
                    .collect();
                if data.is_empty() {
                    continue;
                }
                match serde_json::from_str::<Value>(&data.join("\n")) {
                    Ok(bundle) => {
                        if heard.send(Heard::Bundle(bundle)).await.is_err() {
                            return Ok(true);
                        }
                    }
                    Err(error) => tracing::warn!("an event that is not JSON: {error}"),
                }
            }
        }
        Ok(false)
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

fn base_name(name: &str) -> Option<String> {
    let name = name.rsplit(['/', '\\']).next().unwrap_or("").trim();
    (!name.is_empty() && name != "." && name != "..").then(|| name.to_owned())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn approval_covers_version_recipients_body_and_attachments() {
        let mut data = json!({"lastModifiedTime": 10, "version": 42, "content": "TO: a@x\n\nHi",
            "elements":{"9":{"type":"ATTACHMENT","properties":{"attachmentId":"file","caption":"name"}}}});
        let event = json!({"timestamp": 11});
        let approved = Blip::approved("b", &data, &event).unwrap();
        assert!(Blip::read("b", &data).matches_approval(&approved));
        for change in [
            json!({"version":43}),
            json!({"content":"TO: b@x\n\nHi"}),
            json!({"content":"TO: a@x\n\nBye"}),
            json!({"elements":{}}),
        ] {
            let mut changed = data.clone();
            for (key, value) in change.as_object().unwrap() {
                changed[key] = value.clone();
            }
            assert!(!Blip::read("b", &changed).matches_approval(&approved));
        }
        data["elements"]["9"]["properties"]["attachmentId"] = json!("other");
        assert!(!Blip::read("b", &data).matches_approval(&approved));
        for time in [11, 12] {
            data["lastModifiedTime"] = json!(time);
            assert!(Blip::approved("b", &data, &event).is_none());
        }
        assert!(Blip::approved("b", &Value::Null, &event).is_none());
    }

    #[test]
    fn thumbs_of_every_tone() {
        assert!(is_thumbs_up("👍"));
        assert!(is_thumbs_up("👍🏽"));
        assert!(!is_thumbs_up("👎"));
        assert!(!is_thumbs_up(""));
    }

    #[test]
    fn names_of_files() {
        assert_eq!(
            disposition_name("attachment; filename=\"a b.txt\"").as_deref(),
            Some("a b.txt")
        );
        assert_eq!(
            disposition_name("attachment; filename=\"x\"; filename*=UTF-8''%C3%A4.txt").as_deref(),
            Some("ä.txt")
        );
        assert_eq!(disposition_name("attachment"), None);
    }
}
