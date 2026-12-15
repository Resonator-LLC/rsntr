//! The bridge itself: mail becomes messages, and the owner's drafts
//! become mail when they set a thumbs-up on them.

use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use anyhow::Result;
use serde_json::Value;
use tokio::task::JoinHandle;

use crate::config::{Mailbox, Mode};
use crate::draft;
use crate::mime::{self, File};
use crate::node::{Blip, Heard, Node, Wave, is_thumbs_up};
use crate::store::{DraftRow, DraftState, Mail, Store, Thread};
use crate::{imap, smtp};

/// The robot's mark on a draft that was sent.
const SENT_MARK: &str = "\u{2705}";

/// Kinds of waves (`waves.kind`).
const KIND_MAILBOX: &str = "mailbox";
const KIND_THREAD: &str = "thread";

/// One worker per mailbox, sharing only the node client and SQLite store.
pub struct Bridge {
    node: Node,
    store: Arc<Store>,
    mailbox: Mailbox,
    undo: Duration,
    /// How long a draft is left alone after a change before its block
    /// is looked at: its owner may be in the middle of a line.
    settle: Duration,
    max_attachment: u64,
    /// One thing at a time: mail arriving, events and sending do not
    /// run into each other.
    turn: tokio::sync::Mutex<()>,
    /// Drafts with a thumbs-up, waiting out the time to undo.
    waiting: Mutex<HashMap<(String, String), JoinHandle<()>>>,
    /// Drafts that were changed, waiting to be looked at.
    mending: Mutex<HashMap<(String, String), JoinHandle<()>>>,
}

impl Bridge {
    pub fn new(
        node: Node,
        store: Arc<Store>,
        mailbox: Mailbox,
        undo: Duration,
        settle: Duration,
        max_attachment: u64,
    ) -> Arc<Bridge> {
        Arc::new(Bridge {
            node,
            store,
            mailbox,
            undo,
            settle,
            max_attachment,
            turn: tokio::sync::Mutex::new(()),
            waiting: Mutex::new(HashMap::new()),
            mending: Mutex::new(HashMap::new()),
        })
    }

    // ---- Mail to wave ----

