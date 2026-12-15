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
//!
//! A ledger entry that cannot be made when an answer ends is not lost.
//! What is still to be settled is written down first (the table
//! `agent_settlements`: the debit's reference, how the answer ended, the
//! tokens it used and the amount), and removed once the entry is made.
//! What stays is tried again at every start and from time to time while
//! the server runs ([`retry_outstanding`]); the references make a second
//! attempt change nothing. A trigger counts as answered only when its
//! answer is settled or written down to be.

use resonator_server::config::AgentPricing;
use resonator_server::ledger::{CALLER_NODE, Ledger, LedgerError};
use resonator_server::storage::{
    AgentSettlement, AgentUsage, EntryKind, RobotStore, SettlementEnding,
};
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

/// What is still to be settled for an answer that has ended, if anything.
fn outstanding(
    charge: &Charge,
    ending: Ending,
    usage: AgentUsage,
    now: i64,
) -> Option<AgentSettlement> {
    let (ending, amount) = match (ending, charge.pricing) {
        (Ending::Nothing, _) => (SettlementEnding::Nothing, charge.amount),
        (Ending::Finished, pricing @ AgentPricing::Tokens { hold, .. }) => {
            let price = pricing.token_price(usage.prompt_tokens, usage.completion_tokens);
            // No token counts: the hold is the price.
            if price == 0 {
                return None;
            }
            (SettlementEnding::Finished, hold.saturating_sub(price))
        }
        (Ending::Finished | Ending::CutShort, _) => return None,
    };
    (amount != 0).then(|| AgentSettlement {
        reference: charge.reference.clone(),
        agent: charge.agent.clone(),
        owner: charge.user.clone(),
        ending,
        prompt_tokens: usage.prompt_tokens,
        completion_tokens: usage.completion_tokens,
        amount,
        created_at: now,
        attempts: 0,
        last_error: None,
    })
}

/// Makes the ledger entry of a settlement. Its reference is the debit's
/// with `:refund` or `:settle` after it, so making it twice changes
/// nothing.
async fn apply(ledger: &Ledger, settlement: &AgentSettlement) -> Result<(), LedgerError> {
    let here = ledger.here(&settlement.agent);
    let (suffix, note) = match settlement.ending {
        SettlementEnding::Nothing => (REFUND, "No answer: given back"),
        SettlementEnding::Interrupted => (REFUND, "Answer interrupted by a restart: given back"),
        SettlementEnding::Finished if settlement.amount > 0 => {
            (SETTLE, "Answer settled: the rest of the hold")
        }
        SettlementEnding::Finished => (SETTLE, "Answer settled: above the hold"),
    };
    let reference = format!("{}{suffix}", settlement.reference);
    let owner = &settlement.owner;
    if settlement.amount > 0 {
        ledger
            .credit(
                CALLER_NODE,
                owner,
                settlement.amount,
                here,
                &reference,
                note,
            )
            .await?;
    } else {
        let amount = settlement.amount.saturating_neg();
        ledger
            .debit_up_to(CALLER_NODE, owner, amount, here, &reference, note)
            .await?;
    }
    Ok(())
}

/// Writes a settlement down, then makes its ledger entry. True when the
/// entry is made, or is on record to be made later.
async fn complete(ledger: &Ledger, store: &RobotStore, settlement: AgentSettlement) -> bool {
    let reference = settlement.reference.clone();
    let agent = settlement.agent.clone();
    let recorded = match store.put_settlement(settlement.clone()).await {
        Ok(()) => true,
        Err(error) => {
            tracing::warn!(%error, agent, reference, "cannot write down an answer's settlement");
            false
        }
    };
    match apply(ledger, &settlement).await {
        Ok(()) => {
            if recorded && let Err(error) = store.remove_settlement(&reference).await {
                // It stays on record; trying it again changes nothing.
                tracing::warn!(%error, agent, reference, "cannot clear a settled answer");
            }
            true
        }
        Err(error) => {
            tracing::error!(%error, agent, reference, later = recorded,
                            "cannot settle an agent's answer in the ledger");
            if recorded {
                let _ = store.fail_settlement(&reference, &error.to_string()).await;
            }
            recorded
        }
    }
}

