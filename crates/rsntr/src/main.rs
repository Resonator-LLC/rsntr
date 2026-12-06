//! `rsntr`: Resonator from the terminal. Signs in to any Resonator server
//! and reads and writes waves through its MCP tools; the files attached in
//! them go over `/attachment`.

mod client;
mod config;

use std::io::{IsTerminal, Read};
use std::path::PathBuf;
use std::process::ExitCode;

use anyhow::{Context, Result, bail};
use clap::{Parser, Subcommand};
use serde_json::{Value, json};

use config::Account;

#[derive(Parser)]
#[command(
    name = "rsntr",
    version,
    about = "Resonator from the terminal: read and write waves on any Resonator server",
    after_help = "Sign in once with `rsntr login you@rsntr.net`. Scripts and agents can \
                  skip that and set RSNTR_SERVER and RSNTR_TOKEN instead.\n\
                  Wave ids look like rsntr.net/w+abc123; on your own server `abc123` is enough.\n\
                  `rsntr read` marks what it shows read (--keep-unread does not) and marks \
                  blips you had not read (new). It lists the files attached in a blip with \
                  their ids: `rsntr download <id>` saves one, `rsntr attach <wave> <file>` adds one."
)]
struct Cli {
    /// Print the server's JSON instead of a summary.
    #[arg(long, global = true)]
    json: bool,
    #[command(subcommand)]
    command: Command,
}

#[derive(Subcommand)]
enum Command {
    /// Sign in and keep an access token for this computer.
    Login {
        /// Your address, like you@rsntr.net.
        address: String,
        /// The server, if not https://<your domain>.
        #[arg(long)]
        server: Option<String>,
        /// Read the password from stdin instead of asking for it.
        #[arg(long)]
        password_stdin: bool,
    },
    /// Forget the access token kept on this computer.
    Logout,
    /// Show the account in use.
    Whoami,
    /// The waves in your inbox.
    Inbox {
        #[arg(short = 'n', long, default_value_t = 20)]
        limit: u32,
    },
    /// The waves with something you have not read.
    Unread {
        #[arg(short = 'n', long, default_value_t = 20)]
        limit: u32,
    },
    /// Search waves, with the web client's queries (in:inbox, with:bob@...,
    /// words).
    Search {
        #[arg(required = true)]
        query: Vec<String>,
        #[arg(short = 'n', long, default_value_t = 20)]
        limit: u32,
    },
    /// Read a wave, then mark it read. Blips you had not read yet are
    /// marked (new).
    Read {
        #[arg(allow_hyphen_values = true)]
        wave: String,
        /// Only this blip (it alone is marked read).
        #[arg(long, allow_hyphen_values = true, conflicts_with = "thread")]
        blip: Option<String>,
        /// Only this thread, with its replies (nothing is marked read).
        #[arg(long, allow_hyphen_values = true)]
        thread: Option<String>,
        /// Leave it unread.
        #[arg(long)]
        keep_unread: bool,
        /// Marking read is the default now; kept so old scripts still run.
        #[arg(long, hide = true, conflicts_with = "keep_unread")]
        mark_read: bool,
        /// Most characters to show; a longer wave loses blips in the
        /// middle, with markers. The server allows up to 1000000 (older
        /// servers: their limit for tool results, 20000 by default).
        #[arg(long, default_value_t = 1_000_000)]
        max_chars: u64,
    },
    /// Start a wave.
    New {
        title: String,
        /// The text of the first blip (else stdin, if it is not a terminal).
        #[arg(short, long)]
        message: Option<String>,
        /// Someone to add; repeat for more.
        #[arg(short, long = "with")]
        with: Vec<String>,
    },
    /// Write in a wave: at its end, or as a reply to one of its blips.
    Reply {
        #[arg(allow_hyphen_values = true)]
        wave: String,
        /// The blip to reply to (from `rsntr read`).
        #[arg(allow_hyphen_values = true)]
        blip: Option<String>,
        /// The text (else stdin, if it is not a terminal).
        #[arg(short, long)]
        message: Option<String>,
        /// Go on in the blip's thread, right after it, instead of starting
        /// a reply thread under it.
        #[arg(long = "continue", requires = "blip", conflicts_with = "after")]
        continue_thread: bool,
        /// Reply inside the blip's text, right after these words (quoted
        /// exactly as in the blip).
        #[arg(long, requires = "blip")]
        after: Option<String>,
    },
    /// Change a blip's text: replace words in it, or add to its end.
    Edit {
        #[arg(allow_hyphen_values = true)]
        wave: String,
        #[arg(allow_hyphen_values = true)]
        blip: String,
        /// The words to replace (the first time they occur).
        #[arg(long, requires = "replace", conflicts_with = "append")]
        find: Option<String>,
        /// What to put instead.
        #[arg(long, requires = "find")]
        replace: Option<String>,
        /// Replace every time the words occur.
        #[arg(long, requires = "find")]
        all: bool,
        /// Text to add at the blip's end; a leading \n starts a new line.
        #[arg(long, allow_hyphen_values = true)]
        append: Option<String>,
    },
    /// Delete a blip, with its replies.
    Delete {
        #[arg(allow_hyphen_values = true)]
        wave: String,
        #[arg(allow_hyphen_values = true)]
        blip: String,
    },
    /// Rename a wave.
    Title {
        #[arg(allow_hyphen_values = true)]
        wave: String,
        title: String,
    },
    /// Add someone to a wave.
    Add {
        #[arg(allow_hyphen_values = true)]
        wave: String,
        address: String,
    },
    /// Remove someone from a wave.
    Remove {
        #[arg(allow_hyphen_values = true)]
        wave: String,
        address: String,
    },
    /// React to a blip with an emoji, or take your reaction away.
    React {
        #[arg(allow_hyphen_values = true)]
        wave: String,
        #[arg(allow_hyphen_values = true)]
        blip: String,
        /// One emoji.
        emoji: String,
        /// Take the reaction away.
        #[arg(long)]
        remove: bool,
    },
    /// Mark a wave, or one blip of it, read.
    MarkRead {
        #[arg(allow_hyphen_values = true)]
        wave: String,
        #[arg(allow_hyphen_values = true)]
        blip: Option<String>,
    },
    /// Attach files to a wave: in a new blip at its end, or in one of its
    /// blips.
    Attach {
        #[arg(allow_hyphen_values = true)]
        wave: String,
        /// The files to attach.
        #[arg(required = true)]
        files: Vec<PathBuf>,
        /// The blip to put them in (from `rsntr read`), instead of a new one.
        #[arg(long, allow_hyphen_values = true, conflicts_with = "message")]
        to: Option<String>,
        /// The text of the new blip, before the files.
        #[arg(short, long)]
        message: Option<String>,
    },
    /// Save a file attached in a wave (its id is in `rsntr read`).
    Download {
        /// The attachment id, like rsntr.net/abc123.
        id: String,
        /// Where to save it; else in this folder, under the file's name.
        #[arg(short, long)]
        output: Option<PathBuf>,
        /// Overwrite a file that is there already.
        #[arg(long)]
        force: bool,
        /// The wave it is in: needed only for a file of a wave of another
        /// server that this server has not fetched yet.
        #[arg(long, allow_hyphen_values = true)]
        wave: Option<String>,
    },
    /// Call any of the server's MCP tools with JSON arguments.
    Tool {
        name: String,
        #[arg(default_value = "{}")]
        arguments: String,
    },
}

