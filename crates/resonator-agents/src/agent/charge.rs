//! What an answer costs the person who asked, with the ledger on
//! (`[ledger]`, `docs/ledger.md`). With it off nothing here runs.
//!
//! The order is: take first, ask the model, then settle.
//!
//! - Before anything is written, the agent looks whether the balance
//!   covers an answer ([`check`]); if not it says so and stops there.
//! - Right before the model is asked, the price is taken from the asker's
//!   balance: the fixed `price`, or with prices by tokens the `hold`. The
//!   debit is one ledger transaction, so answers asked for at the same
//!   time cannot spend the same balance, and nobody gets an answer the
//!   balance does not cover. If the balance went meanwhile, the agent says
//!   so and the model is never asked.
//! - An answer that failed (the provider failed, gave nothing, or the
//!   server stopped) is given back in full: a credit entry that names the
//!   debit. So is one cancelled before any of it was written.
//! - An answer cancelled after some of it was written (its blip deleted,
//!   the agent removed, the question edited) keeps what was taken:
//!   otherwise reading an answer and deleting it would make it free.
//! - With prices by tokens, a finished answer is settled to what it used:
//!   the difference to the hold is given back, or taken on top. If the
//!   balance does not cover what is on top, what is there is taken and
//!   the rest is the operator's loss; a larger hold makes that rarer. If
//!   the provider reports no token counts, the hold is the price.
//!
//! Entries are never changed: giving back is a new credit entry whose
//! reference is the debit's with `:refund` or `:settle` after it. Each
//! answer has its own reference, so settling twice changes nothing. An
//! answer cut short by a crash is found again at the next start by its
//! reference prefix and given back ([`refund_interrupted`]). (A crash in
//! the instant between the end of an answer and the note of that end
//! gives that answer back too.)

use resonator_server::config::AgentPricing;
use resonator_server::ledger::{CALLER_NODE, Ledger, LedgerError};
use resonator_server::storage::{AgentUsage, EntryKind};
use sha2::{Digest, Sha256};

const REFUND: &str = ":refund";
const SETTLE: &str = ":settle";

/// What was taken for one answer.
#[derive(Debug, Clone)]
pub(super) struct Charge {
    user: String,
    agent: String,
    reference: String,
    amount: i64,
    pricing: AgentPricing,
}

/// How an answer ended, as far as its price goes.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum Ending {
    /// The answer was written.
    Finished,
    /// It was cancelled after some of it was written.
    CutShort,
    /// It failed, or nothing of it was written.
    Nothing,
}

/// The start of the references of the answers of `agent` to one trigger.
/// A hash, because wave ids can be long and references are bounded.
pub(super) fn prefix(agent: &str, wave_ref: &str, trigger: &str) -> String {
    let mut hasher = Sha256::new();
    for part in [agent, wave_ref, trigger] {
        hasher.update((part.len() as u64).to_be_bytes());
        hasher.update(part.as_bytes());
    }
    let hash = hasher.finalize();
    let hex: String = hash[..16].iter().map(|b| format!("{b:02x}")).collect();
    format!("answer:{hex}:")
}

fn amount_of(pricing: AgentPricing) -> i64 {
    match pricing {
        AgentPricing::Fixed { price } => price,
        AgentPricing::Tokens { hold, .. } => hold,
    }
}

/// Whether `user` can pay for an answer of the agent `name`, as far as
/// one can tell without taking anything. The error is what the agent
/// says in the wave instead of answering.
pub(super) async fn check(ledger: &Ledger, name: &str, user: &str) -> Result<(), &'static str> {
    if !ledger.enabled() {
        return Ok(());
    }
    let Some(pricing) = ledger.agent_pricing(name) else {
        return Err("no price is set for my answers");
    };
    if ledger.config().allow_negative {
        return Ok(());
    }
    match ledger.balance(user).await {
        Ok(balance) if balance >= amount_of(pricing) => Ok(()),
        Ok(_) => Err("your balance is too low for an answer"),
        Err(LedgerError::Off) => Ok(()),
        Err(error) => {
            tracing::warn!(%error, "cannot read a balance for an agent's answer");
            Err("the ledger cannot be used right now")
        }
    }
}

