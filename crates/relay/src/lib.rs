//! The relay: hosts dial out to it, browsers reach them at `<name>.<domain>`.

pub mod registry;
mod server;

pub use server::{serve, Bound, Config};
