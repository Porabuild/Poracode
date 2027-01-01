// Cross-platform TCP socket primitives for Wave 4 poracode-hostd.
// UPSTREAM(blood/static-msvc-crt): Blood passes -fms-runtime-lib=dll for C objects.
#ifdef _WIN32
#undef _DLL
#endif
#include <stdint.h>
#include <stdio.h>
#include <stddef.h>
#include <string.h>

#ifdef _WIN32
#define WIN32_LEAN_AND_MEAN
#include <io.h>
#include <winsock2.h>
#include <ws2tcpip.h>
typedef SOCKET pc_sock_t;
#define PC_INVALID_SOCK INVALID_SOCKET
static BOOL CALLBACK wsa_init_cb(PINIT_ONCE once, PVOID param, PVOID *ctx) {
    (void)once; (void)param; (void)ctx;
    WSADATA d;
    (void)WSAStartup(MAKEWORD(2, 2), &d);
    return TRUE;
}
void pc_hd_wsa_once(void) {
    static INIT_ONCE g_wsa_once = INIT_ONCE_STATIC_INIT;
    InitOnceExecuteOnce(&g_wsa_once, wsa_init_cb, NULL, NULL);
}
static int close_sock(pc_sock_t s) { return closesocket(s); }
#else
#include <arpa/inet.h>
#include <errno.h>
#include <fcntl.h>
#include <netdb.h>
#include <netinet/in.h>
#include <netinet/tcp.h>
#include <poll.h>
#include <sys/socket.h>
#include <sys/time.h>
#include <time.h>
#include <unistd.h>
typedef int pc_sock_t;
#define PC_INVALID_SOCK (-1)
void pc_hd_wsa_once(void) {}
static int close_sock(pc_sock_t s) { return close(s); }
#endif

static void set_cloexec(pc_sock_t s) {
#ifndef _WIN32
    fcntl(s, F_SETFD, FD_CLOEXEC);
#else
    (void)s;
#endif
}

static void set_nosigpipe(pc_sock_t s) {
#ifdef SO_NOSIGPIPE
    int yes = 1;
    setsockopt(s, SOL_SOCKET, SO_NOSIGPIPE, &yes, sizeof(yes));
#else
    (void)s;
#endif
}

static void set_nonblocking(pc_sock_t s, int nb);

static struct addrinfo *resolve_tcp_addr(const uint8_t *host, size_t host_len, uint16_t port, int allow_zero_port, int passive) {
    pc_hd_wsa_once();
    char hbuf[256];
    if (!host || host_len == 0 || host_len >= sizeof(hbuf)) return NULL;
    if (memchr(host, 0, host_len) != NULL) return NULL;
    if (!allow_zero_port && port == 0) return NULL;
    memcpy(hbuf, host, host_len);
    hbuf[host_len] = '\0';
    char *target = hbuf;
    if (target[0] == '[' && host_len > 2 && target[host_len - 1] == ']') {
        target[host_len - 1] = '\0';
        target++;
    }
    char pbuf[16];
    if (port == 0) {
        pbuf[0] = '0'; pbuf[1] = '\0';
    } else {
        char tmp[16];
        int pn = 0;
        unsigned v = port;
        while (v > 0) { tmp[pn++] = (char)('0' + (v % 10)); v /= 10; }
        for (int i = 0; i < pn; ++i) pbuf[i] = tmp[pn - 1 - i];
        pbuf[pn] = '\0';
    }
    struct addrinfo hints, *res = NULL;
    memset(&hints, 0, sizeof(hints));
    hints.ai_family = AF_UNSPEC;
    hints.ai_socktype = SOCK_STREAM;
    if (passive) hints.ai_flags = AI_PASSIVE;
    if (getaddrinfo(target, pbuf, &hints, &res) != 0) return NULL;
    return res;
}

static void set_exclusive_or_reuse(pc_sock_t fd) {
    int yes = 1;
#ifdef _WIN32
    setsockopt(fd, SOL_SOCKET, SO_EXCLUSIVEADDRUSE, (const char *)&yes, sizeof(yes));
#else
    setsockopt(fd, SOL_SOCKET, SO_REUSEADDR, (const char *)&yes, sizeof(yes));
#endif
}