    /// Takes a mail (RFC 5322 bytes) that arrived in, or was sent from,
    /// the mailbox. A mail that is in a wave already is left alone.
    pub async fn deliver(&self, raw: &[u8]) -> Result<()> {
        let _turn = self.turn.lock().await;
        let mailbox = &self.mailbox;
        let mail = mime::parse(raw)?;
        if self
            .store
            .mail(&mailbox.address, &mail.message_id)?
            .is_some()
        {
            return Ok(());
        }
        // The thread of the newest mail before it that is known; mail
        // does not always name the first one.
        let mut thread_key = mail.thread_key().to_owned();
        let mut refs: Vec<String> = Vec::new();
        for id in mail.references.iter().rev() {
            if let Some(known) = self.store.mail(&mailbox.address, id)? {
                thread_key = known.thread_key;
                // What is known of the thread is more than a mail says.
                refs = known.refs;
                break;
            }
        }
        for id in mail.references.iter().chain([&mail.message_id]) {
            if !refs.contains(id) {
                refs.push(id.clone());
            }
        }
        let (files, skipped): (Vec<File>, Vec<File>) = mail
            .files
            .iter()
            .cloned()
            .partition(|file| file.bytes.len() as u64 <= self.max_attachment);
        let skipped: Vec<String> = skipped.into_iter().map(|file| file.name).collect();
        let text = mail.text(&skipped);
        let owner = mailbox.owner.as_str();
        let thread = self.store.thread(&mailbox.address, &thread_key)?;
        // Where the mail's text starts in its message: after the line
        // break every message starts with, and in a new wave after the
        // title line too.
        let mut text_at = 1;
        let (wave, blip) = match (mailbox.mode, thread) {
            (Mode::WavePerThread, Some(thread)) => {
                let blip = self.node.append(&thread.wave, &text).await?;
                (thread.wave, blip)
            }
            (Mode::WavePerThread, None) => {
                let title = if mail.subject.is_empty() {
                    "(no subject)"
                } else {
                    &mail.subject
                };
                let (wave, blip) = self.node.create_wave(&[owner], title, &text).await?;
                text_at += title.trim().encode_utf16().count() + 1;
                self.store.add_wave(&wave, &mailbox.address, KIND_THREAD)?;
                let thread = Thread {
                    wave: wave.clone(),
                    root_blip: blip.clone(),
                    last_blip: None,
                };
                self.store
                    .set_thread(&mailbox.address, &thread_key, &thread)?;
                (wave, blip)
            }
            (Mode::SingleWave, thread) => {
                let wave = match self.store.mailbox_wave(&mailbox.address)? {
                    Some(wave) => wave,
                    None => {
                        let intro = "Mail arrives here. Reply under a mail to answer it, or \
                                     write a new message here for a new mail; set a thumbs-up \
                                     on what you wrote to send it.";
                        let title = format!("Mail: {}", mailbox.address);
                        let (wave, _) = self.node.create_wave(&[owner], &title, intro).await?;
                        self.store.add_wave(&wave, &mailbox.address, KIND_MAILBOX)?;
                        wave
                    }
                };
                match thread.filter(|thread| thread.wave == wave) {
                    Some(mut thread) => {
                        let blip = match &thread.last_blip {
                            Some(last) => self.node.reply(&wave, last, &text, true).await?,
                            None => {
                                self.node
                                    .reply(&wave, &thread.root_blip, &text, false)
                                    .await?
                            }
                        };
                        thread.last_blip = Some(blip.clone());
                        self.store
                            .set_thread(&mailbox.address, &thread_key, &thread)?;
                        (wave, blip)
                    }
                    None => {
                        let blip = self.node.append(&wave, &text).await?;
                        let thread = Thread {
                            wave: wave.clone(),
                            root_blip: blip.clone(),
                            last_blip: None,
                        };
                        self.store
                            .set_thread(&mailbox.address, &thread_key, &thread)?;
                        (wave, blip)
                    }
                }
            }
        };
        let (reply_to, reply_cc) = mail.reply_recipients(&mailbox.address);
        // Remembered before the files: a file that fails must not bring
        // the mail a second time.
        self.store.add_mail(&Mail {
            mailbox: mailbox.address.clone(),
            message_id: mail.message_id.clone(),
            wave: wave.clone(),
            blip: blip.clone(),
            thread_key,
            subject: mail.subject.clone(),
            refs,
            reply_to,
            reply_cc,
        })?;
        self.store.add_quote(
            &mailbox.address,
            &mail.message_id,
            &mail.from,
            &mail.date,
            &mail.body,
        )?;
        let bold: Vec<(usize, usize)> = draft::label_ranges(&text, &mime::LABELS)
            .into_iter()
            .map(|(start, end)| (start + text_at, end + text_at))
            .collect();
        if let Err(error) = self.node.bold(&wave, &blip, &bold).await {
            tracing::warn!("making the labels bold: {error:#}");
        }
        for file in files {
            let name = file.name.clone();
            if let Err(error) = self.node.attach(&wave, &blip, &file.name, file.bytes).await {
                tracing::warn!("attaching {name}: {error:#}");
                let line = format!("\n[Not attached: {name}]");
                self.node.append_text(&wave, &blip, &line).await.ok();
            }
        }
        tracing::info!(mailbox = %mailbox.address, wave = %wave, "a mail was delivered");
        Ok(())
    }

    // ---- Events ----

    /// Acts on what the event stream told.
    pub async fn heard(self: &Arc<Self>, heard: Heard) {
        match heard {
            Heard::Connected => {
                if let Err(error) = self.catch_up().await {
                    tracing::warn!("catching up: {error:#}");
                }
            }
            Heard::Bundle(bundle) => {
                let Some(wave) = bundle["wavelet"]["waveId"].as_str() else {
                    return;
                };
                // Only the conversation itself, not private replies.
                if !bundle["wavelet"]["waveletId"]
                    .as_str()
                    .is_some_and(|id| id.ends_with("/conv+root"))
                {
                    return;
                }
                for event in bundle["events"].as_array().into_iter().flatten() {
                    if let Err(error) = self.event(wave, event, &bundle["blips"]).await {
                        tracing::warn!(wave, "event {}: {error:#}", event["type"]);
                    }
                }
            }
        }
    }

