// Blocking loopback client with one deadline per socket operation. Keep the
// imports to libSystem on macOS: this image starts for every agent hook.
#ifdef _WIN32
// UPSTREAM(blood/static-msvc-crt): match the static CRT that windows_release.py selects.
#undef _DLL
#endif
#include <stddef.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>
#ifdef _WIN32
#define WIN32_LEAN_AND_MEAN
#include <winsock2.h>
#include <ws2tcpip.h>
#include <windows.h>
typedef SOCKET sock_t;
#define BAD_SOCKET INVALID_SOCKET
#define socket_close closesocket
#define INTERRUPTED (WSAGetLastError() == WSAEINTR)
#else
#include <arpa/inet.h>
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <netdb.h>
#include <netinet/in.h>
#include <poll.h>
#include <sys/socket.h>
#include <sys/time.h>
#include <unistd.h>
#ifdef __APPLE__
#include <mach-o/dyld.h>
#endif
typedef int sock_t;
#define BAD_SOCKET (-1)
#define socket_close close
#define INTERRUPTED (errno == EINTR)
#endif
#ifndef MSG_NOSIGNAL
#define MSG_NOSIGNAL 0
#endif

// Numeric addresses never need the system resolver.
static int numeric(const char *host, uint16_t port, struct sockaddr_storage *out, int *size) {
    memset(out, 0, sizeof(*out));
    struct sockaddr_in *v4 = (struct sockaddr_in *)out;
    if (inet_pton(AF_INET, host, &v4->sin_addr) == 1) {
        v4->sin_family = AF_INET;
        v4->sin_port = htons(port);
        *size = sizeof(*v4);
        return 1;
    }
    struct sockaddr_in6 *v6 = (struct sockaddr_in6 *)out;
    if (inet_pton(AF_INET6, host, &v6->sin6_addr) == 1) {
        v6->sin6_family = AF_INET6;
        v6->sin6_port = htons(port);
        *size = sizeof(*v6);
        return 1;
    }
    return 0;
}

static int resolve(const char *host, uint16_t port, struct sockaddr_storage *out, int *size) {
    if (numeric(host, port, out, size)) return 1;
    struct addrinfo hints = {0}, *found = NULL;
    hints.ai_socktype = SOCK_STREAM;
    char service[8];
    snprintf(service, sizeof(service), "%u", (unsigned)port);
    if (getaddrinfo(host, service, &hints, &found) || !found) return 0;
    int fits = found->ai_addrlen <= sizeof(*out);
    if (fits) {
        memcpy(out, found->ai_addr, found->ai_addrlen);
        *size = (int)found->ai_addrlen;
    }
    freeaddrinfo(found);
    return fits;
}

static int blocking(sock_t fd, int on) {
#ifdef _WIN32
    u_long mode = !on;
    return ioctlsocket(fd, FIONBIO, &mode) == 0;
#else
    int flags = fcntl(fd, F_GETFL);
    return flags >= 0 && !fcntl(fd, F_SETFL, on ? flags & ~O_NONBLOCK : flags | O_NONBLOCK);
#endif
}

static int connected(sock_t fd, const struct sockaddr_storage *addr, int size, int32_t timeout) {
    if (!blocking(fd, 0)) return 0;
    if (connect(fd, (const struct sockaddr *)addr, size)) {
#ifdef _WIN32
        if (WSAGetLastError() != WSAEWOULDBLOCK) return 0;
        // WSAPoll misses refused connections on older builds. select reports
        // them through the exception set.
        fd_set writing, failed;
        FD_ZERO(&writing); FD_SET(fd, &writing);
        FD_ZERO(&failed); FD_SET(fd, &failed);
        struct timeval limit = { timeout / 1000, (timeout % 1000) * 1000 };
        if (select(0, NULL, &writing, &failed, &limit) <= 0 || FD_ISSET(fd, &failed)) return 0;
#else
        if (errno != EINPROGRESS) return 0;
        struct pollfd item = { fd, POLLOUT, 0 };
        int ready;
        do { ready = poll(&item, 1, timeout); } while (ready < 0 && errno == EINTR);
        if (ready <= 0) return 0;
#endif
        int error = 0;
        socklen_t length = sizeof(error);
        if (getsockopt(fd, SOL_SOCKET, SO_ERROR, (char *)&error, &length) || error) return 0;
    }
    return blocking(fd, 1);
}

