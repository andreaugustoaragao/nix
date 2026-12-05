//! Core pure-Rust domain logic and V1-compatible contracts for `call-recorder`.

pub mod align;
pub mod coverage;
pub mod error;
pub mod inbox;
pub mod manifest;
pub mod merge;
pub mod organize;
pub mod refine;
pub mod turns;
pub mod wav;

pub use error::{CoreError, Failure, Result};
