// UPSTREAM(blood/static-msvc-crt): use the static CRT declarations before any headers.
#ifdef _WIN32
#undef _DLL
#endif
#ifdef _WIN32
#define WIN32_LEAN_AND_MEAN
#ifndef _WIN32_WINNT
#define _WIN32_WINNT 0x0601
#endif
#endif
#ifndef _WIN32
#ifndef _DEFAULT_SOURCE
#define _DEFAULT_SOURCE
#endif
#endif
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#ifdef _WIN32
#include <winsock2.h>
#include <ws2tcpip.h>
#include <windows.h>
#include <iphlpapi.h>
extern void pc_hd_wsa_once(void);
typedef SOCKET mdns_fd;
#define MDNS_BAD INVALID_SOCKET
#define mdns_close closesocket
#else
#include <arpa/inet.h>
#include <errno.h>
#include <fcntl.h>
#include <ifaddrs.h>
#include <net/if.h>
#include <netinet/in.h>
#include <sys/socket.h>
#include <unistd.h>
typedef int mdns_fd;
#define MDNS_BAD (-1)
#define mdns_close close
#endif

// Match lan_address.rs: prefer an up, physical LAN over VPNs and virtual
// switches. Do not send a discovery probe or consult a public DNS server.
struct candidate {
    int score;
    char name[1024];
    struct in_addr ip;
};

static int preference(const char *name) {
    if (!strncmp(name, "veth", 4) || strstr(name, "docker") || strstr(name, "vbox") ||
        strstr(name, "vmware") || strstr(name, "virtual") || strstr(name, "bridge") ||
        strstr(name, "loopback") || strstr(name, "wsl")) return -50;
    if (strstr(name, "vpn") || strstr(name, "tailscale") || strstr(name, "wireguard") ||
        strstr(name, "zerotier") || strstr(name, "tun") || strstr(name, "tap")) return -20;
    return !strncmp(name, "en", 2) || !strncmp(name, "eth", 3) || strstr(name, "wi-fi") ||
        strstr(name, "wifi") || strstr(name, "wlan") || strstr(name, "ethernet") ? 10 : 0;
}

static void consider(struct candidate *best, const char *label, struct in_addr ip) {
    uint32_t v = ntohl(ip.s_addr);
    unsigned a = v >> 24, b = (v >> 16) & 255;
    if (!a || a == 127 || (a == 169 && b == 254)) return;
    char name[sizeof(best->name)];
    size_t i = 0;
    for (; label[i] && i + 1 < sizeof(name); ++i) {
        char c = label[i];
        name[i] = c >= 'A' && c <= 'Z' ? (char)(c + 32) : c;
    }
    name[i] = 0;
    int score = (a == 10 || (a == 172 && b >= 16 && b <= 31) || (a == 192 && b == 168)) ?
        100 : (a == 100 && b >= 64 && b <= 127) ? 60 : 20;
    score += preference(name);
    if (score > best->score || (score == best->score && strcmp(name, best->name) < 0)) {
        best->score = score;
        memcpy(best->name, name, i + 1);
        best->ip = ip;
    }
}

static struct in_addr lan_ipv4(void) {
    struct candidate best = {0};
    best.score = -100;
    best.ip.s_addr = htonl(INADDR_LOOPBACK);
#ifdef _WIN32
    ULONG size = 16384;
    for (int attempt = 0; attempt < 3 && size && size <= 4194304; ++attempt) {
        IP_ADAPTER_ADDRESSES *list = (IP_ADAPTER_ADDRESSES *)malloc(size);
        if (!list) break;
        ULONG result = GetAdaptersAddresses(AF_INET, GAA_FLAG_SKIP_ANYCAST |
            GAA_FLAG_SKIP_DNS_SERVER | GAA_FLAG_SKIP_MULTICAST, NULL, list, &size);
        if (result == NO_ERROR) {
            for (IP_ADAPTER_ADDRESSES *it = list; it; it = it->Next) {
                if (it->OperStatus != IfOperStatusUp || it->IfType == IF_TYPE_SOFTWARE_LOOPBACK) continue;
                char name[1024] = {0};
                if (it->FriendlyName && !WideCharToMultiByte(CP_UTF8, 0, it->FriendlyName,
                    -1, name, (int)sizeof(name), NULL, NULL)) name[0] = 0;
                for (IP_ADAPTER_UNICAST_ADDRESS *a = it->FirstUnicastAddress; a; a = a->Next) {
                    const struct sockaddr *sa = a->Address.lpSockaddr;
                    if (sa && sa->sa_family == AF_INET) consider(&best, name, ((const struct sockaddr_in *)sa)->sin_addr);
                }
            }
        }
        free(list);
        if (result != ERROR_BUFFER_OVERFLOW) break;
    }
#else
    struct ifaddrs *list = NULL;
    if (!getifaddrs(&list)) {
        const unsigned up = IFF_UP | IFF_RUNNING;
        for (const struct ifaddrs *it = list; it; it = it->ifa_next) {
            if ((it->ifa_flags & up) != up || (it->ifa_flags & IFF_LOOPBACK) ||
                !it->ifa_addr || !it->ifa_name || it->ifa_addr->sa_family != AF_INET) continue;
            consider(&best, it->ifa_name, ((const struct sockaddr_in *)it->ifa_addr)->sin_addr);
        }
        freeifaddrs(list);
    }
#endif
    return best.ip;
}

