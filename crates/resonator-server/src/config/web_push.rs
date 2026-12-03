//! The `[web_push]` section: notifications to browsers and installed web
//! apps through their push services (see `docs/web-push.md`). Off by
//! default: no key is made, no routes exist and nothing is sent. Not to
//! be confused with `[push]`, the silent wake of the store apps.

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct WebPushConfig {
    /// Whether Web Push is on. Ignored in device mode, where it is
    /// always off.
    pub enabled: bool,
    /// Who the push services may contact about this server: a `mailto:`
    /// or `https:` URL (the VAPID `sub` claim). Needed when enabled.
    pub subject: String,
    /// Most subscriptions (browsers) per account.
    pub max_subscriptions: usize,
    /// Most pushes per account in ten minutes; 0 for no limit.
    pub max_per_ten_minutes: u32,
    /// For tests only: also accept `http` endpoints and endpoints at
    /// addresses that are not public. Never set this on a real server:
    /// it lets any account make the server call its private network.
    pub allow_private_endpoints: bool,
}

impl Default for WebPushConfig {
    fn default() -> Self {
        Self {
            enabled: false,
            subject: String::new(),
            max_subscriptions: 10,
            max_per_ten_minutes: 30,
            allow_private_endpoints: false,
        }
    }
}

impl WebPushConfig {
    pub fn is_default(&self) -> bool {
        *self == WebPushConfig::default()
    }

    pub(crate) fn validate(&self) -> Result<(), String> {
        if !self.enabled {
            return Ok(());
        }
        let rest = self
            .subject
            .strip_prefix("mailto:")
            .or_else(|| self.subject.strip_prefix("https://"));
        if !matches!(rest, Some(rest) if !rest.is_empty() && !rest.contains([' ', '"', '\\']))
            || !self.subject.is_ascii()
        {
            return Err(
                "web_push.subject must be a mailto: or https:// URL when web_push is enabled"
                    .to_owned(),
            );
        }
        if self.max_subscriptions == 0 {
            return Err("web_push.max_subscriptions must be at least 1".to_owned());
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn off_needs_nothing_and_on_needs_a_subject() {
        let mut config = WebPushConfig::default();
        assert!(!config.enabled && config.validate().is_ok());
        config.enabled = true;
        assert!(config.validate().is_err());
        for subject in [
            "mailto:",
            "admin@example.com",
            "http://example.com",
            "mailto:a b",
        ] {
            config.subject = subject.to_owned();
            assert!(config.validate().is_err(), "{subject}");
        }
        for subject in ["mailto:admin@example.com", "https://example.com/contact"] {
            config.subject = subject.to_owned();
            assert!(config.validate().is_ok(), "{subject}");
        }
        config.max_subscriptions = 0;
        assert!(config.validate().is_err());
    }
}