/// Takes the price of an answer of the agent `name` (`agent` is its
/// address) from `user`. `None` with the ledger off. The error is what
/// the agent says in the wave instead of answering.
pub(super) async fn take(
    ledger: &Ledger,
    name: &str,
    agent: &str,
    prefix: &str,
    user: &str,
    now: i64,
) -> Result<Option<Charge>, &'static str> {
    if !ledger.enabled() {
        return Ok(None);
    }
    let Some(pricing) = ledger.agent_pricing(name) else {
        return Err("no price is set for my answers");
    };
    let amount = amount_of(pricing);
    let mut nonce = [0u8; 4];
    if getrandom::fill(&mut nonce).is_err() {
        return Err("the ledger cannot be used right now");
    }
    let nonce: String = nonce.iter().map(|b| format!("{b:02x}")).collect();
    let reference = format!("{prefix}{now}-{nonce}");
    let note = format!("Answer of {agent}");
    match ledger
        .debit(
            CALLER_NODE,
            user,
            amount,
            ledger.here(agent),
            &reference,
            &note,
        )
        .await
    {
        // A reference is made for one answer; one that was used before
        // would give this answer for free.
        Ok(applied) if applied.replayed => Err("the ledger cannot be used right now"),
        Ok(_) => Ok(Some(Charge {
            user: user.to_owned(),
            agent: agent.to_owned(),
            reference,
            amount,
            pricing,
        })),
        // Switched off meanwhile.
        Err(LedgerError::Off) => Ok(None),
        Err(LedgerError::Insufficient { .. }) => Err("your balance is too low for an answer"),
        Err(LedgerError::NoAccount(_)) => Err("you have no balance on this server"),
        Err(error) => {
            tracing::warn!(%error, agent, "cannot debit for an agent's answer");
            Err("the ledger cannot be used right now")
        }
    }
}

/// Settles what was taken once the answer has ended.
pub(super) async fn settle(ledger: &Ledger, charge: &Charge, ending: Ending, usage: AgentUsage) {
    let here = || ledger.here(&charge.agent);
    let result = match (ending, charge.pricing) {
        (Ending::Nothing, _) => ledger
            .credit(
                CALLER_NODE,
                &charge.user,
                charge.amount,
                here(),
                &format!("{}{REFUND}", charge.reference),
                "No answer: given back",
            )
            .await
            .map(|_| ()),
        (Ending::Finished, pricing @ AgentPricing::Tokens { hold, .. }) => {
            let price = pricing.token_price(usage.prompt_tokens, usage.completion_tokens);
            let reference = format!("{}{SETTLE}", charge.reference);
            if price == 0 || price == hold {
                // No token counts: the hold is the price.
                Ok(())
            } else if price < hold {
                ledger
                    .credit(
                        CALLER_NODE,
                        &charge.user,
                        hold - price,
                        here(),
                        &reference,
                        "Answer settled: the rest of the hold",
                    )
                    .await
                    .map(|_| ())
            } else {
                ledger
                    .debit_up_to(
                        CALLER_NODE,
                        &charge.user,
                        price - hold,
                        here(),
                        &reference,
                        "Answer settled: above the hold",
                    )
                    .await
                    .map(|_| ())
            }
        }
        (Ending::Finished | Ending::CutShort, _) => Ok(()),
    };
    if let Err(error) = result {
        tracing::error!(%error, agent = %charge.agent, reference = %charge.reference,
                        "cannot settle an agent's answer in the ledger");
    }
}

