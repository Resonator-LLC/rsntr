//! Notices of finished messages and of being added to a wave, for the
//! desktop notifications of the web client.
//!
//! [`FinishTracker`] follows, per wavelet and author, the writing of new
//! blips (a `blip` element inserted into the conversation manifest). The
//! writing ends when the author sends a lone no-op (the web client does
//! when an edit session ends, agents when an answer is done) or, for
//! writers who never send one, after a quiet time. Adding someone to a
//! wave while writing there is told when the writing ends; otherwise at
//! once. Edits of existing blips are not followed.
//!
//! The search service turns what ends into [`Notice`]s for the
//! participants (see `resolve`), keeps a few per user and hands them out
//! with `/search/changes`.

use std::collections::HashMap;
use std::time::Duration;

use resonator_model::conversation::{Conversation, title};
use resonator_model::data::WaveletData;
use resonator_model::digest::collate_text_for_documents;
use resonator_model::docop::DocOpComponent;
use resonator_model::id::constants::MANIFEST_DOCUMENT_ID;
use resonator_model::id::{ParticipantId, WaveletName};
use resonator_model::operation::{BlipOperation, WaveletOperationKind};
use tokio::time::Instant;

/// How long a writer who never sent a no-op may be quiet before their
/// message counts as finished.
pub(crate) const QUIET: Duration = Duration::from_secs(60);
/// The same for writers who send no-ops: they may have closed the tab.
pub(crate) const QUIET_SIGNALLING: Duration = Duration::from_secs(600);
/// How long a writer counts as one who sends no-ops after their last one.
const SIGNALLING_FOR: Duration = Duration::from_secs(24 * 3600);
/// Writings followed at most; the oldest goes first.
const MAX_WRITINGS: usize = 10_000;
/// Notices kept per user, and for how long.
pub(crate) const MAX_NOTICES: usize = 20;
pub(crate) const NOTICE_AGE: Duration = Duration::from_secs(120);
/// Snippet length, in characters.
const SNIPPET_CHARS: usize = 140;

/// Writing that ended, or someone added outside of writing: to be turned
/// into notices.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct Candidate {
    pub wavelet: WaveletName,
    pub author: ParticipantId,
    /// The new blips, oldest first.
    pub blips: Vec<String>,
    pub added: Vec<ParticipantId>,
    /// Milliseconds since the epoch, of the last delta.
    pub time: i64,
}

struct Writing {
    candidate: Candidate,
    last_activity: Instant,
}

/// See the module documentation. Pure: the caller passes the time.
#[derive(Default)]
pub(crate) struct FinishTracker {
    writing: HashMap<(WaveletName, String), Writing>,
    /// Authors who sent a no-op, and when they last did.
    signalling: HashMap<String, Instant>,
}

