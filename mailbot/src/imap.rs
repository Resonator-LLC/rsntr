//! Reading mail (IMAP): the inbox and the folder of sent mail are watched
//! and every new mail is handed over. Flags are never changed: folders
//! are opened read-only.

use std::fmt::Debug;
use std::future::Future;
use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use anyhow::{Context, Result, anyhow};
use futures_util::TryStreamExt;
use tokio::io::{AsyncRead, AsyncWrite};
use tokio::net::TcpStream;

use crate::config::{Imap, Mailbox, Tls, secret};
use crate::mime::NotAMail;
use crate::node::Refused;
use crate::store::Store;

trait Stream: AsyncRead + AsyncWrite + Unpin + Send + Debug {}
impl<T: AsyncRead + AsyncWrite + Unpin + Send + Debug> Stream for T {}

type Session = async_imap::Session<Box<dyn Stream>>;

async fn connect(imap: &Imap) -> Result<Session> {
    let tcp = tokio::time::timeout(
        Duration::from_secs(30),
        TcpStream::connect((imap.host.as_str(), imap.port)),
    )
    .await
    .map_err(|_| anyhow!("no answer"))
    .and_then(|r| r.map_err(Into::into))
    .with_context(|| format!("cannot reach {}:{}", imap.host, imap.port))?;
    let stream: Box<dyn Stream> = match imap.tls {
        Tls::None => Box::new(tcp),
        _ => {
            let mut roots = tokio_rustls::rustls::RootCertStore::empty();
            roots.extend(webpki_roots::TLS_SERVER_ROOTS.iter().cloned());
            let config = tokio_rustls::rustls::ClientConfig::builder_with_provider(Arc::new(
                tokio_rustls::rustls::crypto::ring::default_provider(),
            ))
            .with_safe_default_protocol_versions()?
            .with_root_certificates(roots)
            .with_no_client_auth();
            let name = tokio_rustls::rustls::pki_types::ServerName::try_from(imap.host.clone())
                .with_context(|| format!("'{}' is not a host name", imap.host))?;
            let connector = tokio_rustls::TlsConnector::from(Arc::new(config));
            Box::new(
                connector
                    .connect(name, tcp)
                    .await
                    .with_context(|| format!("TLS with {} failed", imap.host))?,
            )
        }
    };
    let mut client = async_imap::Client::new(stream);
    client
        .read_response()
        .await
        .context("no greeting")?
        .ok_or_else(|| anyhow!("{} closed the connection", imap.host))?;
    let password = secret(&imap.password_file)?;
    client
        .login(&imap.user, &password)
        .await
        .map_err(|(error, _)| anyhow!("{} refused the sign-in: {error}", imap.host))
}

/// A day as IMAP writes it: `9-Dec-2026`.
fn imap_date(time: SystemTime) -> String {
    const MONTHS: [&str; 12] = [
        "Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec",
    ];
    let days = (time
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
        / 86_400) as i64;
    // Days to a date (Howard Hinnant's civil_from_days).
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = yoe + era * 400 + i64::from(month <= 2);
    format!("{day}-{}-{year}", MONTHS[(month - 1) as usize])
}

#[derive(Debug, PartialEq, Eq)]
struct Search {
    query: String,
    last: u32,
    through: Option<u32>,
}

fn search(
    store: &Store,
    address: &str,
    folder: &str,
    validity: u32,
    newest: u32,
    days: u32,
) -> Result<Option<Search>> {
    let mut range = store.backfill(address, folder, validity)?;
    let legacy_zero = range.as_ref().is_some_and(|(date, _)| date.is_empty());
    let cursor = store.cursor(address, folder)?;
    let last = match cursor {
        Some((known, last)) if known == validity && !legacy_zero => last,
        _ if legacy_zero && days == 0 => {
            // An empty folder with backfill disabled. Keep all arrivals.
            store.reset_folder(address, folder, validity, 0, None)?;
            range = None;
            0
        }
        _ if (legacy_zero || cursor.is_none()) && days > 0 && newest > 0 => {
            let since =
                imap_date(SystemTime::now() - Duration::from_secs(u64::from(days) * 86_400));
            store.reset_folder(address, folder, validity, newest, Some(&since))?;
            range = Some((since, newest));
            0
        }
        // First look without backfill, or the server numbered it anew.
        _ => {
            store.reset_folder(address, folder, validity, newest, None)?;
            return Ok(None);
        }
    };
    if let Some((date, through)) = range {
        if last < through {
            return Ok(Some(Search {
                query: format!("SINCE {date} UID {}:{through}", last + 1),
                last,
                through: Some(through),
            }));
        }
        store.reset_folder(address, folder, validity, through, None)?;
    }
    Ok(last.checked_add(1).map(|next| Search {
        query: format!("UID {next}:*"),
        last,
        through: None,
    }))
}