static int deadlines(sock_t fd, int32_t timeout) {
#ifdef _WIN32
    DWORD limit = (DWORD)timeout;
#else
    struct timeval limit = { timeout / 1000, (timeout % 1000) * 1000 };
#endif
    return !setsockopt(fd, SOL_SOCKET, SO_SNDTIMEO, (const char *)&limit, sizeof(limit)) &&
           !setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, (const char *)&limit, sizeof(limit));
}

// -1 resolution, -2 connection, -3 socket options.
int64_t pc_hook_connect(const char *host, uint16_t port, int32_t timeout) {
#ifdef _WIN32
    WSADATA data;
    if (WSAStartup(MAKEWORD(2, 2), &data)) return -1;
#endif
    struct sockaddr_storage addr;
    int size = 0;
    if (!resolve(host, port, &addr, &size)) return -1;
    sock_t fd = socket(addr.ss_family, SOCK_STREAM, 0);
    if (fd == BAD_SOCKET) return -2;
#ifdef _WIN32
    SetHandleInformation((HANDLE)fd, HANDLE_FLAG_INHERIT, 0);
#else
    fcntl(fd, F_SETFD, FD_CLOEXEC);
#ifdef SO_NOSIGPIPE
    int yes = 1;
    setsockopt(fd, SOL_SOCKET, SO_NOSIGPIPE, &yes, sizeof(yes));
#endif
#endif
    if (!connected(fd, &addr, size, timeout)) { socket_close(fd); return -2; }
    if (!deadlines(fd, timeout)) { socket_close(fd); return -3; }
    return (int64_t)fd;
}

int32_t pc_hook_send(int64_t handle, const uint8_t *data, size_t size) {
    while (size) {
        int part = size > INT32_MAX ? INT32_MAX : (int)size;
        int64_t n = send((sock_t)handle, (const char *)data, part, MSG_NOSIGNAL);
        if (n < 0 && INTERRUPTED) continue;
        if (n <= 0) return 0;
        data += n;
        size -= (size_t)n;
    }
    return 1;
}

int64_t pc_hook_recv(int64_t handle, uint8_t *out, size_t size) {
    int64_t n;
    do { n = recv((sock_t)handle, (char *)out, size > INT32_MAX ? INT32_MAX : (int)size, 0); }
    while (n < 0 && INTERRUPTED);
    return n;
}

void pc_hook_close(int64_t handle) { socket_close((sock_t)handle); }

// The mapping file defaults to the directory of this image.
int64_t pc_hook_program(uint8_t *out, size_t cap) {
#ifdef _WIN32
    wchar_t path[32768];
    DWORD n = GetModuleFileNameW(NULL, path, 32768);
    if (!n || n >= 32768 || cap > INT32_MAX) return -1;
    int size = WideCharToMultiByte(CP_UTF8, WC_ERR_INVALID_CHARS, path, (int)n, (char *)out, (int)cap, NULL, NULL);
    return size > 0 ? size : -1;
#elif defined(__APPLE__)
    uint32_t size = cap > UINT32_MAX ? UINT32_MAX : (uint32_t)cap;
    return _NSGetExecutablePath((char *)out, &size) ? -1 : (int64_t)strnlen((char *)out, cap);
#else
    ssize_t n = readlink("/proc/self/exe", (char *)out, cap);
    return n > 0 && (size_t)n < cap ? n : -1;
#endif
}
