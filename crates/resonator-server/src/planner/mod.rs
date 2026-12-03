//! Planner items in the node: reminders that ring with no client open, and
//! the calendar address. See `docs/reminders.md`.
//!
//! A planner item is a wave (`client/src/planner/README.md`). The web
//! client reads and writes items; the node only reads them, here:
//!
//! - [`item`], [`dates`] and [`ics`] mirror the client's TypeScript for
//!   what the node needs. The two are kept in step by shared test files
//!   (`testdata/planner/items.json`), read by the tests of both.
//! - [`Planner`] is the job. It follows the waves on the wave bus, keeps
//!   which waves are items of which local account and when their
//!   reminders are due, and rings the due ones.
//!
//! Off unless `[planner]` sets it. While off, nothing here runs.

pub mod dates;
pub mod ics;
pub mod item;
mod job;

#[cfg(test)]
mod tests;

pub use job::{GRACE, Planner, PlannerSettings};
