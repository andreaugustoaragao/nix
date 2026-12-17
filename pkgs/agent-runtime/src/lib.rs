//! Shared runtime for the two Matrix agents. Each process owns its own
//! transport, authorized tools, database connection and delivery policy.
pub mod conversation;
pub mod engine;
pub mod model;
pub mod rich;
pub mod sandbox;
pub mod work;