/// Settles what was taken once the answer has ended. False when the
/// ledger entry could neither be made nor written down for later: the
/// trigger must then not count as answered, so that the next start gives
/// the answer back ([`refund_interrupted`]).
pub(super) async fn settle(
    ledger: &Ledger,
    store: &RobotStore,
    charge: &Charge,
    ending: Ending,
    usage: AgentUsage,
    now: i64,
) -> bool {
    match outstanding(charge, ending, usage, now) {
        Some(settlement) => complete(ledger, store, settlement).await,
        None => true,
    }
}

/// Gives back what was taken for an answer that a crash or a restart cut
/// short: the newest entry under `prefix`, if it is a debit that was
/// never settled and was made at or after `since`, when the interrupted
/// answer began (an older one belongs to an earlier, finished answer).
/// False when it could neither be given back nor written down for later:
/// the trigger then stays as it is for the next start.
pub(super) async fn refund_interrupted(
    ledger: &Ledger,
    store: &RobotStore,
    agent: &str,
    prefix: &str,
    since: i64,
    now: i64,
) -> bool {
    if !ledger.enabled() {
        return true;
    }
    let entry = match ledger.latest_with_prefix(CALLER_NODE, prefix).await {
        Ok(Some(entry)) => entry,
        Ok(None) => return true,
        Err(error) => {
            tracing::warn!(%error, agent, "cannot look up an interrupted answer in the ledger");
            return false;
        }
    };
    let settled = entry.reference.ends_with(REFUND) || entry.reference.ends_with(SETTLE);
    if settled || entry.kind != EntryKind::Debit || entry.amount >= 0 || entry.created_at < since {
        return true;
    }
    // The answer had ended and its settlement is on record: that decides,
    // not a refund in full.
    match store.settlements().await {
        Ok(waiting) if waiting.iter().any(|s| s.reference == entry.reference) => return true,
        Ok(_) => {}
        Err(error) => {
            tracing::warn!(%error, agent, "cannot read the outstanding settlements");
            return false;
        }
    }
    let settlement = AgentSettlement {
        reference: entry.reference,
        agent: agent.to_owned(),
        owner: entry.owner,
        ending: SettlementEnding::Interrupted,
        prompt_tokens: 0,
        completion_tokens: 0,
        amount: entry.amount.saturating_neg(),
        created_at: now,
        attempts: 0,
        last_error: None,
    };
    complete(ledger, store, settlement).await
}