    async fn event(self: &Arc<Self>, wave: &str, event: &Value, blips: &Value) -> Result<()> {
        if self
            .store
            .wave(wave)?
            .is_some_and(|(address, _)| address != self.mailbox.address)
        {
            return Ok(());
        }
        let by = event["modifiedBy"].as_str().unwrap_or_default();
        let properties = &event["properties"];
        match event["type"].as_str().unwrap_or_default() {
            "WAVELET_SELF_ADDED" => {
                let _turn = self.turn.lock().await;
                // A wave the owner made and put the robot on is for
                // writing new mail, from their first mailbox.
                if self.store.wave(wave)?.is_none() && self.mailbox.owner == by {
                    let mailbox = &self.mailbox;
                    self.store.add_wave(wave, &mailbox.address, KIND_THREAD)?;
                    let note = format!(
                        "Write a message in this wave to start a mail from {}. I add TO, CC, \
                         BCC and SUBJECT lines at its top; set a thumbs-up on it to send it.",
                        mailbox.address
                    );
                    let note = self.node.append(wave, &note).await?;
                    self.store.add_note(wave, &note)?;
                }
            }
            "WAVELET_BLIP_CREATED" => {
                if let Some(blip) = properties["newBlipId"].as_str() {
                    let _turn = self.turn.lock().await;
                    self.maybe_draft(wave, blip, by).await?;
                }
            }
            "DOCUMENT_CHANGED" => {
                let Some(blip) = properties["blipId"].as_str() else {
                    return Ok(());
                };
                let _turn = self.turn.lock().await;
                match self.store.draft(wave, blip)? {
                    Some(row) if row.state == DraftState::Sent && !row.told => {
                        if self.mailbox.owner == by {
                            self.store.set_draft_told(wave, blip)?;
                            self.note(wave, blip, "This was sent already; the change is not sent.")
                                .await?;
                        }
                    }
                    // Lines of the block may be gone or broken now.
                    Some(row) if row.state != DraftState::Sent && self.mailbox.owner == by => {
                        self.mend_later(wave, blip);
                    }
                    Some(_) => {}
                    // A message whose creation was not heard of.
                    None => self.maybe_draft(wave, blip, by).await?,
                }
            }
            "BLIP_REACTIONS_CHANGED" => {
                let Some(blip) = properties["blipId"].as_str() else {
                    return Ok(());
                };
                let thumbs = |list: &Value| {
                    list.as_array()
                        .into_iter()
                        .flatten()
                        .any(|emoji| emoji.as_str().is_some_and(is_thumbs_up))
                };
                let _turn = self.turn.lock().await;
                let Some(row) = self.store.draft(wave, blip)? else {
                    return Ok(());
                };
                if row.state == DraftState::Sent || self.mailbox.owner != by {
                    return Ok(());
                }
                if thumbs(&properties["reactionsAdded"]) {
                    let approved = Blip::approved(blip, &blips[blip], event);
                    self.send_later(wave, blip, approved);
                } else if thumbs(&properties["reactionsRemoved"]) {
                    self.forget(wave, blip);
                }
            }
            _ => {}
        }
        Ok(())
    }

    /// Makes a new message of the owner's a draft, if it is one: puts the
    /// header block at its top and remembers it.
    async fn maybe_draft(&self, wave_id: &str, blip_id: &str, by: &str) -> Result<()> {
        let mailbox = &self.mailbox;
        let kind = match self.store.wave(wave_id)? {
            Some((address, kind)) if address == mailbox.address => kind,
            // A wave the owner put the robot on while it did not listen.
            None if by == mailbox.owner => {
                self.store
                    .add_wave(wave_id, &mailbox.address, KIND_THREAD)?;
                KIND_THREAD.to_owned()
            }
            _ => return Ok(()),
        };
        if by != mailbox.owner
            || self.store.draft(wave_id, blip_id)?.is_some()
            || self.store.mail_at(wave_id, blip_id)?.is_some()
            || self.store.is_note(wave_id, blip_id)?
        {
            return Ok(());
        }
        let wave = self.node.fetch(wave_id).await?;
        let Some(blip) = wave.blip(blip_id) else {
            return Ok(());
        };
        if blip.creator != mailbox.owner || blip_id == wave.root_blip {
            return Ok(());
        }
        let Some(answers) = self.answered(&wave, wave_id, blip_id, &kind)? else {
            return Ok(());
        };
        let block = match &answers {
            Some(mail) => draft::header_block(
                &mail.reply_to,
                &mail.reply_cc,
                &draft::reply_subject(&mail.subject),
            ),
            None => draft::header_block(&[], &[], ""),
        };
        if !draft::has_headers(&blip.content) {
            let bold = draft::label_ranges(&block, &draft::LABELS);
            // Under the owner's text, the mail it answers, quoted as
            // mail programs do.
            let quoted = match &answers {
                Some(mail) => self
                    .store
                    .quote(&mailbox.address, &mail.message_id)?
                    .map(|(sender, date, body)| draft::quote(&sender, &date, &body))
                    .filter(|quote| !quote.is_empty())
                    .map(|quote| format!("\n\n{quote}"))
                    .unwrap_or_default(),
                None => String::new(),
            };
            self.node
                .insert_at_top(wave_id, blip_id, &block, &bold, &quoted)
                .await?;
        }
        self.store.add_draft(&DraftRow {
            wave: wave_id.to_owned(),
            blip: blip_id.to_owned(),
            mailbox: mailbox.address.clone(),
            answers: answers.map(|mail| mail.message_id),
            state: DraftState::Open,
            told: false,
        })?;
        Ok(())
    }

