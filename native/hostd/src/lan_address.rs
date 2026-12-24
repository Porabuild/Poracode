//! The IPv4 address to advertise for a wildcard listener. The default route is
//! no guide: with a VPN or a virtual switch it names an address no phone on the
//! local network reaches.

use std::net::Ipv4Addr;

pub(crate) fn detect_lan_ipv4() -> Option<Ipv4Addr> {
    pick(&interfaces())
}

/// The best of the `(interface name, address)` pairs of running interfaces.
fn pick(interfaces: &[(String, Ipv4Addr)]) -> Option<Ipv4Addr> {
    interfaces
        .iter()
        .filter(|(_, ip)| !ip.is_loopback() && !ip.is_link_local() && ip.octets()[0] != 0)
        .map(|(name, ip)| {
            let name = name.to_lowercase();
            (address_score(*ip) + name_score(&name), name, *ip)
        })
        // Highest score first, then by name so the choice is stable.
        .min_by(|left, right| right.0.cmp(&left.0).then_with(|| left.1.cmp(&right.1)))
        .map(|(_, _, ip)| ip)
}

fn address_score(ip: Ipv4Addr) -> i32 {
    match ip.octets() {
        _ if ip.is_private() => 100,
        // Shared address space, which Tailscale uses.
        [100, 64..=127, _, _] => 60,
        _ => 20,
    }
}

/// `name` is lowercase.
fn name_score(name: &str) -> i32 {
    let has = |parts: &[&str]| parts.iter().any(|part| name.contains(part));
    if name.starts_with("veth")
        || has(&[
            "docker", "vbox", "vmware", "virtual", "bridge", "loopback", "wsl",
        ])
    {
        -50
    } else if has(&["vpn", "tailscale", "wireguard", "zerotier", "tun", "tap"]) {
        -20
    } else if name.starts_with("en")
        || name.starts_with("eth")
        || has(&["wi-fi", "wifi", "wlan", "ethernet"])
    {
        10
    } else {
        0
    }
}

/// The IPv4 addresses of the interfaces that are up.
#[cfg(windows)]
fn interfaces() -> Vec<(String, Ipv4Addr)> {
    use windows_sys::Win32::Foundation::{ERROR_BUFFER_OVERFLOW, NO_ERROR};
    use windows_sys::Win32::NetworkManagement::IpHelper::{
        GAA_FLAG_SKIP_ANYCAST, GAA_FLAG_SKIP_DNS_SERVER, GAA_FLAG_SKIP_MULTICAST,
        GetAdaptersAddresses, IF_TYPE_SOFTWARE_LOOPBACK, IP_ADAPTER_ADDRESSES_LH,
    };
    use windows_sys::Win32::NetworkManagement::Ndis::IfOperStatusUp;
    use windows_sys::Win32::Networking::WinSock::{AF_INET, SOCKADDR_IN};

    let flags = GAA_FLAG_SKIP_ANYCAST | GAA_FLAG_SKIP_MULTICAST | GAA_FLAG_SKIP_DNS_SERVER;
    let mut size: u32 = 16 * 1024;
    // `u64` words keep the adapter records aligned.
    let mut buffer: Vec<u64> = Vec::new();
    let mut status = ERROR_BUFFER_OVERFLOW;
    // The list can grow between two calls.
    for _ in 0..3 {
        buffer.resize((size as usize).div_ceil(8), 0);
        // SAFETY: `buffer` holds at least `size` writable, aligned bytes.
        status = unsafe {
            GetAdaptersAddresses(
                u32::from(AF_INET),
                flags,
                std::ptr::null(),
                buffer.as_mut_ptr().cast(),
                &raw mut size,
            )
        };
        if status != ERROR_BUFFER_OVERFLOW {
            break;
        }
    }
    let mut found = Vec::new();
    if status != NO_ERROR {
        return found;
    }
    let mut next = buffer.as_ptr().cast::<IP_ADAPTER_ADDRESSES_LH>();
    // SAFETY: on success the records and everything they point to are inside
    // `buffer`, the lists end in null and the names are NUL terminated.
    while let Some(adapter) = unsafe { next.as_ref() } {
        next = adapter.Next;
        if adapter.OperStatus != IfOperStatusUp || adapter.IfType == IF_TYPE_SOFTWARE_LOOPBACK {
            continue;
        }
        let mut length = 0;
        // SAFETY: as above; the walk stops at the terminator.
        while !adapter.FriendlyName.is_null() && unsafe { *adapter.FriendlyName.add(length) } != 0 {
            length += 1;
        }
        let name = if length == 0 {
            String::new()
        } else {
            // SAFETY: the `length` units before the terminator were just read.
            String::from_utf16_lossy(unsafe {
                std::slice::from_raw_parts(adapter.FriendlyName, length)
            })
        };
        let mut unicast = adapter.FirstUnicastAddress;
        // SAFETY: as above.
        while let Some(address) = unsafe { unicast.as_ref() } {
            unicast = address.Next;
            let socket = address.Address.lpSockaddr;
            // SAFETY: a non-null socket address starts with its family.
            if socket.is_null() || unsafe { (*socket).sa_family } != AF_INET {
                continue;
            }
            // SAFETY: an `AF_INET` socket address is a `SOCKADDR_IN`.
            let ipv4 = unsafe { std::ptr::read_unaligned(socket.cast::<SOCKADDR_IN>()) };
            // SAFETY: every member of the address union is the same four bytes.
            let network_order = unsafe { ipv4.sin_addr.S_un.S_addr };
            found.push((name.clone(), Ipv4Addr::from(u32::from_be(network_order))));
        }
    }
    found
}

