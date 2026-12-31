// Nonblocking native sockets, represented as signed 64-bit handles so a
// Windows SOCKET is never truncated to an int. Blood owns every accepted fd.
#ifdef _WIN32
// UPSTREAM(blood/static-msvc-crt): match the static CRT that windows_release.py selects.
#undef _DLL
#endif
#include <stddef.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#ifdef _WIN32
#define WIN32_LEAN_AND_MEAN
#include <winsock2.h>
#include <ws2tcpip.h>
typedef SOCKET sock_t;
typedef int addrlen_t;
#define BAD_SOCKET INVALID_SOCKET
#define last_error() WSAGetLastError()
#define socket_close closesocket
#define RETRY(e) ((e) == WSAEINTR || (e) == WSAEWOULDBLOCK)
#else
#include <errno.h>
#include <fcntl.h>
#include <netdb.h>
#include <netinet/in.h>
#include <poll.h>
#include <sys/socket.h>
#include <unistd.h>
typedef int sock_t;
typedef socklen_t addrlen_t;
#define BAD_SOCKET (-1)
#define last_error() errno
#define socket_close close
#define RETRY(e) ((e) == EINTR || (e) == EAGAIN || (e) == EWOULDBLOCK)
#endif
#ifndef MSG_NOSIGNAL
#define MSG_NOSIGNAL 0
#endif

static int setup(sock_t fd) {
#ifdef _WIN32
    u_long on = 1;
    return ioctlsocket(fd, FIONBIO, &on) == 0 &&
           SetHandleInformation((HANDLE)fd, HANDLE_FLAG_INHERIT, 0) != 0;
#else
#ifdef SO_NOSIGPIPE
    int yes = 1;
    if (setsockopt(fd, SOL_SOCKET, SO_NOSIGPIPE, &yes, sizeof(yes))) return 0;
#endif
    return fcntl(fd, F_SETFD, FD_CLOEXEC) != -1 &&
           fcntl(fd, F_SETFL, O_NONBLOCK) != -1;
#endif
}

static int describe(const struct sockaddr *addr, addrlen_t len,
                    uint8_t *host, size_t cap, uint16_t *port) {
    char service[16];
    if (getnameinfo(addr, len, (char *)host, (addrlen_t)cap, service,
                    sizeof(service), NI_NUMERICHOST | NI_NUMERICSERV) != 0) return 0;
    if (port) *port = (uint16_t)strtoul(service, NULL, 10);
    return 1;
}

int64_t pc_listen(const uint8_t *host, size_t n, uint16_t port, uint8_t *text,
                  size_t cap, uint16_t *actual) {
    if (!cap || n >= 1024 || memchr(host, 0, n)) return -1;
#ifdef _WIN32
    WSADATA data;
    if (WSAStartup(MAKEWORD(2, 2), &data) != 0) return -1;
#endif
    struct addrinfo hints = {0}, *addresses = NULL;
    hints.ai_family = AF_UNSPEC;
    hints.ai_socktype = SOCK_STREAM;
    char name[1024], service[8];
    memcpy(name, host, n);
    name[n] = 0;
    snprintf(service, sizeof(service), "%u", (unsigned)port);
    int status = getaddrinfo(name, service, &hints, &addresses);
    if (status) {
#ifdef _WIN32
        snprintf((char *)text, cap, "failed to lookup address information: %s", gai_strerrorA(status));
#else
        snprintf((char *)text, cap, "failed to lookup address information: %s", gai_strerror(status));
#endif
        return -1;
    }
    int error = 0;
    for (struct addrinfo *a = addresses; a; a = a->ai_next) {
        sock_t fd = socket(a->ai_family, a->ai_socktype, a->ai_protocol);
        if (fd == BAD_SOCKET) { error = last_error(); continue; }
#ifndef _WIN32
        int yes = 1;
        setsockopt(fd, SOL_SOCKET, SO_REUSEADDR, &yes, sizeof(yes));
#endif
        struct sockaddr_storage local;
        addrlen_t len = sizeof(local);
        if (setup(fd) && bind(fd, a->ai_addr, (addrlen_t)a->ai_addrlen) == 0 &&
            listen(fd, 128) == 0 && getsockname(fd, (struct sockaddr *)&local, &len) == 0 &&
            describe((struct sockaddr *)&local, len, text, cap, actual)) {
            freeaddrinfo(addresses);
            return (int64_t)fd;
        }
        error = last_error();
        socket_close(fd);
    }
    freeaddrinfo(addresses);
#ifdef _WIN32
    char reason[320] = {0};
    FormatMessageA(FORMAT_MESSAGE_FROM_SYSTEM | FORMAT_MESSAGE_IGNORE_INSERTS,
                   NULL, error, 0, reason, sizeof(reason), NULL);
    reason[strcspn(reason, "\r\n")] = 0;
    snprintf((char *)text, cap, "%s (os error %d)", reason, error);
#else
    snprintf((char *)text, cap, "%s (os error %d)", strerror(error), error);
#endif
    return -1;
}

int64_t pc_accept(int64_t listener, uint8_t *text, size_t cap) {
    struct sockaddr_storage addr;
    addrlen_t len = sizeof(addr);
    sock_t fd = accept((sock_t)listener, (struct sockaddr *)&addr, &len);
    if (fd == BAD_SOCKET) return -1;
    if (!setup(fd)) { socket_close(fd); return -1; }
    if (!describe((struct sockaddr *)&addr, len, text, cap, NULL) && cap) text[0] = 0;
    return (int64_t)fd;
}

void pc_close(int64_t handle) { socket_close((sock_t)handle); }

typedef struct {
    int64_t fd;
    int32_t interests;
    int32_t ready;
} pc_watch;

int32_t pc_wait(pc_watch *items, size_t n, int32_t timeout) {
    if (n > INT32_MAX || !n) return -1;
    struct pollfd local[64];
    struct pollfd *set = n <= 64 ? local : calloc(n, sizeof(*set));
    if (!set) return -1;
    for (size_t i = 0; i < n; ++i) {
        set[i].fd = (sock_t)items[i].fd;
        set[i].events = ((items[i].interests & 1) ? POLLIN : 0) |
                        ((items[i].interests & 2) ? POLLOUT : 0);
        set[i].revents = 0;
    }
#ifdef _WIN32
    int result = WSAPoll(set, (ULONG)n, timeout);
#else
    int result = poll(set, (nfds_t)n, timeout);
#endif
    if (result < 0 && RETRY(last_error())) result = 0;
    for (size_t i = 0; i < n; ++i) {
        const short events = set[i].revents;
        items[i].ready = ((events & POLLIN) ? 1 : 0) | ((events & POLLOUT) ? 2 : 0) |
                         ((events & (POLLERR | POLLHUP | POLLNVAL)) ? 4 : 0);
    }
    if (set != local) free(set);
    return result;
}

int64_t pc_recv(int64_t handle, uint8_t *p, size_t n) {
    if (n > INT32_MAX) n = INT32_MAX;
    int64_t result = recv((sock_t)handle, (char *)p, (int)n, 0);
    if (result < 0 && RETRY(last_error())) return -2;
    return result;
}

int64_t pc_send(int64_t handle, const uint8_t *p, size_t n) {
    if (n > INT32_MAX) n = INT32_MAX;
    int64_t result = send((sock_t)handle, (const char *)p, (int)n, MSG_NOSIGNAL);
    if (result < 0 && RETRY(last_error())) return -2;
    return result;
}
