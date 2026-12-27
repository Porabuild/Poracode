//! Test entry only. Use the existing Rust library with observable deadlines
//! without adding non-production switches to either helper.
use poracode_relay::{Relay, RelayConfig};
use std::time::Duration;

fn main() -> std::io::Result<()> {
    let ttl = if std::env::var_os("FIXTURE_BIND_FOREVER").is_some() {
        0
    } else {
        200
    };
    let relay = Relay::start(RelayConfig {
        host: "127.0.0.1".to_owned(),
        port: 0,
        request_timeout: Duration::from_millis(650),
        secret_binding_ttl: Duration::from_millis(ttl),
        ..RelayConfig::default()
    })?;
    println!(
        "{{\"event\":\"ready\",\"address\":\"127.0.0.1\",\"port\":{},\"url\":\"{}\"}}",
        relay.local_addr().port(),
        relay.url()
    );
    loop {
        std::thread::park();
    }
}