/// How often a mail whose delivery the server refuses is tried before
/// it is set aside.
const MAX_ATTEMPTS: u32 = 5;

/// Fetches one mail and hands it over. `Ok` lets the folder go on: the
/// mail was delivered, is gone from the folder, or was set aside
/// (quarantined). `Err` means it is tried again later and nothing after
/// it is read before that.
///
/// A mail that cannot be read as one is set aside at once. A mail the
/// server refuses (its wave is gone, say) is set aside after
/// `MAX_ATTEMPTS` tries; they are counted in the store, so across
/// restarts too. Everything else (no connection, a server error) is
/// retried for good: then no other mail would get through either.
async fn hand_over<F, Fut>(
    session: &mut Session,
    store: &Store,
    mailbox: &Mailbox,
    folder: &str,
    validity: u32,
    uid: u32,
    deliver: &F,
) -> Result<()>
where
    F: Fn(Vec<u8>) -> Fut,
    Fut: Future<Output = Result<()>>,
{
    let address = &mailbox.address;
    let fetched: Vec<_> = session
        .uid_fetch(uid.to_string(), "BODY.PEEK[]")
        .await?
        .try_collect()
        .await?;
    let Some(raw) = fetched.iter().find_map(|f| f.body()) else {
        return store.clear_failure(address, folder, validity, uid);
    };
    let error = match deliver(raw.to_vec()).await {
        Ok(()) => return store.clear_failure(address, folder, validity, uid),
        Err(error) => error,
    };
    let text = format!("{error:#}");
    let give_up = if error.downcast_ref::<NotAMail>().is_some() {
        true
    } else if error.downcast_ref::<Refused>().is_some() {
        store.count_failure(address, folder, validity, uid, &text)? >= MAX_ATTEMPTS
    } else {
        false
    };
    if !give_up {
        return Err(error.context(format!("mail {uid} of {folder}")));
    }
    store.quarantine(address, folder, validity, uid, &text)?;
    tracing::error!(
        mailbox = %address, folder, uid,
        "a mail is set aside, the mail after it is read (see `mailbot failed`): {text}"
    );
    Ok(())
}

/// Hands over the mail of a folder that was not seen yet.
async fn read_folder<F, Fut>(
    session: &mut Session,
    store: &Store,
    mailbox: &Mailbox,
    folder: &str,
    deliver: &F,
) -> Result<()>
where
    F: Fn(Vec<u8>) -> Fut,
    Fut: Future<Output = Result<()>>,
{
    let state = session
        .examine(folder)
        .await
        .with_context(|| format!("cannot open the folder {folder}"))?;
    let validity = state.uid_validity.unwrap_or(0);
    let newest = match state.uid_next {
        Some(next) => next.saturating_sub(1),
        None if state.exists == 0 => 0,
        // Missing UIDNEXT must not make an existing folder look empty.
        None => session
            .uid_search("ALL")
            .await?
            .into_iter()
            .max()
            .unwrap_or(0),
    };
    let address = &mailbox.address;
    let stale = store.drop_stale_failures(address, folder, validity)?;
    if stale > 0 {
        tracing::warn!(mailbox = %address, folder, "the folder was numbered anew: {stale} failed mail(s) are forgotten");
    }
    // Mail the operator asked for again (`mailbot retry`).
    for uid in store.requeued(address, folder, validity)? {
        hand_over(session, store, mailbox, folder, validity, uid, deliver).await?;
    }
    loop {
        let Some(Search {
            query,
            last,
            through,
        }) = search(
            store,
            &mailbox.address,
            folder,
            validity,
            newest,
            mailbox.backfill_days,
        )?
        else {
            return Ok(());
        };
        let mut uids: Vec<u32> = session
            .uid_search(&query)
            .await?
            .into_iter()
            .filter(|uid| *uid > last && through.is_none_or(|end| *uid <= end))
            .collect();
        uids.sort_unstable();
        for uid in uids {
            hand_over(session, store, mailbox, folder, validity, uid, deliver).await?;
            store.set_cursor(&mailbox.address, folder, validity, uid)?;
        }
        let Some(end) = through else {
            return Ok(());
        };
        // Even an empty date search completes the historical range. Read
        // arrivals since its original upper bound before going idle.
        store.reset_folder(&mailbox.address, folder, validity, end, None)?;
    }
}