impl FinishTracker {
    /// Takes in a delta of a conversational wavelet. `shared` is the
    /// shared domain participant, who is never notified.
    pub fn delta<'a>(
        &mut self,
        wavelet: &WaveletName,
        author: &ParticipantId,
        time: i64,
        ops: impl IntoIterator<Item = &'a WaveletOperationKind>,
        shared: Option<&ParticipantId>,
        now: Instant,
    ) -> Vec<Candidate> {
        let mut new_blips = Vec::new();
        let mut added = Vec::new();
        let mut content = false;
        let mut no_op = false;
        for op in ops {
            match op {
                WaveletOperationKind::NoOp => no_op = true,
                WaveletOperationKind::AddParticipant { participant, .. }
                    if participant != author && Some(participant) != shared =>
                {
                    added.push(participant.clone());
                }
                WaveletOperationKind::Blip {
                    blip_id,
                    op: BlipOperation::Content { op, .. },
                } => {
                    content = true;
                    if blip_id == MANIFEST_DOCUMENT_ID {
                        // A blip that the same operation also deletes was
                        // moved (up or down in its thread), not written.
                        let moved: Vec<&str> = op
                            .components()
                            .iter()
                            .filter_map(|component| match component {
                                DocOpComponent::DeleteElementStart { tag, attributes }
                                    if tag == "blip" =>
                                {
                                    attributes.get("id")
                                }
                                _ => None,
                            })
                            .collect();
                        for component in op.components() {
                            if let DocOpComponent::ElementStart { tag, attributes } = component
                                && tag == "blip"
                                && let Some(id) = attributes.get("id")
                                && !moved.contains(&id)
                            {
                                new_blips.push(id.to_owned());
                            }
                        }
                    }
                }
                _ => {}
            }
        }
        let mut out = Vec::new();
        let key = (wavelet.clone(), author.address().to_owned());
        if !new_blips.is_empty() && !self.writing.contains_key(&key) {
            if self.writing.len() >= MAX_WRITINGS
                && let Some(oldest) = self
                    .writing
                    .iter()
                    .min_by_key(|(_, writing)| writing.last_activity)
                    .map(|(key, _)| key.clone())
            {
                self.writing.remove(&oldest);
            }
            self.writing.insert(
                key.clone(),
                Writing {
                    candidate: Candidate {
                        wavelet: wavelet.clone(),
                        author: author.clone(),
                        blips: Vec::new(),
                        added: Vec::new(),
                        time,
                    },
                    last_activity: now,
                },
            );
        }
        match self.writing.get_mut(&key) {
            Some(writing) => {
                writing.candidate.blips.extend(new_blips);
                for participant in added {
                    if !writing.candidate.added.contains(&participant) {
                        writing.candidate.added.push(participant);
                    }
                }
                if content {
                    writing.last_activity = now;
                }
                writing.candidate.time = time;
            }
            None if !added.is_empty() => out.push(Candidate {
                wavelet: wavelet.clone(),
                author: author.clone(),
                blips: Vec::new(),
                added,
                time,
            }),
            None => {}
        }
        if no_op {
            self.signalling.insert(author.address().to_owned(), now);
            if let Some(writing) = self.writing.remove(&key) {
                let mut candidate = writing.candidate;
                candidate.time = time;
                out.push(candidate);
            }
        }
        out
    }

    /// Ends the writings that have been quiet for long enough.
    pub fn sweep(&mut self, now: Instant) -> Vec<Candidate> {
        self.signalling
            .retain(|_, last| now.saturating_duration_since(*last) < SIGNALLING_FOR);
        let quiet: Vec<(WaveletName, String)> = self
            .writing
            .iter()
            .filter(|((_, author), writing)| {
                let limit = if self.signalling.contains_key(author) {
                    QUIET_SIGNALLING
                } else {
                    QUIET
                };
                now.saturating_duration_since(writing.last_activity) >= limit
            })
            .map(|(key, _)| key.clone())
            .collect();
        quiet
            .into_iter()
            .filter_map(|key| self.writing.remove(&key))
            .map(|writing| writing.candidate)
            .collect()
    }
}

/// What a notice is about.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum NoticeKind {
    /// Someone finished a new message.
    Message,
    /// Someone added the user to the wave.
    Added,
    /// A reminder of a planner item is due (`docs/reminders.md`). Not
    /// made here: the planner job hands these in.
    Reminder,
}

impl NoticeKind {
    pub fn as_str(self) -> &'static str {
        match self {
            NoticeKind::Message => "message",
            NoticeKind::Added => "added",
            NoticeKind::Reminder => "reminder",
        }
    }
}

/// A notice for one user.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Notice {
    pub kind: NoticeKind,
    pub wavelet: WaveletName,
    /// The message; for [`NoticeKind::Added`] only if the adder wrote one.
    pub blip_id: Option<String>,
    pub author: String,
    /// The wave's title; empty if it has none.
    pub title: String,
    /// The start of the message's text.
    pub snippet: String,
    /// Milliseconds since the epoch.
    pub time: i64,
    /// Set for [`NoticeKind::Reminder`] only.
    pub reminder: Option<ReminderNotice>,
}

