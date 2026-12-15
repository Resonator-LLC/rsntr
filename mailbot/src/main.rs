//! `mailbot`: the robot that bridges e-mail and Resonator.

use std::path::PathBuf;
use std::process::ExitCode;
use std::sync::Arc;
use std::time::Duration;

use anyhow::{Context, Result, bail};
use clap::{Parser, Subcommand};
use resonator_mailbot::accounts::{AccountStore, ConfigAccounts};
use resonator_mailbot::bridge::{Bridge, Workers};
use resonator_mailbot::config::{Config, secret};
use resonator_mailbot::imap;
use resonator_mailbot::node::{self, Heard, Node};
use resonator_mailbot::store::Store;

#[derive(Parser)]
#[command(
    name = "mailbot",
    version,
    about = "Bridges e-mail and Resonator waves"
)]
struct Cli {
    /// The configuration file.
    #[arg(long, env = "MAILBOT_CONFIG", default_value = "mailbot.toml")]
    config: PathBuf,
    #[command(subcommand)]
    command: Option<Command>,
}

#[derive(Subcommand)]
enum Command {
    /// Bridges mail until stopped (the default).
    Run,
    /// Registers the robot on the server and writes its token to the
    /// token file of the configuration.
    Register {
        /// A file with a personal access token (read and write) of the
        /// person the robot belongs to.
        #[arg(long)]
        person_token_file: PathBuf,
    },
    /// Lists the mail that could not be delivered. Stop the robot
    /// first: the database is its alone while it runs.
    Failed,
    /// Has mail that was set aside tried again at the next start: all
    /// of it, or what the options name. Stop the robot first.
    Retry {
        /// Only mail of this mailbox (its address).
        #[arg(long)]
        mailbox: Option<String>,
        /// Only the mail with this UID.
        #[arg(long)]
        uid: Option<u32>,
    },
}

/// How long a draft is left alone after a change before the robot puts
/// its TO, CC, BCC and SUBJECT lines right.
const SETTLE: Duration = Duration::from_secs(3);

#[tokio::main]
async fn main() -> ExitCode {
    tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| tracing_subscriber::EnvFilter::new("info")),
        )
        .init();
    let cli = Cli::parse();
    let result = match cli.command.unwrap_or(Command::Run) {
        Command::Run => run(&cli.config).await,
        Command::Register { person_token_file } => register(&cli.config, &person_token_file).await,
        Command::Failed => failed(&cli.config),
        Command::Retry { mailbox, uid } => retry(&cli.config, mailbox.as_deref(), uid),
    };
    match result {
        Ok(()) => ExitCode::SUCCESS,
        Err(error) => {
            eprintln!("mailbot: {error:#}");
            ExitCode::FAILURE
        }
    }
}

async fn register(config: &std::path::Path, person_token_file: &std::path::Path) -> Result<()> {
    let config = Config::load(config)?;
    let name = config.node.address.split('@').next().unwrap_or_default();
    let person = secret(person_token_file)?;
    let (address, token) = node::register(&config.node.url, &person, name).await?;
    if address != config.node.address {
        bail!(
            "the server named the robot {address}, the configuration says {}",
            config.node.address
        );
    }
    write_secret(&config.node.token_file, &token)?;
    println!(
        "{address} is registered; its token is in {}",
        config.node.token_file.display()
    );
    Ok(())
}