fn main() -> ExitCode {
    let cli = Cli::parse();
    let runtime = match tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
    {
        Ok(runtime) => runtime,
        Err(error) => {
            eprintln!("rsntr: {error}");
            return ExitCode::FAILURE;
        }
    };
    match runtime.block_on(run(cli)) {
        Ok(code) => code,
        Err(error) => {
            eprintln!("rsntr: {error:#}");
            ExitCode::FAILURE
        }
    }
}

async fn run(cli: Cli) -> Result<ExitCode> {
    let path = config::path()?;
    let account = || config::load(&path);
    let json = cli.json;
    let (tool, arguments, account) = match cli.command {
        Command::Login {
            address,
            server,
            password_stdin,
        } => {
            let server = match server {
                Some(server) => server.trim_end_matches('/').to_owned(),
                None => client::server_of(&address)?,
            };
            let password = if password_stdin {
                let mut password = String::new();
                std::io::stdin().read_to_string(&mut password)?;
                password.trim_end_matches(['\r', '\n']).to_owned()
            } else {
                rpassword::prompt_password(format!("Password for {address}: "))?
            };
            let token = client::sign_in(&server, &address, &password, &token_name()).await?;
            config::save(
                &path,
                &Account {
                    server: server.clone(),
                    address: address.clone(),
                    token,
                },
            )?;
            println!("Signed in to {server} as {address}.");
            return Ok(ExitCode::SUCCESS);
        }
        Command::Logout => {
            if config::remove(&path)? {
                println!(
                    "Forgot the access token. Revoke it in the web client's settings to end it \
                     on the server too."
                );
            } else {
                println!("Not signed in.");
            }
            return Ok(ExitCode::SUCCESS);
        }
        Command::Whoami => {
            let account = account()?;
            if account.address.is_empty() {
                println!("A token for {} (from RSNTR_TOKEN)", account.server);
            } else {
                println!("{} on {}", account.address, account.server);
            }
            return Ok(ExitCode::SUCCESS);
        }
        Command::Inbox { limit } => (
            "search_waves",
            json!({"query": "in:inbox", "limit": limit}),
            account()?,
        ),
        Command::Unread { limit } => ("list_unread", json!({"limit": limit}), account()?),
        Command::Search { query, limit } => (
            "search_waves",
            json!({"query": query.join(" "), "limit": limit}),
            account()?,
        ),
        Command::Read {
            wave,
            blip,
            thread,
            keep_unread,
            mark_read: _,
            max_chars,
        } => {
            let account = account()?;
            let wave = wave_id(&account, &wave);
            let mut arguments = json!({"wave_id": wave, "max_chars": max_chars});
            let mut mark = json!({"wave_id": wave});
            if let Some(blip) = &blip {
                arguments["blip_id"] = json!(blip_id(blip));
                mark["blip_id"] = json!(blip_id(blip));
            }
            if let Some(thread) = &thread {
                arguments["thread_id"] = json!(thread);
            }
            let code = show(&account, "read_wave", arguments, json).await?;
            if !keep_unread && thread.is_none() && code == ExitCode::SUCCESS {
                let result = client::call(&account, "mark_read", mark).await?;
                if result.is_error {
                    bail!("{}", result.text);
                }
            }
            return Ok(code);
        }
        Command::New {
            title,
            message,
            with,
        } => {
            let mut arguments = json!({"title": title, "participants": with});
            if let Some(text) = text(message, false)? {
                arguments["text"] = Value::String(text);
            }
            ("create_wave", arguments, account()?)
        }
        Command::Reply {
            wave,
            blip,
            message,
            continue_thread,
            after,
        } => {
            let account = account()?;
            let wave = wave_id(&account, &wave);
            let text = text(message, true)?.unwrap_or_default();
            match (blip, after) {
                (Some(blip), Some(after)) => (
                    "inline_reply",
                    json!({"wave_id": wave, "blip_id": blip_id(&blip), "after_text": after,
                           "text": text}),
                    account,
                ),
                (Some(blip), None) => (
                    "reply_to_blip",
                    json!({"wave_id": wave, "blip_id": blip_id(&blip), "text": text,
                           "continue_thread": continue_thread}),
                    account,
                ),
                (None, _) => (
                    "append_blip",
                    json!({"wave_id": wave, "text": text}),
                    account,
                ),
            }
        }
        Command::Edit {
            wave,
            blip,
            find,
            replace,
            all,
            append,
        } => {
            let account = account()?;
            let wave = wave_id(&account, &wave);
            let mut arguments = json!({"wave_id": wave, "blip_id": blip_id(&blip)});
            match (find, replace, append) {
                (Some(find), Some(replace), None) => {
                    arguments["find"] = json!(find);
                    arguments["replace_with"] = json!(replace);
                    arguments["replace_all"] = json!(all);
                }
                (None, None, Some(append)) => arguments["append"] = json!(append),
                _ => bail!("give --find and --replace, or --append"),
            }
            ("edit_blip", arguments, account)
        }
        Command::Delete { wave, blip } => {
            let account = account()?;
            let wave = wave_id(&account, &wave);
            (
                "delete_blip",
                json!({"wave_id": wave, "blip_id": blip_id(&blip)}),
                account,
            )
        }
        Command::Title { wave, title } => {
            let account = account()?;
            let wave = wave_id(&account, &wave);
            (
                "set_title",
                json!({"wave_id": wave, "title": title}),
                account,
            )
        }
        Command::Add { wave, address } => {
            let account = account()?;
            let wave = wave_id(&account, &wave);
            (
                "add_participant",
                json!({"wave_id": wave, "address": address}),
                account,
            )
        }
        Command::Remove { wave, address } => {
            let account = account()?;
            let wave = wave_id(&account, &wave);
            (
                "remove_participant",
                json!({"wave_id": wave, "address": address}),
                account,
            )
        }
        Command::React {
            wave,
            blip,
            emoji,
            remove,
        } => {
            let account = account()?;
            let wave = wave_id(&account, &wave);
            (
                "react",
                json!({"wave_id": wave, "blip_id": blip_id(&blip), "emoji": emoji, "remove": remove}),
                account,
            )
        }
        Command::MarkRead { wave, blip } => {
            let account = account()?;
            let wave = wave_id(&account, &wave);
            let mut arguments = json!({"wave_id": wave});
            if let Some(blip) = blip {
                arguments["blip_id"] = json!(blip_id(&blip));
            }
            ("mark_read", arguments, account)
        }
        Command::Attach {
            wave,
            files,
            to,
            message,
        } => {
            let account = account()?;
            let wave = wave_id(&account, &wave);
            // All of them go into one blip: the one given, or the new one
            // the first file makes.
            let mut blip = to.map(|blip| blip_id(&blip));
            let mut text = message;
            let mut last = String::new();
            for path in &files {
                let name = path
                    .file_name()
                    .and_then(|name| name.to_str())
                    .with_context(|| format!("{} has no file name", path.display()))?
                    .to_owned();
                let bytes = std::fs::read(path)
                    .with_context(|| format!("cannot read {}", path.display()))?;
                let id = format!("{}/{}", account.domain(), random_token()?);
                client::upload(&account, &id, &wave, &name, bytes).await?;
                let mut arguments = json!({"wave_id": wave, "attachment_id": id});
                if let Some(blip) = &blip {
                    arguments["blip_id"] = json!(blip);
                } else if let Some(text) = text.take() {
                    arguments["text"] = json!(text);
                }
                let result = client::call(&account, "attach_file", arguments).await?;
                if result.is_error {
                    bail!(
                        "{name} was uploaded but not put into the wave: {}",
                        result.text
                    );
                }
                let placed: Value = serde_json::from_str(&result.text).unwrap_or(Value::Null);
                if let Some(placed) = placed["blip_id"].as_str() {
                    blip = Some(placed.to_owned());
                }
                if !json {
                    println!(
                        "Attached {name} to {} (id {id})",
                        blip.as_deref().unwrap_or("the wave")
                    );
                }
                last = result.text;
            }
            if json {
                println!("{last}");
            }
            return Ok(ExitCode::SUCCESS);
        }
        Command::Download {
            id,
            output,
            force,
            wave,
        } => {
            let account = account()?;
            let wave = wave.map(|wave| wave_id(&account, &wave));
            let saved =
                client::download(&account, &id, wave.as_deref(), output.as_deref(), force).await?;
            if json {
                println!(
                    "{}",
                    json!({"path": saved.path.display().to_string(), "size": saved.size})
                );
            } else {
                println!("Saved {} ({} bytes)", saved.path.display(), saved.size);
            }
            return Ok(ExitCode::SUCCESS);
        }
        Command::Tool { name, arguments } => {
            let arguments: Value =
                serde_json::from_str(&arguments).context("the arguments are not JSON")?;
            let account = account()?;
            return show(&account, &name, arguments, true).await;
        }
    };
    show(&account, tool, arguments, json).await
}