int64_t pc_hd_tcp_listen(const uint8_t *host, size_t host_len, uint16_t port) {
    struct addrinfo *res = resolve_tcp_addr(host, host_len, port, 1, 1);
    if (!res) return -1;
    pc_sock_t fd = PC_INVALID_SOCK;
    for (struct addrinfo *ai = res; ai; ai = ai->ai_next) {
        fd = socket(ai->ai_family, ai->ai_socktype, ai->ai_protocol);
        if (fd == PC_INVALID_SOCK) continue;
        set_cloexec(fd);
        set_exclusive_or_reuse(fd);
        if (bind(fd, ai->ai_addr, (socklen_t)ai->ai_addrlen) == 0 && listen(fd, 128) == 0) {
            set_nonblocking(fd, 1);
            break;
        }
        close_sock(fd);
        fd = PC_INVALID_SOCK;
    }
    freeaddrinfo(res);
    return fd == PC_INVALID_SOCK ? -1 : (int64_t)fd;
}

int32_t pc_hd_tcp_port(int64_t fd) {
    struct sockaddr_storage ss;
    socklen_t len = sizeof(ss);
    if (getsockname((pc_sock_t)fd, (struct sockaddr *)&ss, &len) != 0) return -1;
    if (ss.ss_family == AF_INET) return (int32_t)ntohs(((struct sockaddr_in *)&ss)->sin_port);
    if (ss.ss_family == AF_INET6) return (int32_t)ntohs(((struct sockaddr_in6 *)&ss)->sin6_port);
    return -1;
}

int64_t pc_hd_tcp_accept(int64_t listen_fd, int32_t timeout_ms) {
#ifndef _WIN32
    struct pollfd pfd;
    pfd.fd = (int)listen_fd;
    pfd.events = POLLIN;
    pfd.revents = 0;
    int r = poll(&pfd, 1, timeout_ms);
    if (r == 0) return -2; // timeout
    if (r < 0) return errno == EINTR ? -2 : -1;
    if (pfd.revents & (POLLERR | POLLNVAL)) return -1;
#else
    fd_set rfds;
    FD_ZERO(&rfds);
    FD_SET((SOCKET)listen_fd, &rfds);
    struct timeval tv = {timeout_ms / 1000, (timeout_ms % 1000) * 1000};
    int r = select(0, &rfds, NULL, NULL, timeout_ms < 0 ? NULL : &tv);
    if (r == 0) return -2;
    if (r < 0) return -1;
#endif
    struct sockaddr_storage ss;
    socklen_t slen = sizeof(ss);
    pc_sock_t c = accept((pc_sock_t)listen_fd, (struct sockaddr *)&ss, &slen);
    if (c == PC_INVALID_SOCK) {
#ifdef _WIN32
        int werr = WSAGetLastError();
        if (werr == WSAEWOULDBLOCK || werr == WSAEINTR || werr == WSAECONNRESET) return -2;
        return -1;
#else
        if (errno == EAGAIN || errno == EWOULDBLOCK || errno == EINTR || errno == ECONNABORTED) return -2;
        return -1;
#endif
    }
    set_nonblocking(c, 0);
    set_cloexec(c);
    set_nosigpipe(c);
    int yes = 1;
    setsockopt(c, IPPROTO_TCP, TCP_NODELAY, (const char *)&yes, sizeof(yes));
    return (int64_t)c;
}

int64_t pc_hd_tcp_connect(const uint8_t *host, size_t host_len, uint16_t port) {
    struct addrinfo *res = resolve_tcp_addr(host, host_len, port, 0, 0);
    if (!res) return -1;
    pc_sock_t fd = PC_INVALID_SOCK;
    for (struct addrinfo *ai = res; ai; ai = ai->ai_next) {
        fd = socket(ai->ai_family, ai->ai_socktype, ai->ai_protocol);
        if (fd == PC_INVALID_SOCK) continue;
        set_cloexec(fd);
        set_nosigpipe(fd);
        if (connect(fd, ai->ai_addr, (socklen_t)ai->ai_addrlen) == 0) {
            int yes = 1;
            setsockopt(fd, IPPROTO_TCP, TCP_NODELAY, (const char *)&yes, sizeof(yes));
            break;
        }
        close_sock(fd);
        fd = PC_INVALID_SOCK;
    }
    freeaddrinfo(res);
    return fd == PC_INVALID_SOCK ? -1 : (int64_t)fd;
}