/// What a reminder notice says beyond the wave: for these `blip_id` is
/// `None` and `author` empty, `title` is the item's title, `snippet` its
/// when and where, and `time` the moment the reminder was due.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ReminderNotice {
    /// The id of the planner item.
    pub item_id: String,
    /// A path of this server that opens the item's wave.
    pub route: String,
    /// The tag of the notification: the same in the notice and in the
    /// push of one reminder, so that the two replace each other.
    pub tag: String,
}

/// The notices of a candidate, from the wavelet as it is now: for every
/// local participant but the author, the shared participant and those who
/// were added a [`NoticeKind::Message`] notice if a new blip is still
/// there with text; for those added who are still participants a
/// [`NoticeKind::Added`] notice. Muting is checked by the caller, for
/// message notices only. Returns the recipients with their notices.
pub(crate) fn resolve(
    wavelet: &WaveletData,
    candidate: &Candidate,
    local_domain: &str,
    shared: Option<&ParticipantId>,
) -> Vec<(ParticipantId, Notice)> {
    let conversation = Conversation::read(wavelet);
    let listed: Vec<String> = conversation
        .as_ref()
        .map(|c| {
            c.blips_breadth_first()
                .iter()
                .map(|blip| blip.id().to_owned())
                .collect()
        })
        .unwrap_or_default();
    let title = conversation
        .as_ref()
        .and_then(|c| c.root_thread().first_blip())
        .and_then(|blip| wavelet.document(blip.id()))
        .map(|blip| title::extract_title(blip.content()).trim().to_owned())
        .unwrap_or_default();
    let message = candidate.blips.iter().rev().find_map(|id| {
        if !listed.contains(id) {
            return None;
        }
        let text = collate_text_for_documents([wavelet.document(id)?.content()]);
        (!text.is_empty()).then(|| (id.clone(), text))
    });
    let snippet = message
        .as_ref()
        .map(|(_, text)| {
            let rest = if title.is_empty() {
                text.as_str()
            } else {
                text.strip_prefix(title.as_str()).unwrap_or(text)
            };
            let rest = rest.trim();
            match rest.char_indices().nth(SNIPPET_CHARS) {
                Some((cut, _)) => format!("{}...", rest[..cut].trim_end()),
                None => rest.to_owned(),
            }
        })
        .unwrap_or_default();
    let notice = |kind| Notice {
        kind,
        wavelet: candidate.wavelet.clone(),
        blip_id: message.as_ref().map(|(id, _)| id.clone()),
        author: candidate.author.address().to_owned(),
        title: title.clone(),
        snippet: snippet.clone(),
        time: candidate.time,
        reminder: None,
    };
    let participants = wavelet.participants();
    let local = |p: &ParticipantId| p.domain() == local_domain;
    let mut out = Vec::new();
    for participant in &candidate.added {
        if participants.contains(participant)
            && local(participant)
            && !out.iter().any(|(p, _)| p == participant)
        {
            out.push((participant.clone(), notice(NoticeKind::Added)));
        }
    }
    if message.is_some() {
        for participant in participants {
            if *participant != candidate.author
                && Some(participant) != shared
                && local(participant)
                && !candidate.added.contains(participant)
            {
                out.push((participant.clone(), notice(NoticeKind::Message)));
            }
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use resonator_model::docop::{Attributes, DocOp};
    use resonator_model::id::{WaveId, WaveletId};

    use super::*;

    fn name(id: &str) -> WaveletName {
        WaveletName::of(
            WaveId::of("example.com", id).unwrap(),
            WaveletId::of("example.com", "conv+root").unwrap(),
        )
    }

    fn user(name: &str) -> ParticipantId {
        ParticipantId::of(&format!("{name}@example.com")).unwrap()
    }

    fn manifest_insert(blip: &str) -> WaveletOperationKind {
        let attributes = Attributes::from_pairs([("id", blip)]).unwrap();
        WaveletOperationKind::Blip {
            blip_id: MANIFEST_DOCUMENT_ID.to_owned(),
            op: BlipOperation::content(
                DocOp::new(vec![
                    DocOpComponent::ElementStart {
                        tag: "blip".to_owned(),
                        attributes,
                    },
                    DocOpComponent::ElementEnd,
                ])
                .unwrap(),
            ),
        }
    }

    fn typing(blip: &str) -> WaveletOperationKind {
        WaveletOperationKind::Blip {
            blip_id: blip.to_owned(),
            op: BlipOperation::content(
                DocOp::new(vec![DocOpComponent::Characters("x".to_owned())]).unwrap(),
            ),
        }
    }

    fn added(who: &ParticipantId) -> WaveletOperationKind {
        WaveletOperationKind::AddParticipant {
            participant: who.clone(),
            position: None,
        }
    }

    #[test]
    fn a_new_blip_is_told_when_its_author_sends_a_no_op() {
        let mut tracker = FinishTracker::default();
        let (w, alice) = (name("w+1"), user("alice"));
        let t = Instant::now();
        let ops = [manifest_insert("b+1"), typing("b+1")];
        assert!(tracker.delta(&w, &alice, 1, &ops, None, t).is_empty());
        assert!(
            tracker
                .delta(&w, &alice, 2, &[typing("b+1")], None, t)
                .is_empty()
        );
        let done = tracker.delta(&w, &alice, 3, &[WaveletOperationKind::NoOp], None, t);
        assert_eq!(
            done,
            [Candidate {
                wavelet: w.clone(),
                author: alice.clone(),
                blips: vec!["b+1".to_owned()],
                added: Vec::new(),
                time: 3,
            }]
        );
        // Told once.
        assert!(
            tracker
                .delta(&w, &alice, 4, &[WaveletOperationKind::NoOp], None, t)
                .is_empty()
        );
    }

    #[test]
    fn a_moved_blip_is_not_a_new_one() {
        let mut tracker = FinishTracker::default();
        let (w, alice) = (name("w+1"), user("alice"));
        let t = Instant::now();
        let id = |blip: &str| Attributes::from_pairs([("id", blip)]).unwrap();
        // <blip b+1><thread><blip b+2/></thread></blip><blip b+3/>: b+1
        // goes below b+3, its reply with it.
        let moved = WaveletOperationKind::Blip {
            blip_id: MANIFEST_DOCUMENT_ID.to_owned(),
            op: BlipOperation::content(
                DocOp::new(vec![
                    DocOpComponent::Retain(1),
                    DocOpComponent::DeleteElementStart {
                        tag: "blip".to_owned(),
                        attributes: id("b+1"),
                    },
                    DocOpComponent::DeleteElementStart {
                        tag: "thread".to_owned(),
                        attributes: id("t+1"),
                    },
                    DocOpComponent::DeleteElementStart {
                        tag: "blip".to_owned(),
                        attributes: id("b+2"),
                    },
                    DocOpComponent::DeleteElementEnd,
                    DocOpComponent::DeleteElementEnd,
                    DocOpComponent::DeleteElementEnd,
                    DocOpComponent::Retain(2),
                    DocOpComponent::ElementStart {
                        tag: "blip".to_owned(),
                        attributes: id("b+1"),
                    },
                    DocOpComponent::ElementStart {
                        tag: "thread".to_owned(),
                        attributes: id("t+1"),
                    },
                    DocOpComponent::ElementStart {
                        tag: "blip".to_owned(),
                        attributes: id("b+2"),
                    },
                    DocOpComponent::ElementEnd,
                    DocOpComponent::ElementEnd,
                    DocOpComponent::ElementEnd,
                    DocOpComponent::Retain(1),
                ])
                .unwrap(),
            ),
        };
        assert!(tracker.delta(&w, &alice, 1, &[moved], None, t).is_empty());
        assert!(
            tracker
                .delta(&w, &alice, 2, &[WaveletOperationKind::NoOp], None, t)
                .is_empty()
        );
        assert!(tracker.sweep(t + QUIET_SIGNALLING * 2).is_empty());
    }

    #[test]
    fn edits_of_old_blips_are_not_told() {
        let mut tracker = FinishTracker::default();
        let (w, alice) = (name("w+1"), user("alice"));
        let t = Instant::now();
        assert!(
            tracker
                .delta(&w, &alice, 1, &[typing("b+old")], None, t)
                .is_empty()
        );
        assert!(
            tracker
                .delta(&w, &alice, 2, &[WaveletOperationKind::NoOp], None, t)
                .is_empty()
        );
        assert!(tracker.sweep(t + QUIET_SIGNALLING * 2).is_empty());
    }

    #[test]
    fn writers_who_never_send_a_no_op_finish_when_quiet() {
        let mut tracker = FinishTracker::default();
        let (w, robot) = (name("w+1"), user("robot"));
        let t = Instant::now();
        tracker.delta(&w, &robot, 1, &[manifest_insert("b+1")], None, t);
        tracker.delta(&w, &robot, 2, &[typing("b+1")], None, t + QUIET / 2);
        // Typing restarts the quiet time.
        assert!(tracker.sweep(t + QUIET).is_empty());
        let done = tracker.sweep(t + QUIET / 2 + QUIET);
        assert_eq!(done.len(), 1);
        assert_eq!(done[0].blips, ["b+1"]);
        assert_eq!(done[0].time, 2);
    }

    #[test]
    fn writers_who_send_no_ops_get_longer() {
        let mut tracker = FinishTracker::default();
        let (w, alice) = (name("w+1"), user("alice"));
        let t = Instant::now();
        tracker.delta(&w, &alice, 1, &[WaveletOperationKind::NoOp], None, t);
        tracker.delta(&w, &alice, 2, &[manifest_insert("b+1")], None, t);
        assert!(tracker.sweep(t + QUIET * 2).is_empty());
        assert_eq!(tracker.sweep(t + QUIET_SIGNALLING).len(), 1);
    }

    #[test]
    fn being_added_is_told_at_once_or_with_the_message_being_written() {
        let mut tracker = FinishTracker::default();
        let (w, alice, carol, dave) = (name("w+1"), user("alice"), user("carol"), user("dave"));
        let shared = ParticipantId::of("@example.com").unwrap();
        let t = Instant::now();
        // Not writing: at once; adding oneself or the domain is nothing.
        let now = tracker.delta(
            &w,
            &alice,
            1,
            &[added(&carol), added(&alice), added(&shared)],
            Some(&shared),
            t,
        );
        assert_eq!(now.len(), 1);
        assert_eq!(now[0].added, std::slice::from_ref(&carol));
        assert!(now[0].blips.is_empty());
        // Writing: with the message.
        tracker.delta(&w, &alice, 2, &[manifest_insert("b+1")], None, t);
        assert!(
            tracker
                .delta(&w, &alice, 3, &[added(&dave)], None, t)
                .is_empty()
        );
        let done = tracker.delta(&w, &alice, 4, &[WaveletOperationKind::NoOp], None, t);
        assert_eq!(done.len(), 1);
        assert_eq!(done[0].added, [dave]);
        assert_eq!(done[0].blips, ["b+1"]);
    }

    #[test]
    fn writings_are_per_wavelet_and_author() {
        let mut tracker = FinishTracker::default();
        let (one, two, alice, bob) = (name("w+1"), name("w+2"), user("alice"), user("bob"));
        let t = Instant::now();
        tracker.delta(&one, &alice, 1, &[manifest_insert("b+1")], None, t);
        tracker.delta(&two, &alice, 1, &[manifest_insert("b+2")], None, t);
        tracker.delta(&one, &bob, 1, &[manifest_insert("b+3")], None, t);
        let done = tracker.delta(&one, &bob, 2, &[WaveletOperationKind::NoOp], None, t);
        assert_eq!(done.len(), 1);
        assert_eq!(done[0].blips, ["b+3"]);
        let done = tracker.delta(&two, &alice, 2, &[WaveletOperationKind::NoOp], None, t);
        assert_eq!(done[0].blips, ["b+2"]);
    }
}
