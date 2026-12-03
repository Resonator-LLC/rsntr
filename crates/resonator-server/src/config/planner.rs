//! The `[planner]` section: what the node does for planner items with no
//! client open (see `docs/reminders.md`). Everything is off by default:
//! then no job runs, no routes exist and the tables stay empty.

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct PlannerConfig {
    /// Whether the node rings reminders when they are due: a notice to
    /// open clients and, with Web Push on, a push.
    pub reminders: bool,
    /// Whether accounts may have a calendar address: a secret URL that
    /// gives their dated items as a calendar file.
    pub calendar: bool,
    /// The time zone of items that name none, as a name of the time-zone
    /// database (`Europe/Berlin`). Empty means UTC.
    pub zone: String,
}

impl PlannerConfig {
    pub fn is_default(&self) -> bool {
        *self == PlannerConfig::default()
    }

    /// Whether the job that follows items runs: for reminders or for the
    /// calendar address.
    pub fn on(&self) -> bool {
        self.reminders || self.calendar
    }

    /// The zone of items that name none.
    pub fn fallback_zone(&self) -> &str {
        if self.zone.is_empty() {
            "UTC"
        } else {
            &self.zone
        }
    }

    pub(crate) fn validate(&self) -> Result<(), String> {
        if !self.zone.is_empty() && crate::planner::dates::zone(&self.zone).is_none() {
            return Err(format!(
                "planner.zone: '{}' is not a time zone (use a name such as Europe/Berlin)",
                self.zone
            ));
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn off_by_default_and_the_zone_must_exist() {
        let mut config = PlannerConfig::default();
        assert!(!config.on() && config.is_default() && config.validate().is_ok());
        assert_eq!(config.fallback_zone(), "UTC");
        config.calendar = true;
        assert!(config.on());
        config.zone = "Asia/Yerevan".to_owned();
        assert!(config.validate().is_ok());
        assert_eq!(config.fallback_zone(), "Asia/Yerevan");
        config.zone = "Mars/Phobos".to_owned();
        assert!(config.validate().is_err());
    }
}