static void set_nonblocking(pc_sock_t s, int nb) {
#ifdef _WIN32
    u_long mode = nb ? 1 : 0;
    ioctlsocket(s, FIONBIO, &mode);
#else
    int flags = fcntl(s, F_GETFL, 0);
    if (flags >= 0) {
        if (nb) fcntl(s, F_SETFL, flags | O_NONBLOCK);
        else fcntl(s, F_SETFL, flags & ~O_NONBLOCK);
    }
#endif
}

int32_t pc_hd_tcp_set_timeout(int64_t fd, int32_t ms);

static int is_public_ipv4(uint32_t ip) {
    unsigned a = (ip >> 24) & 0xffu;
    unsigned b = (ip >> 16) & 0xffu;
    unsigned c = (ip >> 8) & 0xffu;
    if (a == 0 || a == 10 || a == 127 || a >= 224) return 0;
    if (a == 100 && b >= 64 && b <= 127) return 0;
    if (a == 169 && b == 254) return 0;
    if (a == 172 && b >= 16 && b <= 31) return 0;
    if (a == 192 && b == 0 && (c == 0 || c == 2)) return 0;
    if (a == 192 && b == 168) return 0;
    if (a == 198 && (b == 18 || b == 19)) return 0;
    if (a == 198 && b == 51 && c == 100) return 0;
    if (a == 203 && b == 0 && c == 113) return 0;
    return 1;
}

static int is_public_addrinfo(const struct addrinfo *ai) {
    if (ai->ai_family == AF_INET) {
        uint32_t ip = ntohl(((const struct sockaddr_in *)ai->ai_addr)->sin_addr.s_addr);
        return is_public_ipv4(ip);
    }
    if (ai->ai_family == AF_INET6) {
        const uint8_t *b = ((const struct sockaddr_in6 *)ai->ai_addr)->sin6_addr.s6_addr;
        static const uint8_t z[16] = {0};
        static const uint8_t lo[16] = {0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,1};
        static const uint8_t v4m[12] = {0,0,0,0,0,0,0,0,0,0,0xff,0xff};
        if (memcmp(b, z, 16) == 0 || memcmp(b, lo, 16) == 0) return 0;
        if ((b[0] & 0xfe) == 0xfc) return 0;
        if (b[0] == 0xfe && (b[1] & 0xc0) == 0x80) return 0;
        if (b[0] == 0xff) return 0;
        if (b[0] == 0x20 && b[1] == 0x01 && b[2] == 0x0d && b[3] == 0xb8) return 0;
        if (memcmp(b, v4m, 12) == 0) return 0;
        return 1;
    }
    return 0;
}

static int64_t connect_addrinfo_list(struct addrinfo *res, int32_t timeout_ms) {
    if (timeout_ms <= 0) timeout_ms = 10000;
    pc_sock_t fd = PC_INVALID_SOCK;
    for (struct addrinfo *ai = res; ai; ai = ai->ai_next) {
        fd = socket(ai->ai_family, ai->ai_socktype, ai->ai_protocol);
        if (fd == PC_INVALID_SOCK) continue;
        set_cloexec(fd);
        set_nonblocking(fd, 1);
        int rc = connect(fd, ai->ai_addr, (socklen_t)ai->ai_addrlen);
        int connected = 0;
        if (rc == 0) {
            connected = 1;
        } else {
#ifdef _WIN32
            int werr = WSAGetLastError();
            if (werr == WSAEWOULDBLOCK || werr == WSAEINPROGRESS) {
                ULONGLONG start = GetTickCount64();
                ULONGLONG limit = (ULONGLONG)timeout_ms;
                for (;;) {
                    ULONGLONG elapsed = GetTickCount64() - start;
                    if (elapsed >= limit) break;
                    DWORD rem_ms = (DWORD)(limit - elapsed);
                    fd_set wfds, efds;
                    FD_ZERO(&wfds); FD_ZERO(&efds);
                    FD_SET(fd, &wfds); FD_SET(fd, &efds);
                    struct timeval tv = {(long)(rem_ms / 1000), (long)((rem_ms % 1000) * 1000)};
                    int sr = select(0, NULL, &wfds, &efds, &tv);
                    if (sr > 0) {
                        int so_err = 0;
                        int slen = sizeof(so_err);
                        if (getsockopt(fd, SOL_SOCKET, SO_ERROR, (char *)&so_err, &slen) == 0 && so_err == 0) {
                            connected = 1;
                        }
                        break;
                    }
                    if (sr == 0) break;
                    if (WSAGetLastError() != WSAEINTR) break;
                }
            }
#else
            if (errno == EINPROGRESS) {
                struct timespec ts0;
                clock_gettime(CLOCK_MONOTONIC, &ts0);
                int64_t deadline = (int64_t)ts0.tv_sec * 1000LL + (int64_t)(ts0.tv_nsec / 1000000L) + (int64_t)timeout_ms;
                for (;;) {
                    struct timespec ts;
                    clock_gettime(CLOCK_MONOTONIC, &ts);
                    int64_t now = (int64_t)ts.tv_sec * 1000LL + (int64_t)(ts.tv_nsec / 1000000L);
                    if (now >= deadline) break;
                    int rem_ms = (int)(deadline - now);
                    struct pollfd pfd;
                    pfd.fd = fd;
                    pfd.events = POLLOUT;
                    pfd.revents = 0;
                    int pr = poll(&pfd, 1, rem_ms);
                    if (pr > 0) {
                        int so_err = 0;
                        socklen_t slen = sizeof(so_err);
                        if (getsockopt(fd, SOL_SOCKET, SO_ERROR, &so_err, &slen) == 0 && so_err == 0) {
                            connected = 1;
                        }
                        break;
                    }
                    if (pr == 0) break;
                    if (errno != EINTR) break;
                }
            }
#endif
        }
        if (connected) {
            set_nonblocking(fd, 0);
            set_nosigpipe(fd);
            int yes = 1;
            setsockopt(fd, IPPROTO_TCP, TCP_NODELAY, (const char *)&yes, sizeof(yes));
            pc_hd_tcp_set_timeout((int64_t)fd, timeout_ms);
            break;
        }
        close_sock(fd);
        fd = PC_INVALID_SOCK;
    }
    return fd == PC_INVALID_SOCK ? -1 : (int64_t)fd;
}