/// Calls a tool and prints its result: as the server sent it with
/// `--json` (or when it is not JSON), else summarised.
async fn show(account: &Account, tool: &str, arguments: Value, json: bool) -> Result<ExitCode> {
    let result = client::call(account, tool, arguments).await?;
    if result.is_error {
        eprintln!("rsntr: {}", result.text);
        return Ok(ExitCode::FAILURE);
    }
    match serde_json::from_str::<Value>(&result.text) {
        Ok(value) if !json => print!("{}", summary(&value)),
        _ => println!("{}", result.text),
    }
    Ok(ExitCode::SUCCESS)
}

/// A tool's JSON result for people: a line per wave of a list, the new
/// ids of a write.
fn summary(value: &Value) -> String {
    let mut out = String::new();
    match value {
        Value::Array(waves) if waves.is_empty() => out.push_str("No waves.\n"),
        Value::Array(waves) => {
            for wave in waves {
                let title = match wave["title"].as_str() {
                    Some(title) if !title.is_empty() => title,
                    _ => wave["snippet"].as_str().unwrap_or(""),
                };
                let unread = wave["unread"].as_u64().unwrap_or(0);
                let mark = if unread > 0 {
                    format!("{unread:>3} new")
                } else {
                    "       ".to_owned()
                };
                out.push_str(&format!(
                    "{mark}  {:<40}  {}\n",
                    clip(title, 40),
                    wave["wave_id"].as_str().unwrap_or("")
                ));
            }
        }
        Value::Object(fields) if fields.is_empty() || value == &json!({"ok": true}) => {
            out.push_str("Done.\n");
        }
        Value::Object(fields) => {
            for (key, value) in fields {
                let value = value
                    .as_str()
                    .map_or_else(|| value.to_string(), str::to_owned);
                out.push_str(&format!("{key}: {value}\n"));
            }
        }
        other => out.push_str(&format!("{other}\n")),
    }
    out
}