/// Writes a secret to a file only its owner can read.
fn write_secret(path: &std::path::Path, secret: &str) -> Result<()> {
    use std::io::Write;
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create(true).truncate(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file = options
        .open(path)
        .with_context(|| format!("cannot write {}", path.display()))?;
    writeln!(file, "{secret}")?;
    Ok(())
}

fn failed(config: &std::path::Path) -> Result<()> {
    let store = Store::open(&Config::load(config)?.database)?;
    let failures = store.failures()?;
    if failures.is_empty() {
        println!("no mail failed");
    }
    for one in failures {
        println!(
            "{} {} uid {} (uidvalidity {}): {}, {} tries, last at {} (Unix time): {}",
            one.mailbox,
            one.folder,
            one.uid,
            one.uid_validity,
            if one.quarantined {
                "set aside"
            } else {
                "being tried"
            },
            one.attempts,
            one.at,
            one.error
        );
    }
    Ok(())
}

fn retry(config: &std::path::Path, mailbox: Option<&str>, uid: Option<u32>) -> Result<()> {
    let store = Store::open(&Config::load(config)?.database)?;
    let count = store.retry_failures(mailbox, uid)?;
    println!("{count} mail(s) are tried again at the next start");
    Ok(())
}

async fn run(config: &std::path::Path) -> Result<()> {
    let config = Config::load(config)?;
    if config.mailboxes.is_empty() {
        bail!("the configuration names no mailbox");
    }
    let token = secret(&config.node.token_file)?;
    let node = Node::new(&config.node.url, &config.node.address, &token)?;
    let store = Arc::new(Store::open(&config.database)?);
    let accounts = ConfigAccounts(config.mailboxes.clone());
    let aside = store.failures()?.iter().filter(|f| f.quarantined).count();
    if aside > 0 {
        tracing::warn!("{aside} mail(s) are set aside; see `mailbot failed`");
    }
    // Each mailbox has its own worker and backlog so a slow delivery or
    // upload does not hold up the event stream for the other mailboxes.
    let mut workers = Workers::default();
    for mailbox in accounts.mailboxes() {
        let bridge = Bridge::new(
            node.clone(),
            store.clone(),
            mailbox.clone(),
            Duration::from_secs(config.undo_seconds),
            SETTLE,
            config.max_attachment_bytes,
        );
        workers.add(bridge.clone());
        if mailbox.imap.is_some() {
            tokio::spawn(imap::watch(mailbox, store.clone(), move |raw: Vec<u8>| {
                let bridge = bridge.clone();
                async move { bridge.deliver(&raw).await }
            }));
        }
    }
    let (heard, mut hears) = tokio::sync::mpsc::channel(64);
    tokio::spawn(async move { node.listen(heard).await });
    tracing::info!(robot = %config.node.address, "mailbot runs");
    loop {
        tokio::select! {
            heard = hears.recv() => match heard {
                // Handing over never waits for a worker.
                Some(Heard::Connected) => workers.connected()?,
                Some(Heard::Bundle(bundle)) => {
                    if let Some(address) = destination(&store, &accounts, &bundle)? {
                        workers.send(&address, Heard::Bundle(bundle))?;
                    }
                }
                None => bail!("the event stream is gone"),
            },
            _ = tokio::signal::ctrl_c() => return Ok(()),
        }
    }
}

/// Existing waves always belong to their original mailbox. For a new
/// wave the first mailbox of the owner who added the robot wins.
fn destination(
    store: &Store,
    accounts: &dyn AccountStore,
    bundle: &serde_json::Value,
) -> Result<Option<String>> {
    let Some(wave) = bundle["wavelet"]["waveId"].as_str() else {
        return Ok(None);
    };
    if let Some((address, _)) = store.wave(wave)? {
        return Ok(Some(address));
    }
    Ok(bundle["events"]
        .as_array()
        .into_iter()
        .flatten()
        .find_map(|event| {
            let owner = event["modifiedBy"].as_str()?;
            accounts
                .of_owner(owner)
                .into_iter()
                .next()
                .map(|mailbox| mailbox.address)
        }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn replies_stay_on_the_original_mailbox() {
        let store = Store::in_memory().unwrap();
        let config: Config = toml::from_str(include_str!("../mailbot.toml.example")).unwrap();
        let mut accounts = ConfigAccounts(config.mailboxes);
        let owner = accounts.0[0].owner.clone();
        accounts.0[1].owner = owner.clone();
        let bundle = json!({"wavelet":{"waveId":"w"}, "events":[{"modifiedBy":owner}]});
        assert_eq!(
            destination(&store, &accounts, &bundle).unwrap(),
            Some(accounts.0[0].address.clone())
        );
        store
            .add_wave("w", &accounts.0[1].address, "thread")
            .unwrap();
        assert_eq!(
            destination(&store, &accounts, &bundle).unwrap(),
            Some(accounts.0[1].address.clone())
        );
    }
}
