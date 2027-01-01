// One HTTP exchange with the own machine. The caller signs the request and
// checks the signature of the reply, so this only moves bytes.
#include <stdatomic.h>
#ifdef _WIN32
#include "win32.h"
#include <process.h>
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
#include <pthread.h>
#include <signal.h>
#include <stdlib.h>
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

// A request that runs beside the others, until its answer is collected.
struct job {
    uint8_t *request, *out;
    size_t size, most;
    int64_t result;
    uint32_t wait_ms;
    uint16_t port;
    atomic_int sent, finished, dropped;
#ifdef _WIN32
    HANDLE thread;
#else
    pthread_t thread;
#endif
};

// 1 when the endpoint is ready. A stop request is noticed within a tenth of a second.
static int64_t settle(endpoint item, short events, int64_t *deadline, struct job *job, int reservation) {
    for (;;) {
        if (job && atomic_load(&job->dropped)) return STOPPED;
        if (pc_cli_stop_requested()) {
            if (!reservation) return STOPPED;
            // A sent allocation needs its reply ID to cancel. Bound the
            // extra wait if the owner is no longer answering.
            int64_t limit = now() + 5000;
            if (limit < *deadline) *deadline = limit;
        }
        int64_t left = *deadline - now();
        if (left <= 0) return TOO_LATE;
        struct pollfd wait = {.fd = item, .events = events};
        int count = poll_endpoint(&wait, 1, left > 100 ? 100 : (int)left);
        if (count > 0) return 1;
        if (count < 0 && !busy()) return UNREACHABLE;
    }
}

static int64_t talk(endpoint item, uint16_t port, const uint8_t *request, size_t size, uint8_t *out, size_t most, int64_t deadline, struct job *job, int reservation) {
    struct sockaddr_in address = {.sin_family = AF_INET};
    address.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
    address.sin_port = htons(port);
    if (!nonblocking(item) || (connect(item, (struct sockaddr *)&address, sizeof address) && !busy())) return UNREACHABLE;
    int64_t ready = settle(item, POLLOUT, &deadline, job, 0);
    if (ready < 0) return ready;
    int problem = 0;
    socklen_t length = sizeof problem;
    if (getsockopt(item, SOL_SOCKET, SO_ERROR, (void *)&problem, &length) || problem) return UNREACHABLE;
    for (size_t sent = 0; sent < size;) {
        int64_t count = send(item, (const void *)(request + sent), (int)(size - sent), MSG_NOSIGNAL);
        if (count > 0) { sent += (size_t)count; continue; }
        if (!busy()) return UNREACHABLE;
        if ((ready = settle(item, POLLOUT, &deadline, job, 0)) < 0) return ready;
    }
    if (job) atomic_store(&job->sent, 1);
    size_t have = 0;
    while (have < message_size(out, have, most)) {
        int64_t count = recv(item, (void *)(out + have), (int)(most - have), 0);
        if (count > 0) { have += (size_t)count; continue; }
        if (!count) break;
        if (!busy()) return UNREACHABLE;
        if ((ready = settle(item, POLLIN, &deadline, job, reservation)) < 0) return ready;
    }
    return have ? (int64_t)have : UNREACHABLE;
}

static int64_t converse(uint16_t port, const uint8_t *request, size_t size, uint8_t *out, size_t most, uint32_t wait_ms, struct job *job, int reservation) {
#ifdef _WIN32
    WSADATA data;
    if (WSAStartup(MAKEWORD(2, 2), &data)) return UNREACHABLE;
#endif
    int64_t result = UNREACHABLE;
    endpoint item = socket(AF_INET, SOCK_STREAM, IPPROTO_TCP);
    if (item != NO_ENDPOINT) {
        result = talk(item, port, request, size, out, most, now() + wait_ms, job, reservation);
        close_endpoint(item);
    }
#ifdef _WIN32
    WSACleanup();
#endif
    return result;
}