    /// Which mail a message answers: `Some(Some(mail))`; `Some(None)` for
    /// a new mail; `None` if the message is not a draft at all.
    fn answered(
        &self,
        wave: &Wave,
        wave_id: &str,
        blip_id: &str,
        kind: &str,
    ) -> Result<Option<Option<Mail>>> {
        let mail_before = |blip: &str| -> Result<Option<Mail>> {
            for before in wave.before_in_thread(blip) {
                if let Some(mail) = self.store.mail_at(wave_id, before)? {
                    return Ok(Some(mail));
                }
            }
            Ok(None)
        };
        if wave.at_root(blip_id) {
            // At the root of a mailbox's one wave every message starts a
            // thread, so it is a new mail. In a thread's wave it answers
            // the mail before it.
            return Ok(Some(if kind == KIND_MAILBOX {
                None
            } else {
                mail_before(blip_id)?
            }));
        }
        let mut at = blip_id.to_owned();
        for _ in 0..32 {
            if let Some(mail) = mail_before(&at)? {
                return Ok(Some(Some(mail)));
            }
            let Some(parent) = wave.blip(&at).and_then(|blip| blip.parent.clone()) else {
                break;
            };
            if let Some(mail) = self.store.mail_at(wave_id, &parent)? {
                return Ok(Some(Some(mail)));
            }
            // Under a note of the robot ("Sent") is talk, not mail.
            if self.store.is_note(wave_id, &parent)? {
                return Ok(None);
            }
            // Under a draft that is not sent yet: one more answer to the
            // mail that draft answers, or one more new mail.
            if let Some(draft) = self.store.draft(wave_id, &parent)? {
                return Ok(Some(match draft.answers {
                    Some(id) => self.store.mail(&draft.mailbox, &id)?,
                    None => None,
                }));
            }
            at = parent;
        }
        Ok(None)
    }

    /// A reply of the robot under a message that is not mail.
    async fn note(&self, wave: &str, blip: &str, text: &str) -> Result<()> {
        let note = self.node.reply(wave, blip, text, false).await?;
        self.store.add_note(wave, &note)?;
        Ok(())
    }

    // ---- Wave to mail ----

    fn forget(&self, wave: &str, blip: &str) {
        let key = (wave.to_owned(), blip.to_owned());
        let waiting = self
            .waiting
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(&key);
        if let Some(task) = waiting {
            task.abort();
        }
    }

    /// What the block of a draft is made of, from the mail it answers.
    fn defaults(&self, row: &DraftRow) -> Result<draft::Defaults> {
        let answers = match &row.answers {
            Some(id) => self.store.mail(&row.mailbox, id)?,
            None => None,
        };
        Ok(match answers {
            Some(mail) => draft::Defaults {
                to: mail.reply_to,
                subject: draft::reply_subject(&mail.subject),
            },
            None => draft::Defaults::default(),
        })
    }

    /// Makes the block of a draft whole again, if lines of it were
    /// deleted or broken, and gives back the text as it is then.
    async fn mend_text(
        &self,
        wave: &str,
        blip: &str,
        row: &DraftRow,
        text: &str,
    ) -> Result<String> {
        let fixes = draft::repairs(text, &self.defaults(row)?);
        if fixes.is_empty() {
            return Ok(text.to_owned());
        }
        let mended = draft::repaired(text, &fixes);
        let bold = draft::label_ranges(&mended, &draft::LABELS);
        self.node.insert_many(wave, blip, &fixes, &bold).await?;
        Ok(mended)
    }

    /// Looks at a draft that was changed, once it is left alone.
    fn mend_later(self: &Arc<Self>, wave: &str, blip: &str) {
        let key = (wave.to_owned(), blip.to_owned());
        let bridge = self.clone();
        let (wave, blip) = key.clone();
        let task = tokio::spawn(async move {
            tokio::time::sleep(bridge.settle).await;
            bridge
                .mending
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .remove(&(wave.clone(), blip.clone()));
            let mend = async {
                let _turn = bridge.turn.lock().await;
                let Some(row) = bridge.store.draft(&wave, &blip)? else {
                    return Ok(());
                };
                if row.state == DraftState::Sent || row.state == DraftState::Sending {
                    return Ok(());
                }
                let fetched = bridge.node.fetch(&wave).await?;
                if let Some(found) = fetched.blip(&blip) {
                    bridge.mend_text(&wave, &blip, &row, &found.content).await?;
                }
                anyhow::Ok(())
            };
            if let Err(error) = mend.await {
                tracing::warn!(wave, blip, "mending a draft: {error:#}");
            }
        });
        let before = self
            .mending
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .insert(key, task);
        if let Some(before) = before {
            before.abort();
        }
    }