int64_t pc_hd_tcp_connect_timeout(const uint8_t *host, size_t host_len, uint16_t port, int32_t timeout_ms) {
    struct addrinfo *res = resolve_tcp_addr(host, host_len, port, 0, 0);
    if (!res) return -1;
    int64_t fd = connect_addrinfo_list(res, timeout_ms);
    freeaddrinfo(res);
    return fd;
}

int64_t pc_hd_tcp_connect_public_timeout(const uint8_t *host, size_t host_len, uint16_t port, int32_t timeout_ms) {
    struct addrinfo *res = resolve_tcp_addr(host, host_len, port, 0, 0);
    if (!res) return -1;
    for (struct addrinfo *ai = res; ai; ai = ai->ai_next) {
        if (!is_public_addrinfo(ai)) {
            freeaddrinfo(res);
            return -1;
        }
    }
    int64_t fd = connect_addrinfo_list(res, timeout_ms);
    freeaddrinfo(res);
    return fd;
}

void pc_hd_tcp_close(int64_t fd) {
    if (fd >= 0) close_sock((pc_sock_t)fd);
}

void pc_hd_tcp_shutdown(int64_t fd) {
    if (fd >= 0) {
#ifdef _WIN32
        shutdown((pc_sock_t)fd, SD_BOTH);
#else
        shutdown((pc_sock_t)fd, SHUT_RDWR);
#endif
    }
}

int32_t pc_hd_tcp_set_read_timeout(int64_t fd, int32_t ms) {
#ifdef _WIN32
    DWORD v = ms < 0 ? 0 : (DWORD)ms;
    setsockopt((pc_sock_t)fd, SOL_SOCKET, SO_RCVTIMEO, (const char *)&v, sizeof(v));
#else
    struct timeval tv;
    if (ms < 0) { tv.tv_sec = 0; tv.tv_usec = 0; }
    else { tv.tv_sec = ms / 1000; tv.tv_usec = (ms % 1000) * 1000; }
    setsockopt((pc_sock_t)fd, SOL_SOCKET, SO_RCVTIMEO, &tv, sizeof(tv));
#endif
    return 1;
}

int32_t pc_hd_tcp_set_write_timeout(int64_t fd, int32_t ms) {
#ifdef _WIN32
    DWORD v = ms < 0 ? 0 : (DWORD)ms;
    setsockopt((pc_sock_t)fd, SOL_SOCKET, SO_SNDTIMEO, (const char *)&v, sizeof(v));
#else
    struct timeval tv;
    if (ms < 0) { tv.tv_sec = 0; tv.tv_usec = 0; }
    else { tv.tv_sec = ms / 1000; tv.tv_usec = (ms % 1000) * 1000; }
    setsockopt((pc_sock_t)fd, SOL_SOCKET, SO_SNDTIMEO, &tv, sizeof(tv));
#endif
    return 1;
}