/// Gives back what was taken for an answer that a crash or a restart cut
/// short: the newest entry under `prefix`, if it is a debit that was
/// never settled and was made at or after `since`, when the interrupted
/// answer began (an older one belongs to an earlier, finished answer).
pub(super) async fn refund_interrupted(ledger: &Ledger, agent: &str, prefix: &str, since: i64) {
    if !ledger.enabled() {
        return;
    }
    let entry = match ledger.latest_with_prefix(CALLER_NODE, prefix).await {
        Ok(Some(entry)) => entry,
        Ok(None) => return,
        Err(error) => {
            tracing::warn!(%error, agent, "cannot look up an interrupted answer in the ledger");
            return;
        }
    };
    let settled = entry.reference.ends_with(REFUND) || entry.reference.ends_with(SETTLE);
    if settled || entry.kind != EntryKind::Debit || entry.amount >= 0 || entry.created_at < since {
        return;
    }
    let result = ledger
        .credit(
            CALLER_NODE,
            &entry.owner,
            -entry.amount,
            ledger.here(agent),
            &format!("{}{REFUND}", entry.reference),
            "Answer interrupted by a restart: given back",
        )
        .await;
    if let Err(error) = result {
        tracing::error!(%error, agent, reference = %entry.reference,
                        "cannot give back for an interrupted answer");
    }
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;

    use resonator_model::id::ParticipantId;
    use resonator_server::account::HumanAccountData;
    use resonator_server::clock::ManualClock;
    use resonator_server::config::{Config, LedgerAgentPrice};
    use resonator_server::storage::{Database, DatabaseOptions};

    use super::*;

    const ALICE: &str = "alice@example.com";
    const HELPER: &str = "helper@example.com";

    /// A ledger that is on, with 10 on Alice's balance and the agent
    /// `helper` priced as given.
    async fn ledger(
        dir: &tempfile::TempDir,
        price: LedgerAgentPrice,
    ) -> (Database, Ledger, Arc<ManualClock>) {
        let db = Database::open(dir.path().join("test.db"), DatabaseOptions::default()).unwrap();
        let alice = ParticipantId::of(ALICE).unwrap();
        db.account_store()
            .create_account(HumanAccountData::new(alice).into())
            .await
            .unwrap();
        let mut config = Config {
            domain: "example.com".to_owned(),
            ..Config::default()
        };
        config.ledger.enabled = true;
        config.ledger.agents.insert("helper".to_owned(), price);
        let clock = Arc::new(ManualClock::default());
        clock.set(1000);
        let ledger = Ledger::new(&db, &config, clock.clone());
        ledger.start().await.unwrap();
        let here = ledger.here("test");
        ledger
            .credit("operator", ALICE, 10, here, "grant", "")
            .await
            .unwrap();
        (db, ledger, clock)
    }

    fn fixed(price: u64) -> LedgerAgentPrice {
        LedgerAgentPrice {
            price,
            ..LedgerAgentPrice::default()
        }
    }

    async fn amounts(ledger: &Ledger) -> Vec<i64> {
        let mut entries = ledger.entries(ALICE, None, 100).await.unwrap();
        entries.reverse();
        entries.iter().map(|entry| entry.amount).collect()
    }

    #[tokio::test]
    async fn an_answer_cut_by_a_crash_is_given_back_once() {
        let dir = tempfile::tempdir().unwrap();
        let (db, ledger, clock) = ledger(&dir, fixed(4)).await;
        let prefix = prefix(HELPER, "w/~/c", "b+1");
        // An earlier answer to the same trigger, finished and kept.
        let first = take(&ledger, "helper", HELPER, &prefix, ALICE, 1000)
            .await
            .unwrap()
            .unwrap();
        settle(&ledger, &first, Ending::Finished, AgentUsage::default()).await;
        assert_eq!(amounts(&ledger).await, [10, -4]);
        // The answer is redone from 2000 on; the node dies before
        // anything is taken. The earlier answer is not given back.
        clock.set(2000);
        refund_interrupted(&ledger, HELPER, &prefix, 2000).await;
        assert_eq!(amounts(&ledger).await, [10, -4]);
        // It dies after taking: that one is given back, once.
        take(&ledger, "helper", HELPER, &prefix, ALICE, 2000)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(ledger.balance(ALICE).await.unwrap(), 2);
        refund_interrupted(&ledger, HELPER, &prefix, 2000).await;
        refund_interrupted(&ledger, HELPER, &prefix, 2000).await;
        assert_eq!(amounts(&ledger).await, [10, -4, -4, 4]);
        // Another trigger's answers are not touched.
        refund_interrupted(&ledger, HELPER, &super::prefix(HELPER, "w/~/c", "b+2"), 0).await;
        assert_eq!(ledger.balance(ALICE).await.unwrap(), 6);
        assert!(ledger.audit().await.unwrap().problems.is_empty());
        db.close().await;
    }

    #[tokio::test]
    async fn settling_twice_changes_nothing() {
        let dir = tempfile::tempdir().unwrap();
        let (db, ledger, _) = ledger(&dir, fixed(4)).await;
        let prefix = prefix(HELPER, "w/~/c", "b+1");
        let charge = take(&ledger, "helper", HELPER, &prefix, ALICE, 1000)
            .await
            .unwrap()
            .unwrap();
        // Cut short after some of it was written: kept.
        settle(&ledger, &charge, Ending::CutShort, AgentUsage::default()).await;
        assert_eq!(amounts(&ledger).await, [10, -4]);
        // Nothing written: given back, and only once.
        settle(&ledger, &charge, Ending::Nothing, AgentUsage::default()).await;
        settle(&ledger, &charge, Ending::Nothing, AgentUsage::default()).await;
        assert_eq!(amounts(&ledger).await, [10, -4, 4]);
        db.close().await;
    }

    #[tokio::test]
    async fn no_price_no_balance_and_off() {
        let dir = tempfile::tempdir().unwrap();
        let (db, ledger, _) = ledger(&dir, fixed(11)).await;
        let prefix = prefix(HELPER, "w/~/c", "b+1");
        // One more than there is.
        assert!(check(&ledger, "helper", ALICE).await.is_err());
        assert!(
            take(&ledger, "helper", HELPER, &prefix, ALICE, 1000)
                .await
                .is_err()
        );
        // An agent without a price, and somebody without an account.
        assert!(check(&ledger, "other", ALICE).await.is_err());
        assert!(
            take(&ledger, "other", HELPER, &prefix, ALICE, 1000)
                .await
                .is_err()
        );
        assert!(
            check(&ledger, "helper", "bob@elsewhere.example")
                .await
                .is_err()
        );
        assert_eq!(amounts(&ledger).await, [10]);
        // Off: nothing is checked or taken.
        let off = Ledger::new(
            &db,
            &Config {
                domain: "example.com".to_owned(),
                ..Config::default()
            },
            Arc::new(ManualClock::default()),
        );
        assert!(check(&off, "helper", ALICE).await.is_ok());
        assert!(
            take(&off, "helper", HELPER, &prefix, ALICE, 1000)
                .await
                .unwrap()
                .is_none()
        );
        refund_interrupted(&off, HELPER, &prefix, 0).await;
        db.close().await;
    }

    #[test]
    fn prefixes_are_short_and_keep_triggers_apart() {
        let long = "k".repeat(300);
        let a = prefix("helper@example.com", &long, "b+1");
        assert!(a.len() < 50 && a.starts_with("answer:") && a.ends_with(':'));
        assert_eq!(a, prefix("helper@example.com", &long, "b+1"));
        assert_ne!(a, prefix("helper@example.com", &long, "b+2"));
        assert_ne!(a, prefix("other@example.com", &long, "b+1"));
        // The parts do not run into each other.
        assert_ne!(prefix("a", "bc", "d"), prefix("ab", "c", "d"));
    }
}