    /// Sends the draft when the time to undo is over.
    fn send_later(self: &Arc<Self>, wave: &str, blip: &str, approved: Option<Blip>) {
        self.forget(wave, blip);
        let key = (wave.to_owned(), blip.to_owned());
        let bridge = self.clone();
        let (wave, blip) = key.clone();
        let task = tokio::spawn(async move {
            tokio::time::sleep(bridge.undo).await;
            let _turn = bridge.turn.lock().await;
            // From here on the task is not to be stopped half-way.
            bridge
                .waiting
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .remove(&(wave.clone(), blip.clone()));
            if let Err(error) = bridge.send(&wave, &blip, approved.as_ref()).await {
                tracing::warn!(wave, blip, "sending: {error:#}");
            }
        });
        self.waiting
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .insert(key, task);
    }

    /// Sends a draft, if its owner's thumbs-up is still on it.
    async fn send(&self, wave_id: &str, blip_id: &str, approved: Option<&Blip>) -> Result<()> {
        let Some(row) = self.store.draft(wave_id, blip_id)? else {
            return Ok(());
        };
        if !matches!(row.state, DraftState::Open | DraftState::Failed) {
            return Ok(());
        }
        let mailbox = &self.mailbox;
        let wave = self.node.fetch(wave_id).await?;
        let Some(blip) = wave.blip(blip_id) else {
            return Ok(());
        };
        if !wave.thumbs_up(blip_id, &mailbox.owner) {
            return Ok(());
        }
        let Some(approved) = approved.filter(|snapshot| blip.matches_approval(snapshot)) else {
            return self.reapprove(wave_id, blip_id).await;
        };
        let answers = match &row.answers {
            Some(id) => self.store.mail(&mailbox.address, id)?,
            None => None,
        };
        let refs = answers.as_ref().map(|m| m.refs.clone()).unwrap_or_default();
        // Never send a repair the owner has not seen.
        let content = self
            .mend_text(wave_id, blip_id, &row, &blip.content)
            .await?;
        if content != approved.content {
            return self.reapprove(wave_id, blip_id).await;
        }
        // An attachment takes one character of the text.
        let text: String = content
            .chars()
            .filter(|c| !c.is_control() || *c == '\n' || *c == '\t')
            .collect();
        let mut parsed = draft::parse(&text);
        if parsed.subject.is_empty()
            && let Some(mail) = &answers
        {
            parsed.subject = draft::reply_subject(&mail.subject);
        }
        let wrong = problems(&text, &parsed, blip.files.len());
        if !wrong.is_empty() {
            return self.refused(wave_id, blip_id, &wrong).await;
        }
        let built = async {
            let mut files = Vec::new();
            for attached in &blip.files {
                let (name, bytes) = self.node.download(&attached.id).await?;
                let name = name
                    .or_else(|| Some(attached.caption.clone()).filter(|c| !c.is_empty()))
                    .unwrap_or_else(|| "attachment".to_owned());
                files.push(File { name, bytes });
            }
            mime::build(&mailbox.name, &mailbox.address, &parsed, files, &refs)
        };
        let out = match built.await {
            Ok(out) => out,
            Err(error) => return self.failed(wave_id, blip_id, &error).await,
        };
        // Downloading attachments can take time. Recheck the version
        // and the owner's reaction immediately before committing to SMTP.
        let current = self.node.fetch(wave_id).await?;
        if !current.thumbs_up(blip_id, &mailbox.owner) {
            return Ok(());
        }
        if !current
            .blip(blip_id)
            .is_some_and(|b| b.matches_approval(approved))
        {
            return self.reapprove(wave_id, blip_id).await;
        }
        // Marked before it goes out: if the robot stops in between, the
        // mail is not sent twice.
        self.store
            .set_draft_state(wave_id, blip_id, DraftState::Sending)?;
        if let Err(error) = smtp::send(&mailbox.smtp, &out.message).await {
            return self.failed(wave_id, blip_id, &error).await;
        }
        let thread_key = answers
            .as_ref()
            .map(|mail| mail.thread_key.clone())
            .unwrap_or_else(|| out.message_id.clone());
        let mut all_refs = refs;
        all_refs.push(out.message_id.clone());
        let sent = Mail {
            mailbox: mailbox.address.clone(),
            message_id: out.message_id.clone(),
            wave: wave_id.to_owned(),
            blip: blip_id.to_owned(),
            thread_key,
            subject: parsed.subject.clone(),
            refs: all_refs,
            reply_to: parsed
                .to
                .iter()
                .map(|a| mime::address_of(a).to_owned())
                .collect(),
            reply_cc: parsed
                .cc
                .iter()
                .map(|a| mime::address_of(a).to_owned())
                .collect(),
        };
        let own = if mailbox.name.trim().is_empty() {
            mailbox.address.clone()
        } else {
            format!("{} <{}>", mailbox.name.trim(), mailbox.address)
        };
        let date = mime::parse(&out.message.formatted())
            .map(|sent| sent.date)
            .unwrap_or_default();
        self.store.record_sent(&sent, &own, &date, &parsed.body)?;
        let mut recipients = parsed.to.clone();
        recipients.extend(parsed.cc.iter().cloned());
        recipients.extend(parsed.bcc.iter().cloned());
        let mut seen = std::collections::HashSet::new();
        recipients.retain(|one| seen.insert(mime::address_of(one).to_lowercase()));
        let mut note = format!("Sent to {}", recipients.join(", "));
        if mailbox.save_sent
            && !mailbox.sent_folder.is_empty()
            && mailbox.imap.is_some()
            && let Err(error) = imap::save_sent(mailbox, &out.message.formatted()).await
        {
            tracing::warn!("saving the sent mail: {error:#}");
            note.push_str(&format!(
                "\nNo copy is in the folder {}: {error}",
                mailbox.sent_folder
            ));
        }
        tracing::info!(mailbox = %mailbox.address, wave = wave_id, "a mail was sent");
        self.note(wave_id, blip_id, &note).await?;
        self.node.react(wave_id, blip_id, SENT_MARK).await?;
        Ok(())
    }

