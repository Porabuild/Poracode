// One HTTP exchange with the own machine. The caller signs the request and
// checks the signature of the reply, so this only moves bytes.
#ifdef _WIN32
#include "win32.h"
typedef SOCKET endpoint;
#define NO_ENDPOINT INVALID_SOCKET
#define close_endpoint closesocket
#define poll_endpoint WSAPoll
static int busy(void) { int code = WSAGetLastError(); return code == WSAEWOULDBLOCK || code == WSAEINPROGRESS; }
static int nonblocking(endpoint item) { u_long on = 1; return !ioctlsocket(item, FIONBIO, &on); }
static int64_t now(void) { return (int64_t)GetTickCount64(); }
#else
#include <arpa/inet.h>
#include <errno.h>
#include <fcntl.h>
#include <netinet/in.h>
#include <poll.h>
#include <signal.h>
#include <string.h>
#include <strings.h>
#include <sys/socket.h>
#include <unistd.h>
#include "posix.h"
typedef int endpoint;
#define NO_ENDPOINT (-1)
#define close_endpoint close
#define poll_endpoint poll
#define _strnicmp strncasecmp
static int busy(void) { return errno == EAGAIN || errno == EWOULDBLOCK || errno == EINPROGRESS || errno == EINTR; }
static int nonblocking(endpoint item) {
#ifdef SO_NOSIGPIPE
    int on = 1;
    setsockopt(item, SOL_SOCKET, SO_NOSIGPIPE, &on, sizeof on);
#endif
    return fcntl(item, F_SETFD, FD_CLOEXEC) != -1 && fcntl(item, F_SETFL, O_NONBLOCK) != -1;
}
static int64_t now(void) { return now_ms(); }
#endif
#ifndef MSG_NOSIGNAL
#define MSG_NOSIGNAL 0
#endif

enum { UNREACHABLE = -1, TOO_LATE = -2, STOPPED = -3 };

// The size of the whole message once its head is complete, else the most there can be.
static size_t message_size(const uint8_t *data, size_t have, size_t most) {
    for (size_t end = 3; end < have; end++) {
        if (memcmp(data + end - 3, "\r\n\r\n", 4)) continue;
        for (size_t at = 0; at + 17 < end; at++) {
            if (_strnicmp((const char *)data + at, "\r\ncontent-length:", 17)) continue;
            size_t length = 0;
            for (at += 17; at < end && data[at] == ' '; at++) {}
            for (; at < end && data[at] >= '0' && data[at] <= '9' && length <= most; at++) length = length * 10 + (size_t)(data[at] - '0');
            return length > most ? most : end + 1 + length;
        }
        return most;
    }
    return most;
}

// 1 when the endpoint is ready. A stop request is noticed within a tenth of a second.
static int64_t settle(endpoint item, short events, int64_t deadline) {
    for (;;) {
        if (pc_cli_stop_requested()) return STOPPED;
        int64_t left = deadline - now();
        if (left <= 0) return TOO_LATE;
        struct pollfd wait = {.fd = item, .events = events};
        int count = poll_endpoint(&wait, 1, left > 100 ? 100 : (int)left);
        if (count > 0) return 1;
        if (count < 0 && !busy()) return UNREACHABLE;
    }
}

static int64_t talk(endpoint item, uint16_t port, const uint8_t *request, size_t size, uint8_t *out, size_t most, int64_t deadline) {
    struct sockaddr_in address = {.sin_family = AF_INET};
    address.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
    address.sin_port = htons(port);
    if (!nonblocking(item) || (connect(item, (struct sockaddr *)&address, sizeof address) && !busy())) return UNREACHABLE;
    int64_t ready = settle(item, POLLOUT, deadline);
    if (ready < 0) return ready;
    int problem = 0;
    socklen_t length = sizeof problem;
    if (getsockopt(item, SOL_SOCKET, SO_ERROR, (void *)&problem, &length) || problem) return UNREACHABLE;
    for (size_t sent = 0; sent < size;) {
        int64_t count = send(item, (const void *)(request + sent), (int)(size - sent), MSG_NOSIGNAL);
        if (count > 0) { sent += (size_t)count; continue; }
        if (!busy()) return UNREACHABLE;
        if ((ready = settle(item, POLLOUT, deadline)) < 0) return ready;
    }
    size_t have = 0;
    while (have < message_size(out, have, most)) {
        int64_t count = recv(item, (void *)(out + have), (int)(most - have), 0);
        if (count > 0) { have += (size_t)count; continue; }
        if (!count) break;
        if (!busy()) return UNREACHABLE;
        if ((ready = settle(item, POLLIN, deadline)) < 0) return ready;
    }
    return have ? (int64_t)have : UNREACHABLE;
}

int64_t pc_cli_exchange(uint16_t port, const uint8_t *request, size_t size, uint8_t *out, size_t most, uint32_t wait_ms) {
#ifdef _WIN32
    WSADATA data;
    if (WSAStartup(MAKEWORD(2, 2), &data)) return UNREACHABLE;
#endif
    int64_t result = UNREACHABLE;
    endpoint item = socket(AF_INET, SOCK_STREAM, IPPROTO_TCP);
    if (item != NO_ENDPOINT) {
        result = talk(item, port, request, size, out, most, now() + wait_ms);
        close_endpoint(item);
    }
#ifdef _WIN32
    WSACleanup();
#endif
    return result;
}

// While a command watches for them, Ctrl+C and a request to end only set a
// mark, so that it can tell the host before it leaves.
static volatile int stop_mark;
static int watching;
int64_t pc_cli_stop_requested(void) { return stop_mark; }
void pc_cli_clear_stop(void) { stop_mark = 0; }
#ifdef _WIN32
static BOOL WINAPI on_stop(DWORD kind) { (void)kind; stop_mark = 1; return TRUE; }
static int64_t handle_stops(int on) { return SetConsoleCtrlHandler(on_stop, on) ? 0 : failed(); }
#else
static void on_stop(int number) { (void)number; stop_mark = 1; }
static int64_t handle_stops(int on) {
    static struct sigaction before[2];
    static const int kinds[2] = {SIGINT, SIGTERM};
    struct sigaction action = {0};
    action.sa_handler = on_stop;
    for (int i = 0; i < 2; i++)
        if (sigaction(kinds[i], on ? &action : &before[i], on ? &before[i] : NULL)) return -(int64_t)errno;
    return 0;
}
#endif

// 1 when a caller further out watches already and keeps doing so.
int64_t pc_cli_watch_stop(uint8_t on) {
    if (on && watching) return 1;
    int64_t code = handle_stops(on);
    if (code < 0) return code;
    watching = on;
    if (on) stop_mark = 0;
    return 0;
}