// Resolve policy from the actual bound TCP address. A hostname can resolve
// to loopback even if the spelling in the command line does not suggest it.
int32_t pc_hd_mdns_addr(int64_t fd, uint8_t *out, size_t cap) {
    struct sockaddr_storage ss;
    socklen_t len = sizeof(ss);
    if (fd < 0 || !out || cap < 4 || getsockname((mdns_fd)fd, (struct sockaddr *)&ss, &len)) return -1;
    struct in_addr ip;
    if (ss.ss_family == AF_INET) {
        ip = ((struct sockaddr_in *)&ss)->sin_addr;
        if ((ntohl(ip.s_addr) >> 24) == 127) return 1;
    } else if (ss.ss_family == AF_INET6) {
        const struct in6_addr *ip6 = &((struct sockaddr_in6 *)&ss)->sin6_addr;
        if (IN6_IS_ADDR_LOOPBACK(ip6)) return 1;
        if (IN6_IS_ADDR_V4MAPPED(ip6)) {
            memcpy(&ip, &ip6->s6_addr[12], 4);
            if ((ntohl(ip.s_addr) >> 24) == 127) return 1;
        } else if (IN6_IS_ADDR_UNSPECIFIED(ip6)) ip.s_addr = 0;
        else return 6;
    } else return -1;
    if (!ip.s_addr) ip = lan_ipv4();
    memcpy(out, &ip.s_addr, 4);
    return 4;
}

void pc_hd_mdns_close(int64_t fd) {
    if (fd >= 0) mdns_close((mdns_fd)fd);
}

// A local-only socket can be opened and inspected without joining a group.
int64_t pc_hd_mdns_open(uint8_t discovery) {
#ifdef _WIN32
    pc_hd_wsa_once();
    mdns_fd s = WSASocketW(AF_INET, SOCK_DGRAM, IPPROTO_UDP, NULL, 0,
        WSA_FLAG_OVERLAPPED | WSA_FLAG_NO_HANDLE_INHERIT);
    DWORD ttl = 255, loop = 0;
    u_long nonblocking = 1;
#else
    mdns_fd s = socket(AF_INET, SOCK_DGRAM, IPPROTO_UDP);
    unsigned char ttl = 255, loop = 0;
#endif
    if (s == MDNS_BAD) return -1;
    int enabled = 1;
    struct sockaddr_in address = {0};
    struct ip_mreq membership = {0};
    address.sin_family = AF_INET;
    address.sin_port = discovery ? htons(5353) : 0;
    if (!discovery) address.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
    membership.imr_multiaddr.s_addr = htonl(0xe00000fbU);
#ifdef _WIN32
    if (ioctlsocket(s, FIONBIO, &nonblocking)) goto failed;
#else
    if (fcntl(s, F_SETFD, FD_CLOEXEC) < 0 || fcntl(s, F_SETFL, O_NONBLOCK) < 0) goto failed;
#endif
#define MDNS_OPT(level, key, value) setsockopt(s, level, key, (const char *)&(value), sizeof(value))
    if (MDNS_OPT(SOL_SOCKET, SO_REUSEADDR, enabled)) goto failed;
#ifdef __APPLE__
    if (MDNS_OPT(SOL_SOCKET, SO_REUSEPORT, enabled)) goto failed;
#endif
    if (bind(s, (struct sockaddr *)&address, sizeof(address)) ||
        (discovery && MDNS_OPT(IPPROTO_IP, IP_ADD_MEMBERSHIP, membership)) ||
        MDNS_OPT(IPPROTO_IP, IP_MULTICAST_LOOP, loop) ||
        MDNS_OPT(IPPROTO_IP, IP_MULTICAST_TTL, ttl) ||
        MDNS_OPT(SOL_SOCKET, SO_BROADCAST, enabled)) goto failed;
#undef MDNS_OPT
    return (int64_t)s;
failed:
    mdns_close(s);
    return -1;
}

// Six network-order bytes carry the source address and port for a reply.
// Never expose or retain a pointer into Blood-owned memory.
int32_t pc_hd_mdns_recv(int64_t fd, uint8_t *buf, size_t cap) {
    if (fd < 0 || !buf || cap != 65541) return -1;
    struct sockaddr_in peer = {0};
    socklen_t len = sizeof(peer);
    int n = (int)recvfrom((mdns_fd)fd, (char *)buf + 6, 65535, 0, (struct sockaddr *)&peer, &len);
    if (n < 0) {
#ifdef _WIN32
        int e = WSAGetLastError();
        if (e == WSAEINTR || e == WSAETIMEDOUT || e == WSAEWOULDBLOCK ||
            e == WSAECONNRESET || e == WSAECONNREFUSED) return 0;
#else
        if (errno == EINTR || errno == ETIMEDOUT || errno == EAGAIN ||
            errno == EWOULDBLOCK || errno == ECONNRESET || errno == ECONNREFUSED) return 0;
#endif
        return -1;
    }
    memcpy(buf, &peer.sin_addr.s_addr, 4);
    memcpy(buf + 4, &peer.sin_port, 2);
    return n;
}

int32_t pc_hd_mdns_send(int64_t fd, const uint8_t *data, size_t n, const uint8_t *peer, size_t len) {
    if (fd < 0 || !data || !n || n > 65507 || (len && (!peer || len != 6))) return 0;
    struct sockaddr_in dest = {0};
    dest.sin_family = AF_INET;
    dest.sin_port = htons(5353);
    dest.sin_addr.s_addr = htonl(0xe00000fbU);
    if (len == 6) {
        memcpy(&dest.sin_addr.s_addr, peer, 4);
        memcpy(&dest.sin_port, peer + 4, 2);
        if (!dest.sin_port || !dest.sin_addr.s_addr || (ntohl(dest.sin_addr.s_addr) >> 24) >= 224) return 0;
    }
    return sendto((mdns_fd)fd, (const char *)data, (int)n, 0,
        (const struct sockaddr *)&dest, sizeof(dest)) == (int)n;
}