    async fn reapprove(&self, wave: &str, blip: &str) -> Result<()> {
        self.store.set_draft_state(wave, blip, DraftState::Failed)?;
        self.note(wave, blip, "Not sent: I cannot verify this version of the draft. Review it, then take your thumbs-up off and set it again.").await
    }

    /// Says under a draft what its owner has to put right in it.
    async fn refused(&self, wave: &str, blip: &str, wrong: &[String]) -> Result<()> {
        self.store.set_draft_state(wave, blip, DraftState::Failed)?;
        let mut text = "Not sent:".to_owned();
        for one in wrong {
            text.push_str("\n- ");
            text.push_str(one);
        }
        text.push_str("\nCorrect it, then take your thumbs-up off and set it again.");
        self.note(wave, blip, &text).await
    }

    async fn failed(&self, wave: &str, blip: &str, error: &anyhow::Error) -> Result<()> {
        self.store.set_draft_state(wave, blip, DraftState::Failed)?;
        let text =
            format!("Not sent: {error:#}\nTake your thumbs-up off and set it again to try again.");
        self.note(wave, blip, &text).await
    }

    /// After a start, or a break of the event stream: looks at the drafts
    /// for what was missed.
    pub async fn catch_up(self: &Arc<Self>) -> Result<()> {
        let _turn = self.turn.lock().await;
        let mut waves: HashMap<String, Wave> = HashMap::new();
        for row in self.store.unsent_drafts(&self.mailbox.address)? {
            match row.state {
                DraftState::Sending => {
                    self.store
                        .set_draft_state(&row.wave, &row.blip, DraftState::Failed)?;
                    let text = "I was stopped while sending this, and cannot tell whether it \
                                went out. Take your thumbs-up off and set it again to send it \
                                (again).";
                    self.note(&row.wave, &row.blip, text).await?;
                }
                DraftState::Open => {
                    let mailbox = &self.mailbox;
                    if !waves.contains_key(&row.wave) {
                        match self.node.fetch(&row.wave).await {
                            Ok(wave) => {
                                waves.insert(row.wave.clone(), wave);
                            }
                            Err(error) => {
                                tracing::warn!(wave = %row.wave, "catching up: {error:#}");
                                continue;
                            }
                        }
                    }
                    let waiting = self
                        .waiting
                        .lock()
                        .unwrap_or_else(|e| e.into_inner())
                        .contains_key(&(row.wave.clone(), row.blip.clone()));
                    if !waiting && waves[&row.wave].thumbs_up(&row.blip, &mailbox.owner) {
                        // A reaction alone does not identify the approved version.
                        self.reapprove(&row.wave, &row.blip).await?;
                    } else if !waiting {
                        // A change to its block may have been missed.
                        self.mend_later(&row.wave, &row.blip);
                    }
                }
                DraftState::Failed | DraftState::Sent => {}
            }
        }
        Ok(())
    }
}