/// At most `width` characters of one line of `text`.
fn clip(text: &str, width: usize) -> String {
    let line = text.lines().next().unwrap_or("");
    if line.chars().count() <= width {
        return line.to_owned();
    }
    let mut clipped: String = line.chars().take(width - 3).collect();
    clipped.push_str("...");
    clipped
}

/// A wave id in full: `abc123` and `w+abc123` are waves of the account's
/// own domain.
fn wave_id(account: &Account, wave: &str) -> String {
    if wave.contains('/') {
        return wave.to_owned();
    }
    let wave = wave.strip_prefix("w+").unwrap_or(wave);
    format!("{}/w+{wave}", account.domain())
}

/// A blip id in full: `abc` is `b+abc`.
fn blip_id(blip: &str) -> String {
    if blip.starts_with("b+") {
        blip.to_owned()
    } else {
        format!("b+{blip}")
    }
}

/// The text to write: `message`, else stdin when it is not a terminal.
fn text(message: Option<String>, required: bool) -> Result<Option<String>> {
    if message.is_some() {
        return Ok(message);
    }
    if std::io::stdin().is_terminal() {
        if required {
            bail!("give the text with -m, or on stdin");
        }
        return Ok(None);
    }
    let mut text = String::new();
    std::io::stdin().read_to_string(&mut text)?;
    let text = text.trim_end().to_owned();
    if text.is_empty() && required {
        bail!("the text is empty");
    }
    Ok((!text.is_empty()).then_some(text))
}

