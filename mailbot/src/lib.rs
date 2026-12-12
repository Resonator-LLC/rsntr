//! mailbot: a robot that bridges e-mail and Resonator waves.
//!
//! Mail that arrives (IMAP) becomes messages in waves. A reply the owner
//! writes under such a message is a draft: the robot puts `TO:`, `CC:`,
//! `BCC:` and `SUBJECT:` lines at its top, and sends it (SMTP) when the
//! owner sets a thumbs-up on it. See `README.md`.

pub mod accounts;
pub mod bridge;
pub mod config;
pub mod draft;
pub mod imap;
pub mod mime;
pub mod node;
pub mod smtp;
pub mod store;