int32_t pc_hd_tcp_set_timeout(int64_t fd, int32_t ms) {
    pc_hd_tcp_set_read_timeout(fd, ms);
    pc_hd_tcp_set_write_timeout(fd, ms);
    return 1;
}

int64_t pc_hd_tcp_read(int64_t fd, uint8_t *out, size_t cap) {
#ifdef _WIN32
    int want = cap > 0x7fffffffu ? 0x7fffffff : (int)cap;
    int n = recv((pc_sock_t)fd, (char *)out, want, 0);
    if (n < 0) {
        int err = WSAGetLastError();
        if (err == WSAETIMEDOUT || err == WSAEWOULDBLOCK) return -2;
        return -1;
    }
    return (int64_t)n;
#else
    for (;;) {
        ssize_t n = recv((pc_sock_t)fd, out, cap, 0);
        if (n >= 0) return (int64_t)n;
        if (errno == EINTR) continue;
        if (errno == EAGAIN || errno == EWOULDBLOCK) return -2;
        return -1;
    }
#endif
}

int64_t pc_hd_tcp_write(int64_t fd, const uint8_t *data, size_t len) {
#ifdef _WIN32
    int want = len > 0x7fffffffu ? 0x7fffffff : (int)len;
    int n = send((pc_sock_t)fd, (const char *)data, want, 0);
    if (n < 0 && WSAGetLastError() == WSAEWOULDBLOCK) return -2;
    return n < 0 ? -1 : (int64_t)n;
#else
    int flags = 0;
#ifdef MSG_NOSIGNAL
    flags = MSG_NOSIGNAL;
#endif
    for (;;) {
        ssize_t n = send((pc_sock_t)fd, data, len, flags);
        if (n >= 0) return (int64_t)n;
        if (errno == EINTR) continue;
        if (errno == EAGAIN || errno == EWOULDBLOCK) return -2;
        return -1;
    }
#endif
}

int32_t pc_hd_tcp_peer_is_loopback(int64_t fd) {
    struct sockaddr_storage ss;
    socklen_t len = sizeof(ss);
    if (getpeername((pc_sock_t)fd, (struct sockaddr *)&ss, &len) != 0) return 0;
    if (ss.ss_family == AF_INET) {
        uint32_t ip = ntohl(((struct sockaddr_in *)&ss)->sin_addr.s_addr);
        return (ip >> 24) == 127 ? 1 : 0;
    }
    if (ss.ss_family == AF_INET6) {
        const uint8_t *b = ((struct sockaddr_in6 *)&ss)->sin6_addr.s6_addr;
        static const uint8_t v6_loop[16] = {0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,1};
        static const uint8_t v4_mapped[12] = {0,0,0,0,0,0,0,0,0,0,0xff,0xff};
        if (memcmp(b, v6_loop, 16) == 0) return 1;
        if (memcmp(b, v4_mapped, 12) == 0 && b[12] == 127) return 1;
    }
    return 0;
}

int32_t pc_hd_tcp_peer_ip(int64_t fd, uint8_t *out, size_t cap) {
    if (!out || cap == 0) return -1;
    struct sockaddr_storage ss;
    socklen_t len = sizeof(ss);
    if (getpeername((pc_sock_t)fd, (struct sockaddr *)&ss, &len) != 0) return -1;
    char buf[64];
    const char *res = NULL;
    if (ss.ss_family == AF_INET) {
        res = inet_ntop(AF_INET, &((struct sockaddr_in *)&ss)->sin_addr, buf, sizeof(buf));
    } else if (ss.ss_family == AF_INET6) {
        res = inet_ntop(AF_INET6, &((struct sockaddr_in6 *)&ss)->sin6_addr, buf, sizeof(buf));
    }
    if (!res) return -1;
    size_t n = strlen(res);
    if (n > cap) return -1;
    memcpy(out, res, n);
    return (int32_t)n;
}

int64_t pc_hd_fd_read(int64_t fd, uint8_t *out, size_t cap) {
#ifdef _WIN32
    int n = _read((int)fd, out, cap > 0x7fffffff ? 0x7fffffff : (unsigned int)cap);
    if (n >= 0) return (int64_t)n;
    return -1;
#else
    for (;;) {
        ssize_t n = read((int)fd, out, cap);
        if (n >= 0) return (int64_t)n;
        if (errno == EINTR) continue;
        if (errno == EAGAIN || errno == EWOULDBLOCK) return -2;
        return -1;
    }
#endif
}

