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
    /// Addresses or CIDRs whose `X-Forwarded-For` names the real visitor.
    proxies: Vec<String>,
    /// Web apps allowed to call the host cross-origin; never a `Host`.
    apps: Vec<String>,
    /// Public URL the relay registered for this host.
    relay: Option<String>,
    extension_ids: Vec<String>,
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
            ..Self::from_env()
        }
    }

    /// The trust every host process starts with, bound or not.
    pub(crate) fn from_env() -> Self {
        RemoteTrust {
            proxies: env("PORACODE_REMOTE_TRUSTED_PROXIES")
                .map(|raw| parse_proxies(&raw))
                .unwrap_or_default(),
            apps: env("PORACODE_REMOTE_ACCESS_PAIRING_APP_URL")
                .into_iter()
                .collect(),
            extension_ids: poracode_chrome_native_host::resolve_extension_ids(
                env(poracode_chrome_native_host::EXTENSION_IDS_ENV).as_deref(),
            ),
            ..Self::default()
        }
    }

    /// With Remote Access off, only loopback names are answered.
    pub(crate) fn restrict_to_loopback(&mut self) {
        self.direct.clear();
        self.published.clear();
        self.advertised_host = None;
        self.pending = false;
    }

    /// Replace the trusted proxies with a comma-separated list.
    pub(crate) fn set_proxy_list(&mut self, raw: &str) {
        self.proxies = parse_proxies(raw);
    }

    #[cfg(test)]
    pub(crate) fn set_proxies(&mut self, proxies: Vec<String>) {
        self.proxies = proxies;
    }

    pub(crate) fn is_trusted_proxy(&self, address: IpAddr) -> bool {
        let address = address.to_canonical();
        self.proxies.iter().any(|entry| contains(entry, address))
    }

    /// The visitor behind trusted proxies: the hop nearest to us that is not a
    /// proxy itself. Earlier entries are whatever the client claimed.
    pub(crate) fn forwarded_client(&self, forwarded_for: &str) -> Option<String> {
        let hops: Vec<&str> = forwarded_for
            .split(',')
            .map(|hop| unbracket(hop.trim()))
            .filter(|hop| !hop.is_empty())
            .collect();
        hops.iter()
            .rev()
            .find(|hop| {
                !hop.parse::<IpAddr>()
                    .is_ok_and(|ip| self.is_trusted_proxy(ip))
            })
            .or_else(|| hops.last())
            .map(|hop| (*hop).to_owned())
    }

    pub(crate) fn set_app_origins(&mut self, urls: Vec<String>) {
        self.apps = urls;
    }

    pub(crate) fn set_relay_public_url(&mut self, url: &str) {
        self.relay = Some(url.to_owned());
    }

    /// Whether a normalized web origin is one of the listed URLs' origins.
    pub(crate) fn admits_origin(&self, origin: &str) -> bool {
        self.relay
            .iter()
            .chain(&self.published)
            .chain(&self.direct)
            .chain(&self.apps)
            .filter_map(|url| crate::managed_routes::normalize_origin(url))
            .any(|listed| listed == origin)
    }

    /// Exactly a pinned extension's installed origin, with no path or suffix.
    pub(crate) fn is_extension_origin(&self, origin: &str) -> bool {
        origin
            .strip_prefix("chrome-extension://")
            .is_some_and(|id| self.extension_ids.iter().any(|pinned| pinned == id))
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

fn parse_proxies(raw: &str) -> Vec<String> {
    raw.split(',')
        .map(str::trim)
        .filter(|entry| !entry.is_empty())
        .map(str::to_owned)
        .collect()
}

/// Whether a canonical `address` is `entry` or inside its CIDR. A malformed
/// entry matches nothing.
fn contains(entry: &str, address: IpAddr) -> bool {
    let Some((network, prefix)) = entry.split_once('/') else {
        return entry
            .parse::<IpAddr>()
            .is_ok_and(|entry| entry.to_canonical() == address);
    };
    if prefix.is_empty() || !prefix.bytes().all(|b| b.is_ascii_digit()) {
        return false;
    }
    let (Ok(network), Ok(prefix)) = (network.parse::<IpAddr>(), prefix.parse::<u32>()) else {
        return false;
    };
    let (network, address, width) = match (network, address) {
        (IpAddr::V4(network), IpAddr::V4(address)) => (
            u128::from(u32::from(network)),
            u128::from(u32::from(address)),
            32,
        ),
        (IpAddr::V6(network), IpAddr::V6(address)) => {
            (u128::from(network), u128::from(address), 128)
        }
        _ => return false,
    };
    prefix <= width
        && (network ^ address)
            .checked_shr(width - prefix)
            .unwrap_or_default()
            == 0
}

/// `[2001:db8::1]:443` as the bare address a proxy entry is written as.
fn unbracket(hop: &str) -> &str {
    hop.strip_prefix('[')
        .and_then(|rest| rest.split_once(']'))
        .map_or(hop, |(address, _)| address)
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
#[allow(clippy::expect_used)]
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

    #[test]
    fn only_listed_addresses_and_ranges_are_trusted_proxies() {
        let ip = |value: &str| value.parse::<IpAddr>().expect("ip");
        let mut trust = RemoteTrust::default();
        assert!(!trust.is_trusted_proxy(ip("127.0.0.1")));
        trust.set_proxies(parse_proxies(
            " 127.0.0.1 ,10.1.0.0/16, fd00::/8,, not-an-ip, 10.2.0.0/33, 10.3.0.0/x",
        ));
        for trusted in ["127.0.0.1", "::ffff:127.0.0.1", "10.1.200.3", "fd00::5"] {
            assert!(trust.is_trusted_proxy(ip(trusted)), "{trusted}");
        }
        for other in ["127.0.0.2", "10.2.0.1", "10.3.0.1", "fe80::1", "::1"] {
            assert!(!trust.is_trusted_proxy(ip(other)), "{other}");
        }
        assert!(parse_proxies(" , ").is_empty());
    }

    #[test]
    fn the_forwarded_visitor_is_the_nearest_untrusted_hop() {
        let mut trust = RemoteTrust::default();
        trust.set_proxies(vec!["10.0.0.0/8".to_owned()]);
        let visitor = |hops: &str| trust.forwarded_client(hops);
        assert_eq!(
            visitor("1.1.1.1, 2.2.2.2, 10.0.0.1").as_deref(),
            Some("2.2.2.2")
        );
        assert_eq!(visitor("[2001:db8::1]:443").as_deref(), Some("2001:db8::1"));
        // Every hop trusted: keep the one our own proxy appended.
        assert_eq!(visitor("10.0.0.9, 10.0.0.1").as_deref(), Some("10.0.0.1"));
        assert_eq!(visitor(" , "), None);
    }
}
