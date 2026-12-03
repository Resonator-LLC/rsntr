//! The `[ledger]` section: the balances accounts hold on this server
//! (see `docs/ledger.md`). Off by default: nothing of it runs, no route
//! is served and agents keep their daily budgets.

use std::collections::BTreeMap;
use std::path::PathBuf;

use serde::{Deserialize, Serialize};

/// What a trusted service's token may do.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum LedgerScope {
    /// Read any account's balance and entries.
    Read,
    Credit,
    Debit,
    Transfer,
}

/// A trusted outside service (`[[ledger.services]]`), such as a payment
/// service that credits accounts.
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct LedgerServiceConfig {
    /// The service's name: lower-case letters, digits, `-` and `_`. Its
    /// entries record it as `service:<name>`.
    pub name: String,
    /// The file that holds the service's token (one line, at least 32
    /// characters), read when the server starts. The token itself is
    /// never in the configuration.
    pub token_file: PathBuf,
    /// `read`, `credit`, `debit`, `transfer`.
    pub scopes: Vec<LedgerScope>,
}

/// What an answer of a built-in agent costs (`[ledger.agents.<name>]`).
/// Either `price`, or the two prices by tokens with `hold`.
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct LedgerAgentPrice {
    /// A fixed price per answer, in the smallest unit.
    pub price: u64,
    /// The price of a million prompt tokens, in the smallest unit.
    pub prompt_price_per_million: u64,
    /// The price of a million completion tokens, in the smallest unit.
    pub completion_price_per_million: u64,
    /// By tokens: what is taken before the model is asked. The answer's
    /// real price is settled against it afterwards.
    pub hold: u64,
}

/// How an agent's answer is priced.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AgentPricing {
    Fixed {
        price: i64,
    },
    Tokens {
        prompt_per_million: u64,
        completion_per_million: u64,
        hold: i64,
    },
}

impl AgentPricing {
    /// By tokens: the price of an answer that used this many, rounded up
    /// to a whole unit.
    pub fn token_price(self, prompt_tokens: u64, completion_tokens: u64) -> i64 {
        let AgentPricing::Tokens {
            prompt_per_million,
            completion_per_million,
            ..
        } = self
        else {
            return 0;
        };
        let millionths = u128::from(prompt_tokens) * u128::from(prompt_per_million)
            + u128::from(completion_tokens) * u128::from(completion_per_million);
        i64::try_from(millionths.div_ceil(1_000_000)).unwrap_or(i64::MAX)
    }
}

impl LedgerAgentPrice {
    /// The pricing these settings describe, or what is wrong with them.
    pub fn pricing(&self) -> Result<AgentPricing, String> {
        let by_tokens = self.prompt_price_per_million > 0 || self.completion_price_per_million > 0;
        let amount = |value: u64, name: &str| {
            i64::try_from(value).map_err(|_| format!("{name} is too large"))
        };
        match (self.price > 0, by_tokens) {
            (true, true) => Err("set either price or the prices by tokens, not both".to_owned()),
            (false, false) => Err("set price, or the prices by tokens and hold".to_owned()),
            (true, false) if self.hold > 0 => Err("hold goes with the prices by tokens".to_owned()),
            (true, false) => Ok(AgentPricing::Fixed {
                price: amount(self.price, "price")?,
            }),
            (false, true) if self.hold == 0 => {
                Err("the prices by tokens need hold (at least 1)".to_owned())
            }
            (false, true) => Ok(AgentPricing::Tokens {
                prompt_per_million: self.prompt_price_per_million,
                completion_per_million: self.completion_price_per_million,
                hold: amount(self.hold, "hold")?,
            }),
        }
    }
}

/// The `[ledger]` section.
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct LedgerConfig {
    /// Whether the server keeps a ledger. In device mode the owner can
    /// also switch it on in the settings.
    pub enabled: bool,
    /// What people see as the unit's name; empty for none. A balance is a
    /// whole number of the smallest unit.
    pub unit_name: String,
    /// How many digits of a balance are shown after the decimal point (2:
    /// a balance of 1250 is shown as 12.50).
    pub unit_decimals: u8,
    /// Whether debits may take a balance below zero.
    pub allow_negative: bool,
    /// The trusted services that may change balances over HTTP.
    pub services: Vec<LedgerServiceConfig>,
    /// The price of an answer of each built-in agent, by agent name.
    pub agents: BTreeMap<String, LedgerAgentPrice>,
}

/// The fewest characters of a service token.
pub const MIN_SERVICE_TOKEN_CHARS: usize = 32;

impl LedgerConfig {
    pub fn is_default(&self) -> bool {
        *self == LedgerConfig::default()
    }

    /// The pricing of the agent `name`, if one is set.
    pub fn agent_pricing(&self, name: &str) -> Option<AgentPricing> {
        self.agents.get(name)?.pricing().ok()
    }

