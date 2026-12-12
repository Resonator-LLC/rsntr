//! Where the mailboxes come from. Today the configuration file; a setup
//! wave, where people add their own, can be another implementation.

use crate::config::Mailbox;

pub trait AccountStore: Send + Sync {
    /// All mailboxes. The position in the list is not an identity: a
    /// mailbox is known by its address.
    fn mailboxes(&self) -> Vec<Mailbox>;

    fn by_address(&self, address: &str) -> Option<Mailbox> {
        self.mailboxes()
            .into_iter()
            .find(|m| m.address.eq_ignore_ascii_case(address))
    }

    /// The mailboxes of a person, in the order of the list.
    fn of_owner(&self, owner: &str) -> Vec<Mailbox> {
        self.mailboxes()
            .into_iter()
            .filter(|m| m.owner == owner)
            .collect()
    }
}

/// The mailboxes of the configuration file.
pub struct ConfigAccounts(pub Vec<Mailbox>);

impl AccountStore for ConfigAccounts {
    fn mailboxes(&self) -> Vec<Mailbox> {
        self.0.clone()
    }
}
