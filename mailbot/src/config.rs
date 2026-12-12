//! The configuration file (TOML). Secrets are not in it: it names the
//! files they are read from.

use std::path::{Path, PathBuf};

use anyhow::{Context, Result, bail};
use serde::Deserialize;

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Config {
    pub node: Node,
    /// Where the robot keeps its state (SQLite).
    #[serde(default = "default_database")]
    pub database: PathBuf,
    /// Seconds between a thumbs-up and the sending; removing the
    /// thumbs-up in that time cancels.
    #[serde(default = "default_undo")]
    pub undo_seconds: u64,
    /// Larger attachments of incoming mail are named, not uploaded.
    #[serde(default = "default_max_attachment")]
    pub max_attachment_bytes: u64,
    #[serde(default, rename = "mailbox")]
    pub mailboxes: Vec<Mailbox>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Node {
    /// The server, like `https://rsntr.net`.
    pub url: String,
    /// The robot's address, like `mail@rsntr.net`.
    pub address: String,
    /// The file with the robot's token (`mailbot register` writes it).
    pub token_file: PathBuf,
}

/// How mail is laid out in waves.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum Mode {
    /// A wave per mail thread; every mail is a message at the root.
    WavePerThread,
    /// One wave for the mailbox; the first mail of a thread is a message
    /// at the root and the rest of the thread is under it.
    SingleWave,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Mailbox {
    /// The person the mail is for. Only their thumbs-up sends.
    pub owner: String,
    /// The mail address, used as `From`.
    pub address: String,
    /// The name beside the address in `From`.
    #[serde(default)]
    pub name: String,
    #[serde(default = "default_mode")]
    pub mode: Mode,
    pub imap: Option<Imap>,
    pub smtp: Smtp,
    #[serde(default = "default_inbox")]
    pub inbox_folder: String,
    /// The folder of sent mail; empty to neither read nor write one.
    #[serde(default = "default_sent")]
    pub sent_folder: String,
    /// Whether a copy of sent mail is put into `sent_folder`. Turn it off
    /// where the mail server does that itself (Gmail).
    #[serde(default = "yes")]
    pub save_sent: bool,
    /// On the first start, also bring the mail of this many days back.
    #[serde(default)]
    pub backfill_days: u32,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Tls {
    /// TLS from the first byte (IMAP 993, SMTP 465).
    Implicit,
    /// STARTTLS (SMTP 587). Not for IMAP.
    Starttls,
    /// No encryption: for tests and local servers only.
    None,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Imap {
    pub host: String,
    #[serde(default = "default_imap_port")]
    pub port: u16,
    #[serde(default = "default_tls")]
    pub tls: Tls,
    pub user: String,
    pub password_file: PathBuf,
    /// Seconds between looks at the folders, and the longest wait in IDLE.
    #[serde(default = "default_poll")]
    pub poll_seconds: u64,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Smtp {
    pub host: String,
    #[serde(default = "default_smtp_port")]
    pub port: u16,
    #[serde(default = "default_tls")]
    pub tls: Tls,
    /// Empty to send without signing in.
    #[serde(default)]
    pub user: String,
    pub password_file: Option<PathBuf>,
}

fn default_database() -> PathBuf {
    "mailbot.db".into()
}
fn default_undo() -> u64 {
    10
}
fn default_max_attachment() -> u64 {
    25 * 1024 * 1024
}
fn default_mode() -> Mode {
    Mode::WavePerThread
}
fn default_inbox() -> String {
    "INBOX".to_owned()
}
fn default_sent() -> String {
    "Sent".to_owned()
}
fn yes() -> bool {
    true
}
fn default_imap_port() -> u16 {
    993
}
fn default_smtp_port() -> u16 {
    465
}
fn default_tls() -> Tls {
    Tls::Implicit
}
fn default_poll() -> u64 {
    300
}

impl Config {
    pub fn load(path: &Path) -> Result<Config> {
        let text = std::fs::read_to_string(path)
            .with_context(|| format!("cannot read {}", path.display()))?;
        let config: Config =
            toml::from_str(&text).with_context(|| format!("in {}", path.display()))?;
        config.check()?;
        Ok(config)
    }

    pub fn check(&self) -> Result<()> {
        if !self.node.address.contains('@') {
            bail!("node.address must be the robot's address, like mail@example.com");
        }
        let mut addresses = std::collections::HashSet::new();
        for mailbox in &self.mailboxes {
            if !addresses.insert(mailbox.address.to_ascii_lowercase()) {
                bail!("duplicate mailbox {}", mailbox.address);
            }
            if !mailbox.owner.contains('@') || !mailbox.address.contains('@') {
                bail!("a mailbox needs an owner and an address, both with an @");
            }
            if mailbox
                .imap
                .as_ref()
                .is_some_and(|i| i.tls == Tls::Starttls)
            {
                bail!(
                    "{}: STARTTLS is not there for IMAP; use implicit TLS",
                    mailbox.address
                );
            }
        }
        Ok(())
    }

    /// The domain of the server, from the robot's address.
    pub fn domain(&self) -> &str {
        self.node.address.rsplit('@').next().unwrap_or_default()
    }
}

/// A secret from the file that holds it, without the line end.
pub fn secret(path: &Path) -> Result<String> {
    let text =
        std::fs::read_to_string(path).with_context(|| format!("cannot read {}", path.display()))?;
    Ok(text.trim_end_matches(['\r', '\n']).to_owned())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_example_file_is_valid() {
        let config: Config = toml::from_str(include_str!("../mailbot.toml.example")).unwrap();
        config.check().unwrap();
        assert_eq!(config.domain(), "example.com");
        assert_eq!(config.mailboxes.len(), 2);
        assert_eq!(config.mailboxes[0].mode, Mode::WavePerThread);
        assert_eq!(config.mailboxes[1].mode, Mode::SingleWave);
    }
}
