//! The `[files]` section: the Files projection (see `docs/files.md`).
//! Everything is off by default: then no routes exist.

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct FilesConfig {
    /// Whether clients may list the files of waves and delete
    /// attachments: what the Files projection needs.
    pub enabled: bool,
    /// Whether the folders are also served over WebDAV at `/dav/`, to be
    /// mounted read-only. Needs `enabled`.
    pub webdav: bool,
}

impl FilesConfig {
    pub fn is_default(&self) -> bool {
        *self == FilesConfig::default()
    }

    pub(crate) fn validate(&self) -> Result<(), String> {
        if self.webdav && !self.enabled {
            return Err("files.webdav needs files.enabled".to_owned());
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn webdav_needs_files() {
        assert!(FilesConfig::default().validate().is_ok());
        let only_dav = FilesConfig {
            enabled: false,
            webdav: true,
        };
        assert!(only_dav.validate().is_err());
        let both = FilesConfig {
            enabled: true,
            webdav: true,
        };
        assert!(both.validate().is_ok());
    }
}
