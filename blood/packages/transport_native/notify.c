// Network thread sleeps on socket readiness, channel notifications and both
// host lifetimes. No repeating timer is needed for an idle managed session.
#if defined(__linux__) && !defined(_GNU_SOURCE)
#define _GNU_SOURCE
#endif
#include <stddef.h>
#include <stdint.h>
#include <stdlib.h>

#ifdef _WIN32
#include <winsock2.h>
#include <windows.h>
typedef struct {
    HANDLE wake, owner, backend;
    WSAEVENT network;
} Watch;
#else
#include <unistd.h>
#include <errno.h>
#include <poll.h>
#include <fcntl.h>
#ifdef __APPLE__
#include <sys/event.h>
#include <sys/time.h>
#else
#include <sys/syscall.h>
#include <sys/eventfd.h>
#endif
typedef struct {
    int signal[2], owner, backend;
} Watch;
#endif

void pc_stream_drop_watch(uint64_t id) {
    Watch *w = (Watch *)(uintptr_t)id;
    if (!w) return;
#ifdef _WIN32
    if (w->wake) CloseHandle(w->wake);
    if (w->owner) CloseHandle(w->owner);
    if (w->backend) CloseHandle(w->backend);
    if (w->network) WSACloseEvent(w->network);
#else
    if (w->signal[0] >= 0) close(w->signal[0]);
    if (w->signal[1] >= 0) close(w->signal[1]);
    if (w->owner >= 0) close(w->owner);
    if (w->backend >= 0) close(w->backend);
#endif
    free(w);
}

#ifndef _WIN32
static int watch_pid(uint32_t pid) {
#ifdef __APPLE__
    int kq = kqueue();
    if (kq == -1) return -1;
    struct kevent e;
    EV_SET(&e, pid, EVFILT_PROC, EV_ADD | EV_ONESHOT, NOTE_EXIT, 0, NULL);
    if (fcntl(kq, F_SETFD, FD_CLOEXEC) < 0 || kevent(kq, &e, 1, NULL, 0, NULL) < 0) {
        close(kq);
        return -1;
    }
    return kq;
#else
    return (int)syscall(SYS_pidfd_open, pid, 0);
#endif
}
#endif

uint64_t pc_stream_watch(uint32_t lease, uint32_t backend) {
    Watch *w = calloc(1, sizeof *w);
    if (!w) return 0;
#ifdef _WIN32
    w->wake = CreateEventW(NULL, FALSE, FALSE, NULL);
    w->network = WSACreateEvent();
    if (!w->wake || !w->network) goto fail;
    if (lease && !(w->owner = OpenProcess(SYNCHRONIZE, FALSE, lease))) goto fail;
    if (backend && !(w->backend = OpenProcess(SYNCHRONIZE, FALSE, backend))) goto fail;
#else
    w->owner = w->backend = w->signal[0] = w->signal[1] = -1;
    if (pipe(w->signal)) goto fail;
    for (int i = 0; i < 2; ++i) {
        if (fcntl(w->signal[i], F_SETFD, FD_CLOEXEC) < 0 ||
            fcntl(w->signal[i], F_SETFL, O_NONBLOCK) < 0) goto fail;
    }
    if (lease && (w->owner = watch_pid(lease)) < 0) goto fail;
    if (backend && (w->backend = watch_pid(backend)) < 0) goto fail;
#endif
    return (uint64_t)(uintptr_t)w;
fail:
    pc_stream_drop_watch((uint64_t)(uintptr_t)w);
    return 0;
}

void pc_stream_notify(uint64_t id) {
    Watch *w = (Watch *)(uintptr_t)id;
#ifdef _WIN32
    SetEvent(w->wake);
#else
    char c = 1;
    while (write(w->signal[1], &c, 1) == -1 && errno == EINTR) {}
#endif
}

intptr_t pc_stream_descriptor(uint64_t handle);
int pc_stream_pending(uint64_t handle);

// 0 = terminate, 1 = input queued, 2 = network, 3 = deadline, 4 = lost custody.
uint32_t pc_stream_wait(uint64_t id, uint64_t handle, uint32_t timeout) {
    Watch *w = (Watch *)(uintptr_t)id;
    if (handle && pc_stream_pending(handle)) return 2;
#ifdef _WIN32
    HANDLE handles[4];
    DWORD n = 0;
    if (w->owner) handles[n++] = w->owner;
    if (w->backend) handles[n++] = w->backend;
    DWORD wake_index = n;
    handles[n++] = w->wake;
    SOCKET fd = INVALID_SOCKET;
    if (handle) {
        fd = (SOCKET)pc_stream_descriptor(handle);
        if (WSAEventSelect(fd, w->network, FD_READ | FD_CLOSE) == SOCKET_ERROR) return 0;
        handles[n++] = w->network;
    }
    DWORD result = WaitForMultipleObjects(n, handles, FALSE, timeout ? timeout : INFINITE);
    if (handle) {
        WSANETWORKEVENTS events;
        WSAEnumNetworkEvents(fd, w->network, &events);
        WSAEventSelect(fd, NULL, 0);
        u_long blocking = 0;
        ioctlsocket(fd, FIONBIO, &blocking);
    }
    if (result == WAIT_TIMEOUT) return 3;
    if (result >= WAIT_OBJECT_0 + n) return 0;
    if (result < WAIT_OBJECT_0 + wake_index) return 4;
    return result == WAIT_OBJECT_0 + wake_index ? 1 : 2;
#else
    struct pollfd fds[] = {
        {w->signal[0], POLLIN, 0},
        {handle ? (int)pc_stream_descriptor(handle) : -1, POLLIN, 0},
        {w->owner, POLLIN, 0},
        {w->backend, POLLIN, 0}
    };
    int result;
    do { result = poll(fds, 4, timeout ? (int)timeout : -1); } while (result < 0 && errno == EINTR);
    if (result < 0) return 0;
    if (!result) return 3;
    if (fds[2].revents || fds[3].revents) return 4;
    if (fds[0].revents) {
        char bytes[256];
        while (read(w->signal[0], bytes, sizeof bytes) > 0) {}
        return 1;
    }
    return 2;
#endif
}