/// The workers of the mailboxes: each takes its events from a backlog of
/// its own, in the order they were heard. Putting an event into a
/// backlog never waits, so a mailbox that is busy (a long delivery, a
/// big file) does not hold up the events of the others, and no event is
/// dropped: a thumbs-up taken off always reaches its mailbox after the
/// thumbs-up.
///
/// The backlogs are in memory. What is in them is lost at a stop, like
/// everything the event stream said while the robot was away, and
/// `Bridge::catch_up` makes up for both.
#[derive(Default)]
pub struct Workers(HashMap<String, tokio::sync::mpsc::UnboundedSender<Heard>>);

impl Workers {
    /// Starts the worker of a mailbox.
    pub fn add(&mut self, bridge: Arc<Bridge>) {
        let (backlog, mut events) = tokio::sync::mpsc::unbounded_channel();
        self.0.insert(bridge.mailbox.address.clone(), backlog);
        tokio::spawn(async move {
            while let Some(event) = events.recv().await {
                bridge.heard(event).await;
            }
        });
    }

    /// Hands an event to the worker of a mailbox, without waiting for
    /// it. An address that is no mailbox is ignored.
    pub fn send(&self, address: &str, heard: Heard) -> Result<()> {
        match self.0.get(address) {
            Some(backlog) => backlog
                .send(heard)
                .map_err(|_| anyhow::anyhow!("the worker of {address} is gone")),
            None => Ok(()),
        }
    }

    /// Tells every worker that the event stream is open (again).
    pub fn connected(&self) -> Result<()> {
        for address in self.0.keys() {
            self.send(address, Heard::Connected)?;
        }
        Ok(())
    }
}