int64_t pc_cli_exchange(uint16_t port, const uint8_t *request, size_t size, uint8_t *out, size_t most, uint32_t wait_ms, uint8_t reservation) {
    return converse(port, request, size, out, most, wait_ms, NULL, reservation);
}

#ifdef _WIN32
static unsigned __stdcall work(void *given) {
#else
static void *work(void *given) {
#endif
    struct job *job = given;
    job->result = converse(job->port, job->request, job->size, job->out, job->most, job->wait_ms, job, 0);
    atomic_store(&job->finished, 1);
    return 0;
}

int64_t pc_cli_job_start(uint16_t port, const uint8_t *request, size_t size, uint64_t most, uint32_t wait_ms) {
    struct job *job = calloc(1, sizeof *job);
    if (!job) return 0;
    job->request = malloc(size ? size : 1);
    job->out = malloc(most ? most : 1);
    int ok = job->request && job->out;
    if (ok) {
        memcpy(job->request, request, size);
        job->size = size; job->most = most; job->port = port; job->wait_ms = wait_ms;
#ifdef _WIN32
        job->thread = (HANDLE)_beginthreadex(NULL, 0, work, job, 0, NULL);
        ok = job->thread != NULL;
#else
        // The signals of the user belong to the thread that asks questions.
        sigset_t all, before;
        sigfillset(&all);
        pthread_sigmask(SIG_SETMASK, &all, &before);
        ok = !pthread_create(&job->thread, NULL, work, job);
        pthread_sigmask(SIG_SETMASK, &before, NULL);
#endif
    }
    if (ok) {
        // The next request goes out after this one, and never instead of it.
        while (!atomic_load(&job->sent) && !atomic_load(&job->finished)) {
#ifdef _WIN32
            Sleep(0);
#else
            nanosleep(&(struct timespec){.tv_nsec = 50000}, NULL);
#endif
        }
        return (int64_t)(intptr_t)job;
    }
    free(job->request); free(job->out); free(job);
    return 0;
}

int64_t pc_cli_job_finished(int64_t handle) { return atomic_load(&((struct job *)(intptr_t)handle)->finished); }

// Waits for the answer and ends the job. With `drop` the answer is not wanted any more.
int64_t pc_cli_job_collect(int64_t handle, uint8_t *out, size_t size, uint8_t drop) {
    struct job *job = (struct job *)(intptr_t)handle;
    if (drop) atomic_store(&job->dropped, 1);
#ifdef _WIN32
    WaitForSingleObject(job->thread, INFINITE);
    CloseHandle(job->thread);
#else
    pthread_join(job->thread, NULL);
#endif
    int64_t result = job->result;
    if (result > 0) {
        if ((size_t)result > size) result = UNREACHABLE;
        else memcpy(out, job->out, (size_t)result);
    }
    free(job->request); free(job->out); free(job);
    return result;
}

// Text for the output of a run. A reader that stopped reading does not keep the
// command from ending: -3 when the user stopped it meanwhile.
int64_t pc_cli_emit(const uint8_t *data, size_t size) {
#ifdef _WIN32
    return pc_cli_print(1, data, size);
#else
    for (size_t at = 0; at < size;) {
        if (pc_cli_stop_requested()) return STOPPED;
        struct pollfd wait = {.fd = 1, .events = POLLOUT};
        int count = poll(&wait, 1, 100);
        if (count < 0 && errno != EINTR) return UNREACHABLE;
        if (count <= 0) continue;
        // A pipe that is ready takes this much without waiting.
        size_t part = size - at < 512 ? size - at : 512;
        int64_t code = pc_cli_print(1, data + at, part);
        if (code < 0) return UNREACHABLE;
        at += part;
    }
    return 0;
#endif
}

// While a command watches for them, Ctrl+C and a request to end only set a
// mark, so that it can tell the host before it leaves.
static atomic_int stop_mark;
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
