//! What the remote listener trusts beyond a direct loopback dial. Every list
//! is exact: no wildcard, suffix or echo of what the request claims.

use std::net::IpAddr;

/// Trust inputs a composition root publishes for one listener.
#[derive(Default)]
pub(crate) struct RemoteTrust {
    /// Addresses of the bound listener other devices can reach.
    direct: Vec<String>,
    /// Base URLs the host advertises: custom public URL, Tailscale Serve.
    published: Vec<String>,
    /// Bare advertised name, from `PORACODE_REMOTE_ACCESS_ADVERTISED_HOST`.
    advertised_host: Option<String>,
    /// An advertised URL is still being set up.
    pending: bool,
}

impl RemoteTrust {
    /// Defaults for a listener bound to `bind_host`, before its composition
    /// root publishes anything.
    pub(crate) fn for_listener(bind_host: &str, port: u16, tls: bool) -> Self {
        let scheme = if tls { "https" } else { "http" };
        let url = |host: &str| {
            if host.contains(':') && !host.starts_with('[') {
                format!("{scheme}://[{host}]:{port}")
            } else {
                format!("{scheme}://{host}:{port}")
            }
        };
        let mut direct = Vec::new();
        if let Some(lan) = crate::desktop_remote_access::advertised_lan_ip(bind_host) {
            direct.push(url(&lan));
        }
        if matches!(bind_host, "0.0.0.0" | "::" | "[::]")
            && let Some(tailnet) = local_tailnet_ipv4()
        {
            direct.push(url(&tailnet));
        }
        RemoteTrust {
            direct,
            advertised_host: env("PORACODE_REMOTE_ACCESS_ADVERTISED_HOST"),
            ..Self::default()
        }
    }

    pub(crate) fn set_published(&mut self, urls: Vec<String>) {
        self.published = urls;
    }

    pub(crate) fn set_endpoint_pending(&mut self, pending: bool) {
        self.pending = pending;
    }

    pub(crate) fn endpoint_pending(&self) -> bool {
        self.pending
    }

    /// DNS-rebinding defence: a browser sends the name it resolved in `Host`,
    /// so only IP literals, `localhost` and advertised names are answered.
    pub(crate) fn admits_host(&self, header: &str, bound_port: u16, loopback_peer: bool) -> bool {
        let Some((name, port)) = parse_host(header) else {
            return false;
        };
        let ip = name.parse::<IpAddr>().ok();
        if ip.is_some() || name == "localhost" {
            // An SSH or adb tunnel forwards the port its client dialed. A
            // loopback name cannot be rebound, so that port is not checked.
            let loopback_name = name == "localhost" || ip.is_some_and(|ip| ip.is_loopback());
            return port.is_none_or(|port| port == bound_port) || (loopback_peer && loopback_name);
        }
        let advertised = self
            .advertised_host
            .as_deref()
            .and_then(parse_host)
            .map(|(host, _)| (host, vec![bound_port]));
        let urls = self.published.iter().chain(&self.direct).filter_map(|url| {
            let url = url::Url::parse(url).ok()?;
            let mut ports = vec![bound_port];
            ports.extend(url.port_or_known_default());
            Some((url.host_str()?.to_ascii_lowercase(), ports))
        });
        // The first form naming a host decides its ports.
        advertised
            .into_iter()
            .chain(urls)
            .find(|(host, _)| *host == name)
            .is_some_and(|(_, ports)| port.is_none_or(|port| ports.contains(&port)))
    }
}

/// `name[:port]` from a `Host` value, with brackets removed. Anything else a
/// URL authority could carry is refused. A port is never dropped for being a
/// scheme default: the plain-HTTP listener is not on port 80 unless bound there.
fn parse_host(header: &str) -> Option<(String, Option<u16>)> {
    let header = header.trim().to_ascii_lowercase();
    let (name, port) = crate::managed_routes::authority_host(&header)?;
    // Brackets were already checked to hold an IPv6 address.
    let plain = header.starts_with('[')
        || (!name.is_empty()
            && name
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-' | b'_')));
    let name = name
        .parse::<IpAddr>()
        .map_or_else(|_| name.to_owned(), |ip| ip.to_string());
    plain.then_some((name, port))
}

/// This machine's Tailscale address, found from the route to MagicDNS without
/// sending anything.
fn local_tailnet_ipv4() -> Option<String> {
    let socket = std::net::UdpSocket::bind("0.0.0.0:0").ok()?;
    socket.connect("100.100.100.100:53").ok()?;
    match socket.local_addr().ok()?.ip() {
        IpAddr::V4(ip) if matches!(ip.octets(), [100, 64..=127, _, _]) => Some(ip.to_string()),
        _ => None,
    }
}

fn env(name: &str) -> Option<String> {
    std::env::var(name)
        .ok()
        .map(|value| value.trim().to_owned())
        .filter(|value| !value.is_empty())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn host_values_carrying_more_than_an_authority_are_refused() {
        let trust = RemoteTrust::default();
        for host in [
            "",
            "user@127.0.0.1:49152",
            "127.0.0.1:49152/path",
            "127.0.0.1?x",
            "127.0.0.1#x",
            "127.0.0.1\\evil",
            "127.0.0.1:port",
            "localhost.",
            "localhost.evil.example",
            "127.0.0.1.evil.example",
        ] {
            assert!(!trust.admits_host(host, 49152, true), "{host}");
        }
        assert!(trust.admits_host(" LOCALHOST:49152 ", 49152, false));
    }

    #[test]
    fn an_advertised_name_is_admitted_only_on_the_bound_port() {
        let trust = RemoteTrust {
            advertised_host: Some("MyBox.local".to_owned()),
            ..RemoteTrust::default()
        };
        assert!(trust.admits_host("mybox.local:49152", 49152, false));
        assert!(trust.admits_host("mybox.local", 49152, false));
        assert!(!trust.admits_host("mybox.local:443", 49152, false));
        assert!(!trust.admits_host("other.local:49152", 49152, false));
    }
}