/// The IPv4 addresses of the interfaces that are up.
#[cfg(unix)]
fn interfaces() -> Vec<(String, Ipv4Addr)> {
    let mut list = std::ptr::null_mut::<libc::ifaddrs>();
    let mut found = Vec::new();
    // SAFETY: `list` receives a list that is freed below.
    if unsafe { libc::getifaddrs(&raw mut list) } != 0 {
        return found;
    }
    let running = (libc::IFF_UP | libc::IFF_RUNNING) as libc::c_uint;
    let mut next = list;
    // SAFETY: the list and what it points to live until `freeifaddrs`.
    while let Some(entry) = unsafe { next.as_ref() } {
        next = entry.ifa_next;
        if entry.ifa_flags & running != running
            || entry.ifa_flags & libc::IFF_LOOPBACK as libc::c_uint != 0
            || entry.ifa_addr.is_null()
            // SAFETY: a non-null socket address starts with its family.
            || libc::c_int::from(unsafe { (*entry.ifa_addr).sa_family }) != libc::AF_INET
        {
            continue;
        }
        // SAFETY: interface names are NUL-terminated strings.
        let name = unsafe { std::ffi::CStr::from_ptr(entry.ifa_name) };
        // SAFETY: an `AF_INET` socket address is a `sockaddr_in`.
        let ipv4 = unsafe { std::ptr::read_unaligned(entry.ifa_addr.cast::<libc::sockaddr_in>()) };
        found.push((
            name.to_string_lossy().into_owned(),
            Ipv4Addr::from(u32::from_be(ipv4.sin_addr.s_addr)),
        ));
    }
    // SAFETY: `list` came from `getifaddrs` and nothing borrows it any more.
    unsafe { libc::freeifaddrs(list) };
    found
}

#[cfg(not(any(unix, windows)))]
fn interfaces() -> Vec<(String, Ipv4Addr)> {
    Vec::new()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn chosen(interfaces: &[(&str, [u8; 4])]) -> Option<[u8; 4]> {
        let interfaces: Vec<_> = interfaces
            .iter()
            .map(|(name, ip)| ((*name).to_owned(), Ipv4Addr::from(*ip)))
            .collect();
        pick(&interfaces).map(|ip| ip.octets())
    }

    #[test]
    fn the_local_network_wins_over_vpn_and_virtual_adapters() {
        let wifi = [192, 168, 1, 20];
        let tunnel = [10, 8, 0, 2];
        for other in [
            "NordVPN",
            "tun0",
            "utun4",
            "Tailscale",
            "vEthernet (Default Switch)",
            "vEthernet (WSL (Hyper-V firewall))",
            "VMware Network Adapter VMnet8",
            "docker0",
            "veth12ab",
        ] {
            assert_eq!(
                chosen(&[(other, tunnel), ("Wi-Fi", wifi)]),
                Some(wifi),
                "{other}"
            );
        }
        // A private address beats a public or shared one on a better name.
        assert_eq!(
            chosen(&[
                ("Ethernet", [203, 0, 113, 4]),
                ("Tailscale", [100, 100, 1, 1]),
                ("docker0", [172, 17, 0, 1]),
            ]),
            Some([172, 17, 0, 1])
        );
        // A VPN is still better than nothing, and unusable addresses are not.
        assert_eq!(chosen(&[("tun0", tunnel)]), Some(tunnel));
        assert_eq!(
            chosen(&[
                ("eth1", [169, 254, 3, 4]),
                ("lo", [127, 0, 0, 1]),
                ("eth0", [0, 0, 0, 0]),
            ]),
            None
        );
        assert_eq!(
            chosen(&[("eth1", [10, 0, 0, 2]), ("eth0", [10, 0, 0, 1])]),
            Some([10, 0, 0, 1])
        );
    }

    #[test]
    fn this_machine_lists_only_usable_interface_records() {
        for (name, ip) in interfaces() {
            assert!(!name.is_empty());
            assert!(!ip.is_loopback(), "{name} {ip}");
        }
    }
}
