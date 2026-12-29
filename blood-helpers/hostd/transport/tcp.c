// Cross-platform TCP socket primitives for Wave 4 poracode-hostd.
#include <stdint.h>
#include <stddef.h>
#include <string.h>

#ifdef _WIN32
#define WIN32_LEAN_AND_MEAN
#include <io.h>
#include <winsock2.h>
#include <ws2tcpip.h>
typedef SOCKET pc_sock_t;
#define PC_INVALID_SOCK INVALID_SOCKET
static void wsa_once(void) {
    static int init = 0;
    if (!init) { WSADATA d; WSAStartup(MAKEWORD(2, 2), &d); init = 1; }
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
#include <unistd.h>
typedef int pc_sock_t;
#define PC_INVALID_SOCK (-1)
static void wsa_once(void) {}
static int close_sock(pc_sock_t s) { return close(s); }
#endif

static void set_cloexec(pc_sock_t s) {
#ifndef _WIN32
    fcntl(s, F_SETFD, FD_CLOEXEC);
#else
    (void)s;
#endif
}

int64_t pc_hd_tcp_listen(const uint8_t *host, size_t host_len, uint16_t port) {
    wsa_once();
    char hbuf[256];
    if (host_len == 0 || host_len >= sizeof(hbuf)) return -1;
    memcpy(hbuf, host, host_len);
    hbuf[host_len] = '\0';
    // Strip optional IPv6 brackets.
    char *target = hbuf;
    if (target[0] == '[' && host_len > 2 && target[host_len - 1] == ']') {
        target[host_len - 1] = '\0';
        target++;
    }
    char pbuf[16];
    int pn = 0;
    unsigned v = port;
    if (v == 0) { pbuf[0] = '0'; pbuf[1] = '\0'; }
    else {
        char tmp[16];
        while (v > 0) { tmp[pn++] = (char)('0' + (v % 10)); v /= 10; }
        for (int i = 0; i < pn; ++i) pbuf[i] = tmp[pn - 1 - i];
        pbuf[pn] = '\0';
    }
    struct addrinfo hints, *res = NULL;
    memset(&hints, 0, sizeof(hints));
    hints.ai_family = AF_UNSPEC;
    hints.ai_socktype = SOCK_STREAM;
    hints.ai_flags = AI_PASSIVE;
    if (getaddrinfo(target, pbuf, &hints, &res) != 0 || !res) return -1;
    pc_sock_t fd = PC_INVALID_SOCK;
    for (struct addrinfo *ai = res; ai; ai = ai->ai_next) {
        fd = socket(ai->ai_family, ai->ai_socktype, ai->ai_protocol);
        if (fd == PC_INVALID_SOCK) continue;
        set_cloexec(fd);
        int yes = 1;
        setsockopt(fd, SOL_SOCKET, SO_REUSEADDR, (const char *)&yes, sizeof(yes));
        if (bind(fd, ai->ai_addr, (socklen_t)ai->ai_addrlen) == 0 && listen(fd, 128) == 0) {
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
    if (c == PC_INVALID_SOCK) return -2;
    set_cloexec(c);
    int yes = 1;
    setsockopt(c, IPPROTO_TCP, TCP_NODELAY, (const char *)&yes, sizeof(yes));
    return (int64_t)c;
}

int64_t pc_hd_tcp_connect(const uint8_t *host, size_t host_len, uint16_t port) {
    wsa_once();
    char hbuf[256];
    if (host_len == 0 || host_len >= sizeof(hbuf)) return -1;
    memcpy(hbuf, host, host_len);
    hbuf[host_len] = '\0';
    char pbuf[16];
    int pn = 0;
    unsigned v = port;
    if (v == 0) return -1;
    char tmp[16];
    while (v > 0) { tmp[pn++] = (char)('0' + (v % 10)); v /= 10; }
    for (int i = 0; i < pn; ++i) pbuf[i] = tmp[pn - 1 - i];
    pbuf[pn] = '\0';
    struct addrinfo hints, *res = NULL;
    memset(&hints, 0, sizeof(hints));
    hints.ai_family = AF_UNSPEC;
    hints.ai_socktype = SOCK_STREAM;
    if (getaddrinfo(hbuf, pbuf, &hints, &res) != 0 || !res) return -1;
    pc_sock_t fd = PC_INVALID_SOCK;
    for (struct addrinfo *ai = res; ai; ai = ai->ai_next) {
        fd = socket(ai->ai_family, ai->ai_socktype, ai->ai_protocol);
        if (fd == PC_INVALID_SOCK) continue;
        set_cloexec(fd);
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

int64_t pc_hd_tcp_connect_timeout(const uint8_t *host, size_t host_len, uint16_t port, int32_t timeout_ms) {
    wsa_once();
    char hbuf[256];
    if (!host || host_len == 0 || host_len >= sizeof(hbuf) || port == 0) return -1;
    memcpy(hbuf, host, host_len);
    hbuf[host_len] = '\0';
    char *target = hbuf;
    if (target[0] == '[' && host_len > 2 && target[host_len - 1] == ']') {
        target[host_len - 1] = '\0';
        target++;
    }
    char pbuf[16];
    int pn = 0;
    unsigned v = port;
    char tmp[16];
    while (v > 0) { tmp[pn++] = (char)('0' + (v % 10)); v /= 10; }
    for (int i = 0; i < pn; ++i) pbuf[i] = tmp[pn - 1 - i];
    pbuf[pn] = '\0';

    struct addrinfo hints, *res = NULL;
    memset(&hints, 0, sizeof(hints));
    hints.ai_family = AF_UNSPEC;
    hints.ai_socktype = SOCK_STREAM;
    if (getaddrinfo(target, pbuf, &hints, &res) != 0 || !res) return -1;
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
                fd_set wfds, efds;
                FD_ZERO(&wfds); FD_ZERO(&efds);
                FD_SET(fd, &wfds); FD_SET(fd, &efds);
                struct timeval tv = {timeout_ms / 1000, (timeout_ms % 1000) * 1000};
                if (select(0, NULL, &wfds, &efds, &tv) > 0) {
                    int so_err = 0;
                    int slen = sizeof(so_err);
                    if (getsockopt(fd, SOL_SOCKET, SO_ERROR, (char *)&so_err, &slen) == 0 && so_err == 0) {
                        connected = 1;
                    }
                }
            }
#else
            if (errno == EINPROGRESS) {
                struct pollfd pfd;
                pfd.fd = fd;
                pfd.events = POLLOUT;
                pfd.revents = 0;
                int pr = poll(&pfd, 1, timeout_ms);
                if (pr > 0) {
                    int so_err = 0;
                    socklen_t slen = sizeof(so_err);
                    if (getsockopt(fd, SOL_SOCKET, SO_ERROR, &so_err, &slen) == 0 && so_err == 0) {
                        connected = 1;
                    }
                }
            }
#endif
        }
        if (connected) {
            set_nonblocking(fd, 0);
            int yes = 1;
            setsockopt(fd, IPPROTO_TCP, TCP_NODELAY, (const char *)&yes, sizeof(yes));
            pc_hd_tcp_set_timeout((int64_t)fd, timeout_ms);
            break;
        }
        close_sock(fd);
        fd = PC_INVALID_SOCK;
    }
    freeaddrinfo(res);
    return fd == PC_INVALID_SOCK ? -1 : (int64_t)fd;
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

int32_t pc_hd_tcp_set_timeout(int64_t fd, int32_t ms) {
#ifdef _WIN32
    DWORD v = ms < 0 ? 0 : (DWORD)ms;
    setsockopt((pc_sock_t)fd, SOL_SOCKET, SO_RCVTIMEO, (const char *)&v, sizeof(v));
    setsockopt((pc_sock_t)fd, SOL_SOCKET, SO_SNDTIMEO, (const char *)&v, sizeof(v));
#else
    struct timeval tv;
    if (ms < 0) { tv.tv_sec = 0; tv.tv_usec = 0; }
    else { tv.tv_sec = ms / 1000; tv.tv_usec = (ms % 1000) * 1000; }
    setsockopt((pc_sock_t)fd, SOL_SOCKET, SO_RCVTIMEO, &tv, sizeof(tv));
    setsockopt((pc_sock_t)fd, SOL_SOCKET, SO_SNDTIMEO, &tv, sizeof(tv));
#endif
    return 1;
}

int64_t pc_hd_tcp_read(int64_t fd, uint8_t *out, size_t cap) {
#ifdef _WIN32
    int n = recv((pc_sock_t)fd, (char *)out, (int)cap, 0);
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
    int n = send((pc_sock_t)fd, (const char *)data, (int)len, 0);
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
    wsa_once();
    char hbuf[256];
    if (host_len == 0 || host_len >= sizeof(hbuf)) return -1;
    memcpy(hbuf, host, host_len);
    hbuf[host_len] = '\0';
    char *target = hbuf;
    if (target[0] == '[' && host_len > 2 && target[host_len - 1] == ']') {
        target[host_len - 1] = '\0';
        target++;
    }
    char pbuf[16];
    int pn = 0;
    unsigned v = port;
    if (v == 0) { pbuf[0] = '0'; pbuf[1] = '\0'; }
    else {
        char tmp[16];
        while (v > 0) { tmp[pn++] = (char)('0' + (v % 10)); v /= 10; }
        for (int i = 0; i < pn; ++i) pbuf[i] = tmp[pn - 1 - i];
        pbuf[pn] = '\0';
    }
    struct addrinfo hints, *res = NULL;
    memset(&hints, 0, sizeof(hints));
    hints.ai_family = AF_UNSPEC;
    hints.ai_socktype = SOCK_STREAM;
    hints.ai_flags = AI_PASSIVE;
    if (getaddrinfo(target, pbuf, &hints, &res) != 0 || !res) return -1;
    int32_t result = -1;
    for (struct addrinfo *ai = res; ai; ai = ai->ai_next) {
        pc_sock_t fd = socket(ai->ai_family, ai->ai_socktype, ai->ai_protocol);
        if (fd == PC_INVALID_SOCK) continue;
        set_cloexec(fd);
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

int32_t pc_hd_tcp_poll2(int64_t fd_a, int64_t fd_b, int32_t timeout_ms) {
#ifdef _WIN32
    WSAPOLLFD fds[2];
    fds[0].fd = (SOCKET)fd_a;
    fds[0].events = POLLRDNORM;
    fds[0].revents = 0;
    fds[1].fd = (SOCKET)fd_b;
    fds[1].events = POLLRDNORM;
    fds[1].revents = 0;
    int r = WSAPoll(fds, 2, timeout_ms);
    if (r == 0) return 0;
    if (r < 0) return -1;
    int32_t mask = 0;
    if (fds[0].revents & POLLRDNORM) mask |= 1;
    if (fds[1].revents & POLLRDNORM) mask |= 2;
    if (fds[0].revents & (POLLERR | POLLHUP | POLLNVAL)) mask |= 4;
    if (fds[1].revents & (POLLERR | POLLHUP | POLLNVAL)) mask |= 8;
    return mask;
#else
    struct pollfd fds[2];
    fds[0].fd = (int)fd_a;
    fds[0].events = POLLIN;
    fds[0].revents = 0;
    fds[1].fd = (int)fd_b;
    fds[1].events = POLLIN;
    fds[1].revents = 0;
    int r = poll(fds, 2, timeout_ms);
    if (r == 0) return 0;
    if (r < 0) return errno == EINTR ? 0 : -1;
    int32_t mask = 0;
    if (fds[0].revents & POLLIN) mask |= 1;
    if (fds[1].revents & POLLIN) mask |= 2;
    if (fds[0].revents & (POLLERR | POLLHUP | POLLNVAL)) mask |= 4;
    if (fds[1].revents & (POLLERR | POLLHUP | POLLNVAL)) mask |= 8;
    return mask;
#endif
}