/// A new attachment id's own part: 16 random letters and digits.
fn random_token() -> Result<String> {
    let mut bytes = [0u8; 16];
    getrandom::fill(&mut bytes).map_err(|error| anyhow::anyhow!("no random numbers: {error}"))?;
    Ok(bytes
        .iter()
        .map(|byte| char::from(b"abcdefghijklmnopqrstuvwxyz0123456789"[usize::from(byte % 36)]))
        .collect())
}

/// The access token's name, as listed in the web client: rsntr and this
/// computer.
fn token_name() -> String {
    let host = std::env::var("HOSTNAME")
        .or_else(|_| std::env::var("COMPUTERNAME"))
        .ok()
        .filter(|host| !host.is_empty())
        .or_else(|| {
            std::fs::read_to_string("/etc/hostname")
                .ok()
                .map(|host| host.trim().to_owned())
                .filter(|host| !host.is_empty())
        });
    match host {
        Some(host) => format!("rsntr on {host}"),
        None => "rsntr".to_owned(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn account() -> Account {
        Account {
            server: "https://rsntr.net".to_owned(),
            address: "me@rsntr.net".to_owned(),
            token: String::new(),
        }
    }

    #[test]
    fn short_wave_ids_are_of_the_accounts_domain() {
        let account = account();
        assert_eq!(wave_id(&account, "abc"), "rsntr.net/w+abc");
        assert_eq!(wave_id(&account, "w+abc"), "rsntr.net/w+abc");
        assert_eq!(
            wave_id(&account, "resonator.network/w+abc"),
            "resonator.network/w+abc"
        );
        assert_eq!(blip_id("xyz"), "b+xyz");
        assert_eq!(blip_id("b+xyz"), "b+xyz");
    }

    #[test]
    fn lists_summarise_to_a_line_per_wave() {
        let waves = json!([
            {"title": "", "snippet": "Hello there\nsecond line", "unread": 2,
             "wave_id": "rsntr.net/w+a"},
            {"title": "Plans", "snippet": "x", "unread": 0, "wave_id": "rsntr.net/w+b"},
        ]);
        let text = summary(&waves);
        let lines: Vec<_> = text.lines().collect();
        assert_eq!(lines.len(), 2);
        assert!(lines[0].starts_with("  2 new  Hello there "), "{text}");
        assert!(lines[0].ends_with("rsntr.net/w+a"));
        assert!(lines[1].starts_with("         Plans "), "{text}");
        assert_eq!(summary(&json!([])), "No waves.\n");
        assert_eq!(
            summary(&json!({"wave_id": "rsntr.net/w+a"})),
            "wave_id: rsntr.net/w+a\n"
        );
        assert_eq!(clip(&"x".repeat(50), 10), "xxxxxxx...");
        assert_eq!(summary(&json!({"ok": true})), "Done.\n");
    }
}