/// Tries again the ledger entries that could not be made when their
/// answers ended. With `most_attempts`, those that failed that often are
/// left for the next start. Returns how many are still outstanding.
pub(super) async fn retry_outstanding(
    ledger: &Ledger,
    store: &RobotStore,
    most_attempts: Option<u32>,
) -> usize {
    let waiting = match store.settlements().await {
        Ok(waiting) => waiting,
        Err(error) => {
            tracing::warn!(%error, "cannot read the outstanding settlements");
            return 0;
        }
    };
    if !ledger.enabled() {
        // Off: nothing is written. They wait until it is on again.
        return waiting.len();
    }
    let mut left = 0;
    for settlement in waiting {
        if most_attempts.is_some_and(|most| settlement.attempts >= most) {
            left += 1;
            continue;
        }
        let reference = &settlement.reference;
        match apply(ledger, &settlement).await {
            Ok(()) => {
                tracing::info!(agent = %settlement.agent, reference,
                               "an agent's answer is settled after an earlier failure");
                if let Err(error) = store.remove_settlement(reference).await {
                    tracing::warn!(%error, reference, "cannot clear a settled answer");
                    left += 1;
                }
            }
            Err(error) => {
                tracing::error!(%error, agent = %settlement.agent, reference,
                                attempts = settlement.attempts + 1,
                                "still cannot settle an agent's answer in the ledger");
                let _ = store.fail_settlement(reference, &error.to_string()).await;
                left += 1;
            }
        }
    }
    left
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
        let store = db.robot_store();
        let prefix = prefix(HELPER, "w/~/c", "b+1");
        // An earlier answer to the same trigger, finished and kept.
        let first = take(&ledger, "helper", HELPER, &prefix, ALICE, 1000)
            .await
            .unwrap()
            .unwrap();
        assert!(
            settle(
                &ledger,
                &store,
                &first,
                Ending::Finished,
                AgentUsage::default(),
                1000
            )
            .await
        );
        assert_eq!(amounts(&ledger).await, [10, -4]);
        // The answer is redone from 2000 on; the node dies before
        // anything is taken. The earlier answer is not given back.
        clock.set(2000);
        assert!(refund_interrupted(&ledger, &store, HELPER, &prefix, 2000, 2000).await);
        assert_eq!(amounts(&ledger).await, [10, -4]);
        // It dies after taking: that one is given back, once.
        take(&ledger, "helper", HELPER, &prefix, ALICE, 2000)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(ledger.balance(ALICE).await.unwrap(), 2);
        assert!(refund_interrupted(&ledger, &store, HELPER, &prefix, 2000, 2000).await);
        assert!(refund_interrupted(&ledger, &store, HELPER, &prefix, 2000, 2000).await);
        assert_eq!(amounts(&ledger).await, [10, -4, -4, 4]);
        // Another trigger's answers are not touched.
        let other = super::prefix(HELPER, "w/~/c", "b+2");
        assert!(refund_interrupted(&ledger, &store, HELPER, &other, 0, 2000).await);
        assert_eq!(ledger.balance(ALICE).await.unwrap(), 6);
        assert!(ledger.audit().await.unwrap().problems.is_empty());
        db.close().await;
    }

    #[tokio::test]
    async fn settling_twice_changes_nothing() {
        let dir = tempfile::tempdir().unwrap();
        let (db, ledger, _) = ledger(&dir, fixed(4)).await;
        let store = db.robot_store();
        let prefix = prefix(HELPER, "w/~/c", "b+1");
        let charge = take(&ledger, "helper", HELPER, &prefix, ALICE, 1000)
            .await
            .unwrap()
            .unwrap();
        // Cut short after some of it was written: kept.
        assert!(
            settle(
                &ledger,
                &store,
                &charge,
                Ending::CutShort,
                AgentUsage::default(),
                1000
            )
            .await
        );
        assert_eq!(amounts(&ledger).await, [10, -4]);
        // Nothing written: given back, and only once.
        assert!(
            settle(
                &ledger,
                &store,
                &charge,
                Ending::Nothing,
                AgentUsage::default(),
                1000
            )
            .await
        );
        assert!(
            settle(
                &ledger,
                &store,
                &charge,
                Ending::Nothing,
                AgentUsage::default(),
                1000
            )
            .await
        );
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
        assert!(refund_interrupted(&off, &db.robot_store(), HELPER, &prefix, 0, 0).await);
        db.close().await;
    }

    /// A device's ledger on `db`: its owner can switch it off, which is
    /// how these tests make the ledger refuse an entry.
    async fn device_ledger(db: &Database, price: LedgerAgentPrice) -> Ledger {
        let mut config = Config {
            domain: "example.com".to_owned(),
            mode: resonator_server::config::Mode::Device,
            ..Config::default()
        };
        config.ledger.enabled = true;
        config.ledger.agents.insert("helper".to_owned(), price);
        let clock = Arc::new(ManualClock::default());
        clock.set(3000);
        let ledger = Ledger::new(db, &config, clock);
        ledger.start().await.unwrap();
        ledger
    }

    #[tokio::test]
    async fn a_refund_that_fails_is_made_later_and_only_once() {
        let dir = tempfile::tempdir().unwrap();
        let (db, _, _) = ledger(&dir, fixed(4)).await;
        let store = db.robot_store();
        let ledger = device_ledger(&db, fixed(4)).await;
        let prefix = prefix(HELPER, "w/~/c", "b+1");
        let charge = take(&ledger, "helper", HELPER, &prefix, ALICE, 1000)
            .await
            .unwrap()
            .unwrap();
        // The ledger refuses the credit. The refund is on record, so the
        // trigger may count as answered.
        ledger.set_enabled(false).await.unwrap();
        assert!(
            settle(
                &ledger,
                &store,
                &charge,
                Ending::Nothing,
                AgentUsage::default(),
                1500
            )
            .await
        );
        let waiting = store.settlements().await.unwrap();
        assert_eq!(waiting.len(), 1);
        assert_eq!(waiting[0].reference, charge.reference);
        assert_eq!(waiting[0].owner, ALICE);
        assert_eq!(waiting[0].ending, SettlementEnding::Nothing);
        assert_eq!(waiting[0].amount, 4);
        assert_eq!(waiting[0].attempts, 1);
        assert!(waiting[0].last_error.is_some());
        // Still refused: it waits.
        assert_eq!(retry_outstanding(&ledger, &store, None).await, 1);
        ledger.set_enabled(true).await.unwrap();
        assert_eq!(amounts(&ledger).await, [10, -4]);
        db.close().await;

        // Two restarts: the first makes the entry, the second finds
        // nothing left to do.
        for _ in 0..2 {
            let db =
                Database::open(dir.path().join("test.db"), DatabaseOptions::default()).unwrap();
            let store = db.robot_store();
            let ledger = device_ledger(&db, fixed(4)).await;
            assert_eq!(retry_outstanding(&ledger, &store, None).await, 0);
            // The trigger's own check at a start finds the answer settled.
            assert!(refund_interrupted(&ledger, &store, HELPER, &prefix, 0, 3000).await);
            assert!(store.settlements().await.unwrap().is_empty());
            assert_eq!(amounts(&ledger).await, [10, -4, 4]);
            assert_eq!(ledger.balance(ALICE).await.unwrap(), 10);
            assert!(ledger.audit().await.unwrap().problems.is_empty());
            db.close().await;
        }
    }

    #[tokio::test]
    async fn a_settlement_by_tokens_that_fails_keeps_its_usage_and_is_not_a_full_refund() {
        let dir = tempfile::tempdir().unwrap();
        let price = LedgerAgentPrice {
            prompt_price_per_million: 1_000_000,
            completion_price_per_million: 1_000_000,
            hold: 6,
            ..LedgerAgentPrice::default()
        };
        let (db, _, _) = ledger(&dir, price.clone()).await;
        let store = db.robot_store();
        let ledger = device_ledger(&db, price).await;
        let prefix = prefix(HELPER, "w/~/c", "b+1");
        let charge = take(&ledger, "helper", HELPER, &prefix, ALICE, 1000)
            .await
            .unwrap()
            .unwrap();
        let usage = AgentUsage {
            requests: 1,
            prompt_tokens: 1,
            completion_tokens: 1,
        };
        ledger.set_enabled(false).await.unwrap();
        assert!(settle(&ledger, &store, &charge, Ending::Finished, usage, 1500).await);
        ledger.set_enabled(true).await.unwrap();
        let waiting = store.settlements().await.unwrap();
        assert_eq!(waiting[0].ending, SettlementEnding::Finished);
        assert_eq!(
            (waiting[0].prompt_tokens, waiting[0].completion_tokens),
            (1, 1)
        );
        assert_eq!(waiting[0].amount, 4);
        // A trigger left unfinished does not get the whole hold back
        // while the settlement is on record.
        assert!(refund_interrupted(&ledger, &store, HELPER, &prefix, 0, 3000).await);
        assert_eq!(amounts(&ledger).await, [10, -6]);
        // Those that failed too often wait for the next start.
        assert_eq!(retry_outstanding(&ledger, &store, Some(1)).await, 1);
        assert_eq!(retry_outstanding(&ledger, &store, None).await, 0);
        assert_eq!(retry_outstanding(&ledger, &store, None).await, 0);
        assert_eq!(amounts(&ledger).await, [10, -6, 4]);
        assert!(ledger.audit().await.unwrap().problems.is_empty());
        db.close().await;
    }

    #[tokio::test]
    async fn an_interrupted_answer_whose_refund_fails_is_given_back_later() {
        let dir = tempfile::tempdir().unwrap();
        let (db, _, _) = ledger(&dir, fixed(4)).await;
        let store = db.robot_store();
        let ledger = device_ledger(&db, fixed(4)).await;
        let prefix = prefix(HELPER, "w/~/c", "b+1");
        take(&ledger, "helper", HELPER, &prefix, ALICE, 3000)
            .await
            .unwrap()
            .unwrap();
        // The owner's account is gone for a while: the credit is refused.
        let alice = ParticipantId::of(ALICE).unwrap();
        let account = db
            .account_store()
            .get_account(&alice)
            .await
            .unwrap()
            .unwrap();
        db.account_store().remove_account(&alice).await.unwrap();
        assert!(refund_interrupted(&ledger, &store, HELPER, &prefix, 0, 3000).await);
        assert!(refund_interrupted(&ledger, &store, HELPER, &prefix, 0, 3000).await);
        let waiting = store.settlements().await.unwrap();
        assert_eq!(waiting.len(), 1);
        assert_eq!(waiting[0].ending, SettlementEnding::Interrupted);
        assert_eq!(retry_outstanding(&ledger, &store, None).await, 1);
        db.account_store().create_account(account).await.unwrap();
        assert_eq!(amounts(&ledger).await, [10, -4]);
        assert_eq!(retry_outstanding(&ledger, &store, None).await, 0);
        assert_eq!(retry_outstanding(&ledger, &store, None).await, 0);
        assert_eq!(amounts(&ledger).await, [10, -4, 4]);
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
