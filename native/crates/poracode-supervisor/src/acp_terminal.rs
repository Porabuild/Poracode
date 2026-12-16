//! Native owner for ACP `terminal/create` subprocesses.
//!
//! Terminal commands use the shared provider process lifecycle and framed
//! host transport, but their stdout and stderr are arbitrary binary streams
//! rather than JSONL protocol messages.

use std::io;

pub fn serve() -> io::Result<()> {
    crate::provider_transport::serve_provider_transport("acp-terminal")
}