int64_t pc_hd_fd_write(int64_t fd, const uint8_t *data, size_t len) {
#ifdef _WIN32
    int n = _write((int)fd, data, len > 0x7fffffff ? 0x7fffffff : (unsigned int)len);
    if (n >= 0) return (int64_t)n;
    return -1;
#else
    for (;;) {
        ssize_t n = write((int)fd, data, len);
        if (n >= 0) return (int64_t)n;
        if (errno == EINTR) continue;
        return -1;
    }
#endif
}

int32_t pc_hd_tcp_probe_port(const uint8_t *host, size_t host_len, uint16_t port) {
    struct addrinfo *res = resolve_tcp_addr(host, host_len, port, 1, 1);
    if (!res) return -1;
    int32_t result = -1;
    for (struct addrinfo *ai = res; ai; ai = ai->ai_next) {
        pc_sock_t fd = socket(ai->ai_family, ai->ai_socktype, ai->ai_protocol);
        if (fd == PC_INVALID_SOCK) continue;
        set_cloexec(fd);
#ifdef _WIN32
        int excl = 1;
        setsockopt(fd, SOL_SOCKET, SO_EXCLUSIVEADDRUSE, (const char *)&excl, sizeof(excl));
#endif
        if (bind(fd, ai->ai_addr, (socklen_t)ai->ai_addrlen) == 0) {
            close_sock(fd);
            result = 1;
            break;
        }
#ifdef _WIN32
        int err = WSAGetLastError();
        close_sock(fd);
        if (err == WSAEADDRINUSE) { result = 0; break; }
#else
        int err = errno;
        close_sock(fd);
        if (err == EADDRINUSE) { result = 0; break; }
#endif
    }
    freeaddrinfo(res);
    return result;
}

int32_t pc_hd_tcp_poll2_wake(int64_t fd_a, int64_t fd_b, int64_t wake_fd, int32_t timeout_ms);

int32_t pc_hd_tcp_poll2(int64_t fd_a, int64_t fd_b, int32_t timeout_ms) {
    if (fd_a < 0 && fd_b < 0) {
#ifdef _WIN32
        Sleep(timeout_ms > 0 ? (DWORD)timeout_ms : 0);
#else
        if (timeout_ms > 0) (void)poll(NULL, 0, timeout_ms);
#endif
        return 0;
    }
#ifdef _WIN32
    pc_hd_wsa_once();
    WSAPOLLFD fds[2];
    ULONG nfds = 0;
    int idx_a = -1, idx_b = -1;
    if (fd_a >= 0) {
        idx_a = (int)nfds;
        fds[nfds].fd = (SOCKET)fd_a;
        fds[nfds].events = POLLRDNORM;
        fds[nfds].revents = 0;
        nfds++;
    }
    if (fd_b >= 0) {
        idx_b = (int)nfds;
        fds[nfds].fd = (SOCKET)fd_b;
        fds[nfds].events = POLLRDNORM;
        fds[nfds].revents = 0;
        nfds++;
    }
    int r = WSAPoll(fds, nfds, timeout_ms);
    if (r == 0) return 0;
    if (r < 0) return -1;
    int32_t mask = 0;
    if (idx_a >= 0) {
        if (fds[idx_a].revents & POLLRDNORM) mask |= 1;
        if (fds[idx_a].revents & (POLLERR | POLLHUP | POLLNVAL)) mask |= 4;
    }
    if (idx_b >= 0) {
        if (fds[idx_b].revents & POLLRDNORM) mask |= 2;
        if (fds[idx_b].revents & (POLLERR | POLLHUP | POLLNVAL)) mask |= 8;
    }
    return mask;
#else
    return pc_hd_tcp_poll2_wake(fd_a, fd_b, -1, timeout_ms);
#endif
}

