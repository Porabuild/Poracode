//! Modular native agent detection, binary resolution, capability normalization,
//! ACP probing, and status cache persistence for `poracode-hostd`.

pub mod acp_probe;
pub mod binary;
pub mod capabilities;
pub mod providers;
pub mod status_cache;