/// What is wrong with a draft that only its owner can put right, each
/// with what to do about it.
fn problems(text: &str, parsed: &draft::Draft, files: usize) -> Vec<String> {
    let mut wrong = Vec::new();
    if let Some(line) = draft::stray_line(text) {
        wrong.push(format!(
            "The line \"{line}\" stands between the TO, CC, BCC and SUBJECT lines. Take it \
             out, or put it under the empty line below them."
        ));
        return wrong;
    }
    if !draft::complete_block(text) {
        wrong.push("Use exactly one TO, CC, BCC and SUBJECT line together at the top. Prefix quoted BCC lines with >.".to_owned());
        return wrong;
    }
    let lists = [("TO", &parsed.to), ("CC", &parsed.cc), ("BCC", &parsed.bcc)];
    for (label, list) in lists {
        for one in list.iter().filter(|one| !mime::is_address(one)) {
            wrong.push(format!(
                "\"{one}\" after {label}: is not a mail address. Correct it or take it out."
            ));
        }
    }
    if lists.iter().all(|(_, list)| list.is_empty()) {
        wrong.push("There is nobody to send it to. Write an address after TO:".to_owned());
    }
    if parsed.subject.trim().is_empty() {
        wrong.push("There is no subject. Write one after SUBJECT:".to_owned());
    }
    if parsed.body.trim().is_empty() && files == 0 {
        wrong.push("There is no text and no file to send. Write under the empty line.".to_owned());
    }
    wrong
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn a_split_blind_copy_is_refused_before_smtp() {
        let text = "\nTO: a@x.org\n\nCC: \nBCC: hidden@x.org\nSUBJECT: Hi\n\nHello";
        let mut parsed = draft::parse(text);
        parsed.subject = "Re: Hi".into();
        assert!(!problems(text, &parsed, 0).is_empty());
    }

    #[tokio::test]
    async fn a_full_backlog_of_one_mailbox_does_not_hold_up_another() {
        let config: crate::config::Config =
            toml::from_str(include_str!("../mailbot.toml.example")).unwrap();
        let store = Arc::new(Store::in_memory().unwrap());
        // Nothing listens there: catching up fails at once.
        let node = Node::new("http://127.0.0.1:1", "mail@example.com", "").unwrap();
        let worker = |index: usize| {
            Bridge::new(
                node.clone(),
                store.clone(),
                config.mailboxes[index].clone(),
                Duration::from_secs(60),
                Duration::ZERO,
                1024,
            )
        };
        let first = worker(0);
        let second = worker(1);
        let (busy_address, address) = (&first.mailbox.address, &second.mailbox.address);
        store.add_wave("busy", busy_address, KIND_THREAD).unwrap();
        store.add_wave("w", address, KIND_THREAD).unwrap();
        store
            .add_draft(&DraftRow {
                wave: "w".into(),
                blip: "b".into(),
                mailbox: address.clone(),
                answers: None,
                state: DraftState::Open,
                told: false,
            })
            .unwrap();
        let mut workers = Workers::default();
        workers.add(first.clone());
        workers.add(second.clone());
        // The first mailbox is in the middle of a long delivery: its
        // worker stops at the first event and the rest pile up.
        let busy = first.turn.lock().await;
        let created = || {
            Heard::Bundle(json!({
                "wavelet":{"waveId":"busy", "waveletId":"example.com/conv+root"},
                "blips":{},
                "events":[{"modifiedBy":"somebody@example.com","type":"WAVELET_BLIP_CREATED",
                    "properties":{"newBlipId":"b"}}]
            }))
        };
        let reaction = |on: bool| {
            Heard::Bundle(json!({
                "wavelet":{"waveId":"w", "waveletId":"example.com/conv+root"},
                "blips":{"b":{"content":"draft", "version":3, "lastModifiedTime":1}},
                "events":[{"modifiedBy":second.mailbox.owner,"type":"BLIP_REACTIONS_CHANGED",
                    "timestamp":2, "properties":{"blipId":"b",
                    "reactionsAdded":if on {vec!["👍"]} else {vec![]},
                    "reactionsRemoved":if on {vec![]} else {vec!["👍"]}}}]
            }))
        };
        let waiting = |count: usize| {
            let second = second.clone();
            async move {
                while second.waiting.lock().unwrap().len() != count {
                    tokio::time::sleep(Duration::from_millis(5)).await;
                }
            }
        };
        // Nothing here waits for a worker: the dispatcher goes on.
        tokio::time::timeout(Duration::from_secs(5), async {
            for _ in 0..200 {
                workers.send(busy_address, created()).unwrap();
            }
            workers.connected().unwrap();
            workers.send(address, reaction(true)).unwrap();
            waiting(1).await;
            for _ in 0..200 {
                workers.send(busy_address, created()).unwrap();
            }
            workers.send(address, reaction(false)).unwrap();
            waiting(0).await;
            // An approval and its undo in one go keep their order.
            workers.send(address, reaction(true)).unwrap();
            workers.send(address, reaction(false)).unwrap();
            workers.send(address, reaction(true)).unwrap();
            waiting(1).await;
            workers.send("nobody@example.com", created()).unwrap();
        })
        .await
        .unwrap();
        drop(busy);
    }

    #[tokio::test]
    async fn a_busy_mailbox_does_not_block_another_owners_approval_or_undo() {
        let config: crate::config::Config =
            toml::from_str(include_str!("../mailbot.toml.example")).unwrap();
        let store = Arc::new(Store::in_memory().unwrap());
        let node = Node::new("https://example.com", "mail@example.com", "").unwrap();
        let worker = |index: usize| {
            Bridge::new(
                node.clone(),
                store.clone(),
                config.mailboxes[index].clone(),
                Duration::from_secs(60),
                Duration::ZERO,
                1024,
            )
        };
        let first = worker(0);
        let second = worker(1);
        let _busy = first.turn.lock().await;
        store
            .add_wave("w", &second.mailbox.address, KIND_THREAD)
            .unwrap();
        store
            .add_draft(&DraftRow {
                wave: "w".into(),
                blip: "b".into(),
                mailbox: second.mailbox.address.clone(),
                answers: None,
                state: DraftState::Open,
                told: false,
            })
            .unwrap();
        let reaction = |on: bool| {
            Heard::Bundle(json!({
                "wavelet":{"waveId":"w", "waveletId":"example.com/conv+root"},
                "blips":{"b":{"content":"draft", "version":3, "lastModifiedTime":1}},
                "events":[{"modifiedBy":second.mailbox.owner,"type":"BLIP_REACTIONS_CHANGED",
                    "timestamp":2, "properties":{"blipId":"b",
                    "reactionsAdded":if on {vec!["👍"]} else {vec![]},
                    "reactionsRemoved":if on {vec![]} else {vec!["👍"]}}}]
            }))
        };
        tokio::time::timeout(Duration::from_secs(1), async {
            second.heard(reaction(true)).await;
            assert_eq!(second.waiting.lock().unwrap().len(), 1);
            second.heard(reaction(false)).await;
            assert!(second.waiting.lock().unwrap().is_empty());
        })
        .await
        .unwrap();
    }
}