int32_t pc_hd_tcp_poll2_wake(int64_t fd_a, int64_t fd_b, int64_t wake_fd, int32_t timeout_ms) {
#ifdef _WIN32
    (void)wake_fd;
    return pc_hd_tcp_poll2(fd_a, fd_b, timeout_ms);
#else
    struct pollfd fds[3];
    fds[0].fd = (int)fd_a; fds[0].events = POLLIN; fds[0].revents = 0;
    fds[1].fd = (int)fd_b; fds[1].events = POLLIN; fds[1].revents = 0;
    nfds_t nfds = 2;
    if (wake_fd >= 0) {
        fds[2].fd = (int)wake_fd; fds[2].events = POLLIN; fds[2].revents = 0;
        nfds = 3;
    }
    int r = poll(fds, nfds, timeout_ms);
    if (r == 0) return 0;
    if (r < 0) return errno == EINTR ? 0 : -1;
    int32_t mask = 0;
    if (fds[0].revents & POLLIN) mask |= 1;
    if (fds[1].revents & POLLIN) mask |= 2;
    if (fds[0].revents & (POLLERR | POLLHUP | POLLNVAL)) mask |= 4;
    if (fds[1].revents & (POLLERR | POLLHUP | POLLNVAL)) mask |= 8;
    if (nfds == 3 && (fds[2].revents & (POLLIN | POLLERR | POLLHUP | POLLNVAL))) mask |= 16;
    return mask;
#endif
}

// A private datagram pair per WebSocket. The bus owns the sending end
// until unregister, so a concurrent close cannot recycle a publisher's fd.
int32_t pc_hd_event_pair(int64_t *pair, size_t count) {
    if (count != 2) return 0;
    pc_sock_t s[2] = { PC_INVALID_SOCK, PC_INVALID_SOCK };
#ifdef _WIN32
    pc_hd_wsa_once();
    struct sockaddr_in addr[2] = {0};
    for (int i = 0; i < 2; i++) {
        s[i] = WSASocketW(AF_INET, SOCK_DGRAM, IPPROTO_UDP, NULL, 0,
                          WSA_FLAG_NO_HANDLE_INHERIT);
        addr[i].sin_family = AF_INET;
        addr[i].sin_addr.s_addr = htonl(INADDR_LOOPBACK);
        int len = sizeof(addr[i]);
        u_long nonblocking = 1;
        BOOL exclusive = TRUE;
        if (s[i] == INVALID_SOCKET ||
            setsockopt(s[i], SOL_SOCKET, SO_EXCLUSIVEADDRUSE, (const char *)&exclusive, sizeof(exclusive)) ||
            bind(s[i], (struct sockaddr *)&addr[i], len) ||
            getsockname(s[i], (struct sockaddr *)&addr[i], &len) ||
            ioctlsocket(s[i], FIONBIO, &nonblocking)) goto fail;
    }
    for (int i = 0; i < 2; i++) {
        if (connect(s[i], (struct sockaddr *)&addr[1-i], sizeof(addr[0]))) goto fail;
    }
#else
#ifdef __linux__
    if (socketpair(AF_UNIX, SOCK_DGRAM | SOCK_CLOEXEC | SOCK_NONBLOCK, 0, s)) return 0;
#else
    if (socketpair(AF_UNIX, SOCK_DGRAM, 0, s)) return 0;
    for (int i = 0; i < 2; i++) {
        if (fcntl(s[i], F_SETFD, FD_CLOEXEC) || fcntl(s[i], F_SETFL, O_NONBLOCK)) {
            close_sock(s[0]);
            close_sock(s[1]);
            return 0;
        }
    }
#endif
    set_nosigpipe(s[1]);
#endif
    pair[0] = (int64_t)s[0];
    pair[1] = (int64_t)s[1];
    return 1;
#ifdef _WIN32
fail:
    for (int i = 0; i < 2; i++) if (s[i] != PC_INVALID_SOCK) close_sock(s[i]);
    return 0;
#endif
}

int32_t pc_hd_event_signal(int64_t fd) {
    int flags = 0;
#ifdef MSG_NOSIGNAL
    flags = MSG_NOSIGNAL;
#endif
    for (;;) {
        int result = (int)send((pc_sock_t)fd, "!", 1, flags);
        if (result >= 0) return result == 1;
#ifdef _WIN32
        if (WSAGetLastError() != WSAEINTR) return 0;
#else
        if (errno != EINTR) return 0;
#endif
    }
}

void pc_hd_event_drain(int64_t fd) {
    char byte;
    for (;;) {
        int result = (int)recv((pc_sock_t)fd, &byte, 1, 0);
        if (result > 0) continue;
#ifdef _WIN32
        if (result < 0 && WSAGetLastError() == WSAEINTR) continue;
#else
        if (result < 0 && errno == EINTR) continue;
#endif
        break;
    }
}