async fn session_loop<F, Fut>(
    imap: &Imap,
    mailbox: &Mailbox,
    store: &Store,
    deliver: &F,
) -> Result<()>
where
    F: Fn(Vec<u8>) -> Fut,
    Fut: Future<Output = Result<()>>,
{
    let mut session = connect(imap).await?;
    let idle = session
        .capabilities()
        .await
        .map(|c| c.has_str("IDLE"))
        .unwrap_or(false);
    tracing::info!(mailbox = %mailbox.address, idle, "reading mail");
    let wait = Duration::from_secs(imap.poll_seconds.max(1));
    let mut sent_warned = false;
    loop {
        if !mailbox.sent_folder.is_empty() {
            let folder = &mailbox.sent_folder;
            match read_folder(&mut session, store, mailbox, folder, deliver).await {
                Ok(()) => sent_warned = false,
                Err(error) => {
                    // A folder that is not there (yet) must not stop the
                    // inbox.
                    if session.noop().await.is_err() {
                        return Err(error);
                    }
                    if !sent_warned {
                        tracing::warn!(mailbox = %mailbox.address, "sent mail is not read: {error:#}");
                    }
                    sent_warned = true;
                }
            }
        }
        // The inbox last: it stays the open folder, which IDLE watches.
        read_folder(&mut session, store, mailbox, &mailbox.inbox_folder, deliver).await?;
        if idle {
            let mut handle = session.idle();
            handle.init().await?;
            {
                let (changed, _stop) = handle.wait_with_timeout(wait);
                // Keep-alives of the server do not put off the next look.
                if let Ok(result) = tokio::time::timeout(wait, changed).await {
                    result?;
                }
            }
            session = handle.done().await?;
        } else {
            tokio::time::sleep(wait).await;
            session.noop().await?;
        }
    }
}

/// Watches a mailbox for good and hands every new mail to `deliver`. A
/// mail whose delivery fails is tried again later, or set aside so the
/// mail after it is read (see `hand_over`).
pub async fn watch<F, Fut>(mailbox: Mailbox, store: Arc<Store>, deliver: F)
where
    F: Fn(Vec<u8>) -> Fut,
    Fut: Future<Output = Result<()>>,
{
    let Some(imap) = mailbox.imap.clone() else {
        return;
    };
    let mut wait = Duration::from_secs(5);
    loop {
        let started = std::time::Instant::now();
        if let Err(error) = session_loop(&imap, &mailbox, &store, &deliver).await {
            tracing::warn!(mailbox = %mailbox.address, "mail: {error:#}");
        }
        wait = if started.elapsed() > Duration::from_secs(120) {
            Duration::from_secs(5)
        } else {
            (wait * 2).min(Duration::from_secs(300))
        };
        tokio::time::sleep(wait).await;
    }
}