    /// Checks the section; `agents` are the names of the configured
    /// built-in agents that are to run. The error is the message for the
    /// operator.
    pub(crate) fn validate(&self, agents: &[&str]) -> Result<(), String> {
        if self.unit_name.chars().count() > 32 || self.unit_name.chars().any(char::is_control) {
            return Err(
                "ledger.unit_name: at most 32 characters, no control characters".to_owned(),
            );
        }
        if self.unit_decimals > 18 {
            return Err("ledger.unit_decimals must be at most 18".to_owned());
        }
        let mut names = std::collections::BTreeSet::new();
        for service in &self.services {
            let name = &service.name;
            let valid = !name.is_empty()
                && name.len() <= 64
                && name
                    .chars()
                    .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || "-_".contains(c));
            if !valid {
                return Err(format!(
                    "ledger.services: '{name}' is not a valid service name (lower-case letters, \
                     digits, '-' and '_')"
                ));
            }
            if !names.insert(name.as_str()) {
                return Err(format!("ledger.services: two services are named '{name}'"));
            }
            if service.token_file.as_os_str().is_empty() {
                return Err(format!("ledger.services.{name}: token_file must be set"));
            }
            if service.scopes.is_empty() {
                return Err(format!(
                    "ledger.services.{name}: scopes must name at least one of read, credit, \
                     debit, transfer"
                ));
            }
        }
        for (name, price) in &self.agents {
            if let Err(message) = price.pricing() {
                return Err(format!("ledger.agents.{name}: {message}"));
            }
        }
        // Nothing is free: with the ledger on, every agent has a price.
        if self.enabled {
            for name in agents {
                if !self.agents.contains_key(*name) {
                    return Err(format!(
                        "ledger.agents.{name}: with the ledger on, the agent '{name}' needs a \
                         price"
                    ));
                }
            }
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_ledger_is_off_by_default() {
        let ledger = LedgerConfig::default();
        assert!(!ledger.enabled && ledger.is_default());
        assert!(ledger.validate(&["helper"]).is_ok());
    }

    #[test]
    fn a_section_parses_and_is_checked() {
        let text = r#"
enabled = true
unit_name = "Credits"
unit_decimals = 2

[[services]]
name = "payments"
token_file = "/etc/resonator/payments.token"
scopes = ["read", "credit"]

[agents.helper]
price = 5

[agents.writer]
prompt_price_per_million = 300
completion_price_per_million = 1500
hold = 20
"#;
        let ledger: LedgerConfig = toml::from_str(text).unwrap();
        ledger.validate(&["helper", "writer"]).unwrap();
        assert_eq!(
            ledger.agent_pricing("helper"),
            Some(AgentPricing::Fixed { price: 5 })
        );
        let writer = ledger.agent_pricing("writer").unwrap();
        // 1000 * 300 + 2000 * 1500 = 3.3 units, rounded up.
        assert_eq!(writer.token_price(1000, 2000), 4);
        assert_eq!(writer.token_price(0, 0), 0);
        assert_eq!(writer.token_price(1, 0), 1);
        assert_eq!(ledger.agent_pricing("nobody"), None);
        // An agent without a price.
        assert!(ledger.validate(&["helper", "writer", "third"]).is_err());
        let off = LedgerConfig {
            enabled: false,
            ..ledger.clone()
        };
        assert!(off.validate(&["third"]).is_ok());
    }

    #[test]
    fn wrong_settings_are_reported() {
        let check = |text: &str| {
            toml::from_str::<LedgerConfig>(text)
                .map_err(|e| e.to_string())
                .and_then(|ledger| ledger.validate(&[]))
        };
        for text in [
            "unit_decimals = 19",
            "unit_name = \"a\\nb\"",
            "[[services]]\nname = \"Pay\"\ntoken_file = \"t\"\nscopes = [\"read\"]",
            "[[services]]\nname = \"pay\"\nscopes = [\"read\"]",
            "[[services]]\nname = \"pay\"\ntoken_file = \"t\"",
            "[[services]]\nname = \"pay\"\ntoken_file = \"t\"\nscopes = [\"everything\"]",
            "[[services]]\nname = \"pay\"\ntoken_file = \"t\"\nscopes = [\"read\"]\n\
             [[services]]\nname = \"pay\"\ntoken_file = \"u\"\nscopes = [\"read\"]",
            "[agents.a]",
            "[agents.a]\nprice = 1\nhold = 2",
            "[agents.a]\nprice = 1\nprompt_price_per_million = 2\nhold = 2",
            "[agents.a]\nprompt_price_per_million = 2",
            "[agents.a]\nprice = 18446744073709551615",
            "token = \"secret\"",
        ] {
            assert!(check(text).is_err(), "{text}");
        }
    }
}
