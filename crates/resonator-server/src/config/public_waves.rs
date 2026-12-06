//! The `[public_waves]` section: waves anyone can read at a public
//! address (see `docs/public-waves.md`). Everything is off by default:
//! then no routes exist.

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct PublicWavesConfig {
    /// Whether a participant may make a wave readable by anyone at
    /// `/p/<wave>`.
    pub enabled: bool,
    /// Whether a public wave may also be offered to search engines and
    /// language models (`/robots.txt`, `/sitemap.xml`, `/llms.txt`).
    /// Needs `enabled`.
    pub indexing: bool,
}

impl PublicWavesConfig {
    pub fn is_default(&self) -> bool {
        *self == PublicWavesConfig::default()
    }

    pub(crate) fn validate(&self) -> Result<(), String> {
        if self.indexing && !self.enabled {
            return Err("public_waves.indexing needs public_waves.enabled".to_owned());
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn indexing_needs_public_waves() {
        assert!(PublicWavesConfig::default().validate().is_ok());
        let only_indexing = PublicWavesConfig {
            enabled: false,
            indexing: true,
        };
        assert!(only_indexing.validate().is_err());
        let both = PublicWavesConfig {
            enabled: true,
            indexing: true,
        };
        assert!(both.validate().is_ok());
    }
}