// A loopback stream never waits in connect or send on the control thread.
int64_t pc_hd_loop_connect(int32_t ipv6, uint16_t port) {
    pc_hd_wsa_once();
    int family = ipv6 ? AF_INET6 : AF_INET;
    pc_sock_t fd = socket(family, SOCK_STREAM, 0);
    if (fd == PC_INVALID_SOCK) return -1;
    set_cloexec(fd);
    set_nonblocking(fd, 1);
    set_nosigpipe(fd);
    struct sockaddr_in v4 = {0};
    struct sockaddr_in6 v6 = {0};
    v4.sin_family = AF_INET;
    v4.sin_port = htons(port);
    v4.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
    v6.sin6_family = AF_INET6;
    v6.sin6_port = htons(port);
    v6.sin6_addr = in6addr_loopback;
    if (connect(fd, ipv6 ? (struct sockaddr *)&v6 : (struct sockaddr *)&v4,
                (socklen_t)(ipv6 ? sizeof v6 : sizeof v4)) != 0) {
#ifdef _WIN32
        int error = WSAGetLastError();
        if (error != WSAEWOULDBLOCK && error != WSAEINPROGRESS) {
#else
        if (errno != EINPROGRESS && errno != EINTR) {
#endif
            close_sock(fd);
            return -1;
        }
    }
    return (int64_t)fd;
}

int32_t pc_hd_loop_connected(int64_t fd) {
#ifdef _WIN32
    fd_set wfds, efds;
    FD_ZERO(&wfds);
    FD_ZERO(&efds);
    FD_SET((SOCKET)fd, &wfds);
    FD_SET((SOCKET)fd, &efds);
    struct timeval zero_tv = {0, 0};
    int ready = select(0, NULL, &wfds, &efds, &zero_tv);
    if (ready > 0 && FD_ISSET((SOCKET)fd, &efds)) return -1;
#else
    struct pollfd p = {(int)fd, POLLOUT, 0};
    int ready = poll(&p, 1, 0);
    if (ready < 0 && errno == EINTR) return 0;
#endif
    if (ready <= 0) return ready;
    int error = 0;
    socklen_t len = sizeof error;
    if (getsockopt((pc_sock_t)fd, SOL_SOCKET, SO_ERROR, (char *)&error, &len) || error) return -1;
    return 1;
}

int32_t pc_hd_ipc_ready(int64_t fd, int32_t pipe_mode, int32_t timeout) {
#ifdef _WIN32
    if (pipe_mode) {
        HANDLE h = (HANDLE)_get_osfhandle((int)fd);
        DWORD n = 0;
        if (!PeekNamedPipe(h, NULL, 0, NULL, &n, NULL)) return -1;
        if (n) return 1;
        if (timeout > 0) Sleep((DWORD)timeout);
        return 0;
    }
#else
    (void)pipe_mode;
#endif
    return pc_hd_tcp_poll2(fd, -1, timeout);
}

int32_t pc_hd_bridge_addresses(int64_t fd, uint8_t *out, size_t cap) {
    struct sockaddr_storage ss;
    size_t pos = 0;
    if (cap < 128) return -1;
    set_nonblocking((pc_sock_t)fd, 1);
    for (int i = 0; i < 2; i++) {
        socklen_t len = sizeof ss;
        struct sockaddr *addr = (struct sockaddr *)&ss;
        if (i ? getsockname((pc_sock_t)fd, addr, &len) : getpeername((pc_sock_t)fd, addr, &len))
            return -1;
        char ip[48];
        int v4 = ss.ss_family == AF_INET;
        if (!v4 && ss.ss_family != AF_INET6) return -1;
        const struct sockaddr_in *a = (const struct sockaddr_in *)addr;
        const struct sockaddr_in6 *b = (const struct sockaddr_in6 *)addr;
        if (!inet_ntop(ss.ss_family, v4 ? (const void *)&a->sin_addr : (const void *)&b->sin6_addr, ip, sizeof ip))
            return -1;
        unsigned port = ntohs(v4 ? a->sin_port : b->sin6_port);
        int n = snprintf((char *)out + pos, cap - pos, "%c\"%s\",%u", i ? ',' : '[', ip, port);
        if (n < 0 || (size_t)n >= cap - pos) return -1;
        pos += (size_t)n;
    }
    out[pos++] = ']';
    return (int32_t)pos;
}