/// Puts a copy of a sent mail into the folder of sent mail, as read.
pub async fn save_sent(mailbox: &Mailbox, raw: &[u8]) -> Result<()> {
    let Some(imap) = &mailbox.imap else {
        return Ok(());
    };
    let mut session = connect(imap).await?;
    let folder = &mailbox.sent_folder;
    if session
        .append(folder, Some("(\\Seen)"), None, raw)
        .await
        .is_err()
    {
        // The folder may not be there yet.
        session.create(folder).await.ok();
        session
            .append(folder, Some("(\\Seen)"), None, raw)
            .await
            .with_context(|| format!("cannot write to the folder {folder}"))?;
    }
    session.logout().await.ok();
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn upgrading_a_zero_cursor_keeps_the_configured_limit() {
        let dir = tempfile::tempdir().unwrap();
        let db = dir.path().join("mail.db");
        let old = rusqlite::Connection::open(&db).unwrap();
        old.execute_batch("CREATE TABLE cursors (mailbox TEXT, folder TEXT, uid_validity INTEGER, last_uid INTEGER,
            PRIMARY KEY (mailbox, folder));
            INSERT INTO cursors VALUES ('a','in',7,0), ('b','in',7,0), ('c','in',7,30);").unwrap();
        drop(old);
        let store = Store::open(&db).unwrap();
        let query = search(&store, "a", "in", 7, 80, 7).unwrap().unwrap().query;
        assert!(query.starts_with("SINCE ") && query.ends_with(" UID 1:80"));
        assert_eq!(
            search(&store, "b", "in", 7, 80, 0).unwrap().unwrap().query,
            "UID 1:*"
        );
        assert_eq!(
            search(&store, "c", "in", 7, 80, 7).unwrap().unwrap().query,
            "UID 31:*"
        );
    }

    #[test]
    fn backfill_restarts_at_the_same_boundary() {
        let dir = tempfile::tempdir().unwrap();
        let db = dir.path().join("mail.db");
        let store = Store::open(&db).unwrap();
        let initial = search(&store, "a", "in", 1, 50, 7).unwrap().unwrap();
        assert!(initial.query.starts_with("SINCE "));
        assert!(initial.query.ends_with(" UID 1:50"));
        drop(store);
        let store = Store::open(&db).unwrap();
        assert_eq!(
            search(&store, "a", "in", 1, 60, 5).unwrap().unwrap(),
            initial
        );
        store.set_cursor("a", "in", 1, 42).unwrap();
        assert_eq!(
            search(&store, "a", "in", 1, 60, 5).unwrap().unwrap().query,
            initial.query.replace("1:50", "43:50")
        );
        store.reset_folder("a", "in", 1, 50, None).unwrap();
        assert_eq!(
            search(&store, "a", "in", 1, 60, 5).unwrap().unwrap().query,
            "UID 51:*"
        );
        assert!(search(&store, "a", "in", 2, 70, 5).unwrap().is_none());
        assert_eq!(store.cursor("a", "in").unwrap(), Some((2, 70)));
    }

    #[tokio::test]
    async fn a_failed_delivery_retries_only_the_backfill_then_reads_new_arrivals() {
        use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
        let (client, peer) = tokio::io::duplex(4096);
        let server = tokio::spawn(async move {
            let mut socket = BufReader::new(peer);
            let mut initial = String::new();
            for (step, command) in [
                "LOGIN ",
                "EXAMINE ",
                "UID SEARCH SINCE ",
                "UID FETCH 47 ",
                "EXAMINE ",
                "UID SEARCH SINCE ",
                "UID FETCH 47 ",
                "UID SEARCH UID 51:*",
                "UID FETCH 51 ",
            ]
            .iter()
            .enumerate()
            {
                let mut line = String::new();
                socket.read_line(&mut line).await.unwrap();
                let (tag, request) = line.trim_end().split_once(' ').unwrap();
                assert!(request.starts_with(command), "{request}");
                let reply = match step {
                    1 => "* 2 EXISTS\r\n* OK [UIDVALIDITY 7] valid\r\n* OK [UIDNEXT 51] next\r\n",
                    2 => {
                        assert!(request.ends_with(" UID 1:50"));
                        initial = request.to_owned();
                        "* SEARCH 47\r\n"
                    }
                    4 => "* 3 EXISTS\r\n* OK [UIDVALIDITY 7] valid\r\n* OK [UIDNEXT 52] next\r\n",
                    5 => {
                        assert_eq!(request, initial);
                        "* SEARCH 47\r\n"
                    }
                    3 | 6 => "* 2 FETCH (UID 47 BODY[] {3}\r\nold)\r\n",
                    7 => "* SEARCH 51\r\n",
                    8 => "* 3 FETCH (UID 51 BODY[] {3}\r\nnew)\r\n",
                    _ => "",
                };
                socket
                    .get_mut()
                    .write_all(format!("{reply}{tag} OK done\r\n").as_bytes())
                    .await
                    .unwrap();
            }
        });
        let stream: Box<dyn Stream> = Box::new(client);
        let mut session = async_imap::Client::new(stream)
            .login("user", "test")
            .await
            .unwrap();
        let config: crate::config::Config =
            toml::from_str(include_str!("../mailbot.toml.example")).unwrap();
        let mut mailbox = config.mailboxes[0].clone();
        mailbox.backfill_days = 7;
        let store = Store::in_memory().unwrap();
        let failed = read_folder(&mut session, &store, &mailbox, "INBOX", &|_| async {
            Err(anyhow!("delivery interrupted"))
        })
        .await
        .unwrap_err();
        assert!(failed.to_string().contains("mail 47"));
        let received = std::cell::RefCell::new(Vec::new());
        read_folder(&mut session, &store, &mailbox, "INBOX", &|raw| {
            received.borrow_mut().push(raw);
            async { Ok(()) }
        })
        .await
        .unwrap();
        server.await.unwrap();
        assert_eq!(received.into_inner(), [b"old", b"new"]);
        assert_eq!(
            store.cursor(&mailbox.address, "INBOX").unwrap(),
            Some((7, 51))
        );
        assert_eq!(store.backfill(&mailbox.address, "INBOX", 7).unwrap(), None);
    }

    /// A signed-in session with a mail server that expects these
    /// commands (after LOGIN), in this order, and answers each as given.
    async fn scripted(
        steps: Vec<(&'static str, String)>,
    ) -> (Session, tokio::task::JoinHandle<()>) {
        use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
        let (client, peer) = tokio::io::duplex(4096);
        let server = tokio::spawn(async move {
            let mut socket = BufReader::new(peer);
            let login = ("LOGIN ", String::new());
            for (command, reply) in std::iter::once(login).chain(steps) {
                let mut line = String::new();
                socket.read_line(&mut line).await.unwrap();
                let (tag, request) = line.trim_end().split_once(' ').unwrap();
                assert!(request.starts_with(command), "{request}, not {command}");
                socket
                    .get_mut()
                    .write_all(format!("{reply}{tag} OK done\r\n").as_bytes())
                    .await
                    .unwrap();
            }
        });
        let stream: Box<dyn Stream> = Box::new(client);
        let session = async_imap::Client::new(stream)
            .login("user", "test")
            .await
            .unwrap();
        (session, server)
    }

    fn examine(next: u32) -> (&'static str, String) {
        (
            "EXAMINE ",
            format!("* 3 EXISTS\r\n* OK [UIDVALIDITY 7] valid\r\n* OK [UIDNEXT {next}] next\r\n"),
        )
    }

    fn found(command: &'static str, uids: &str) -> (&'static str, String) {
        (command, format!("* SEARCH {uids}\r\n"))
    }

    fn fetched(command: &'static str, uid: u32, raw: &str) -> (&'static str, String) {
        (
            command,
            format!(
                "* 1 FETCH (UID {uid} BODY[] {{{}}}\r\n{raw})\r\n",
                raw.len()
            ),
        )
    }

    fn example_mailbox() -> Mailbox {
        let config: crate::config::Config =
            toml::from_str(include_str!("../mailbot.toml.example")).unwrap();
        config.mailboxes[0].clone()
    }

    /// What the parser does not take for a mail: nothing at all.
    const BAD: &str = "";

    fn good(id: u32) -> String {
        format!("Message-ID: <m{id}@x.org>\r\nFrom: c@x.org\r\nSubject: Hi\r\n\r\nHello {id}\r\n")
    }

    #[tokio::test]
    async fn a_bad_mail_between_two_good_ones_is_set_aside_across_a_restart() {
        let mailbox = example_mailbox();
        let address = mailbox.address.as_str();
        let dir = tempfile::tempdir().unwrap();
        let db = dir.path().join("mail.db");
        let received = std::cell::RefCell::new(Vec::new());
        let deliver = |raw: Vec<u8>| {
            let parsed = crate::mime::parse(&raw).map(|mail| mail.message_id);
            if let Ok(id) = &parsed {
                received.borrow_mut().push(id.clone());
            }
            async { parsed.map(|_| ()) }
        };

        let store = Store::open(&db).unwrap();
        store.set_cursor(address, "INBOX", 7, 0).unwrap();
        let (mut session, server) = scripted(vec![
            examine(4),
            found("UID SEARCH UID 1:*", "1 2 3"),
            fetched("UID FETCH 1 ", 1, &good(1)),
            fetched("UID FETCH 2 ", 2, BAD),
            fetched("UID FETCH 3 ", 3, &good(3)),
        ])
        .await;
        read_folder(&mut session, &store, &mailbox, "INBOX", &deliver)
            .await
            .unwrap();
        server.await.unwrap();
        assert_eq!(*received.borrow(), ["m1@x.org", "m3@x.org"]);
        assert_eq!(store.cursor(address, "INBOX").unwrap(), Some((7, 3)));

        // A restart: the bad mail is not asked for again, later mail is.
        drop(store);
        let store = Store::open(&db).unwrap();
        let (mut session, server) = scripted(vec![
            examine(5),
            found("UID SEARCH UID 4:*", "4"),
            fetched("UID FETCH 4 ", 4, &good(4)),
        ])
        .await;
        read_folder(&mut session, &store, &mailbox, "INBOX", &deliver)
            .await
            .unwrap();
        server.await.unwrap();
        assert_eq!(*received.borrow(), ["m1@x.org", "m3@x.org", "m4@x.org"]);
        let failures = store.failures().unwrap();
        assert_eq!(failures.len(), 1);
        assert_eq!((failures[0].folder.as_str(), failures[0].uid), ("INBOX", 2));
        assert_eq!(failures[0].uid_validity, 7);
        assert!(failures[0].quarantined);
        assert!(failures[0].error.contains("not a mail"));

        // The operator asks for it again: it is read once more, and
        // forgotten when it is fine by then.
        assert_eq!(store.retry_failures(Some(address), Some(2)).unwrap(), 1);
        let (mut session, server) = scripted(vec![
            examine(5),
            fetched("UID FETCH 2 ", 2, &good(2)),
            found("UID SEARCH UID 5:*", "4"),
        ])
        .await;
        read_folder(&mut session, &store, &mailbox, "INBOX", &deliver)
            .await
            .unwrap();
        server.await.unwrap();
        assert_eq!(received.borrow().last().unwrap(), "m2@x.org");
        assert!(store.failures().unwrap().is_empty());
        assert_eq!(store.cursor(address, "INBOX").unwrap(), Some((7, 4)));
    }

    #[tokio::test]
    async fn a_refused_mail_is_set_aside_after_some_tries_and_an_outage_never() {
        let mailbox = example_mailbox();
        let address = mailbox.address.as_str();
        let dir = tempfile::tempdir().unwrap();
        let db = dir.path().join("mail.db");
        let mut store = Store::open(&db).unwrap();
        store.set_cursor(address, "INBOX", 7, 0).unwrap();
        let refused = |_| async { Err(Refused("the wave is gone".to_owned()).into()) };
        // A server that cannot be reached is not held against the mail.
        for _ in 0..MAX_ATTEMPTS + 2 {
            let (mut session, server) = scripted(vec![
                examine(3),
                found("UID SEARCH UID 1:*", "1 2"),
                fetched("UID FETCH 1 ", 1, &good(1)),
            ])
            .await;
            read_folder(&mut session, &store, &mailbox, "INBOX", &|_| async {
                Err(anyhow!("cannot reach the server"))
            })
            .await
            .unwrap_err();
            server.await.unwrap();
        }
        assert!(store.failures().unwrap().is_empty());
        for attempt in 1..MAX_ATTEMPTS {
            let (mut session, server) = scripted(vec![
                examine(3),
                found("UID SEARCH UID 1:*", "1 2"),
                fetched("UID FETCH 1 ", 1, &good(1)),
            ])
            .await;
            let error = read_folder(&mut session, &store, &mailbox, "INBOX", &refused)
                .await
                .unwrap_err();
            server.await.unwrap();
            assert!(format!("{error:#}").contains("mail 1 of INBOX"));
            let failures = store.failures().unwrap();
            assert_eq!(failures[0].attempts, attempt);
            assert!(!failures[0].quarantined);
            assert_eq!(store.cursor(address, "INBOX").unwrap(), Some((7, 0)));
            // The tries are counted across restarts.
            drop(store);
            store = Store::open(&db).unwrap();
        }
        let delivered = std::cell::Cell::new(0);
        let (mut session, server) = scripted(vec![
            examine(3),
            found("UID SEARCH UID 1:*", "1 2"),
            fetched("UID FETCH 1 ", 1, &good(1)),
            fetched("UID FETCH 2 ", 2, &good(2)),
        ])
        .await;
        read_folder(&mut session, &store, &mailbox, "INBOX", &|raw: Vec<u8>| {
            let first = raw == good(1).as_bytes();
            if !first {
                delivered.set(delivered.get() + 1);
            }
            async move {
                if first {
                    Err(Refused("the wave is gone".to_owned()).into())
                } else {
                    Ok(())
                }
            }
        })
        .await
        .unwrap();
        server.await.unwrap();
        assert_eq!(delivered.get(), 1);
        let failures = store.failures().unwrap();
        assert_eq!(failures.len(), 1);
        assert_eq!((failures[0].uid, failures[0].attempts), (1, MAX_ATTEMPTS));
        assert!(failures[0].quarantined);
        assert_eq!(store.cursor(address, "INBOX").unwrap(), Some((7, 2)));
    }

    #[test]
    fn dates() {
        let at = |secs: u64| imap_date(UNIX_EPOCH + Duration::from_secs(secs));
        assert_eq!(at(0), "1-Jan-1970");
        assert_eq!(at(1_796_774_400), "9-Dec-2026");
        assert_eq!(at(1_709_164_800), "29-Feb-2024");
    }
}
