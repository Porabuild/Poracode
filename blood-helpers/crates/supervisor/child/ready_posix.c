// UPSTREAM(blood/io-child-readiness): a single kernel wait covers the
// host and child pipes. Status is still observed without reaping in Blood.
#define _GNU_SOURCE
#include "ready_posix.h"
#include <poll.h>
#include <sys/wait.h>

#ifdef __APPLE__
#include <sys/event.h>
#elif defined(__linux__)
#include <sys/syscall.h>
#endif

int pc_sup_exit_fd(pid_t pid) {
#ifdef __APPLE__
    int kq = kqueue();
    if (kq >= 0) {
        struct kevent change;
        EV_SET(&change, pid, EVFILT_PROC, EV_ADD | EV_ONESHOT, NOTE_EXIT, 0, NULL);
        if (fcntl(kq, F_SETFD, FD_CLOEXEC) == 0 &&
            kevent(kq, &change, 1, NULL, 0, NULL) == 0) return kq;
        close(kq);
    }
#elif defined(SYS_pidfd_open)
    return (int)syscall(SYS_pidfd_open, pid, 0);
#else
    (void)pid;
#endif
    // Older kernels and restricted processes may lack an exit descriptor.
    // Keep using poll for the pipes and bound time to the next status peek.
    return -1;
}

int32_t pc_sup_wait(pc_provider *p, uint32_t interests, int32_t timeout_ms) {
    if (!p || timeout_ms < -1 || (interests & ~63u)) return -EINVAL;
    struct pollfd set[6];
    nfds_t n = 0;
    if (interests & 1) set[n++] = (struct pollfd){p->output, POLLIN, 0};
    if (interests & 2) set[n++] = (struct pollfd){p->errors, POLLIN, 0};
    if ((interests & 4) && p->input >= 0) set[n++] = (struct pollfd){p->input, POLLOUT, 0};
    if (interests & 8) {
        if (p->exited >= 0) set[n++] = (struct pollfd){p->exited, POLLIN, 0};
        else if (timeout_ms < 0 || timeout_ms > 16) timeout_ms = 16;
    }
    if (interests & 16) set[n++] = (struct pollfd){STDIN_FILENO, POLLIN, 0};
    if (interests & 32) set[n++] = (struct pollfd){STDOUT_FILENO, POLLOUT, 0};
    if (n == 0 && timeout_ms < 0) return -EINVAL;
    int ready = poll(set, n, timeout_ms);
    // Return to the owner on interruption so it can recompute deadlines.
    if (ready < 0) return errno == EINTR ? 0 : -errno;
    for (nfds_t i = 0; i < n; ++i) {
        if (set[i].revents & POLLNVAL) return -EBADF;
    }
    if (!ready && (interests & 8) && p->exited < 0) {
        // A caller may poll only when told there is work. Even a short
        // caller-supplied timeout has to surface a pending exit.
        siginfo_t info = {0};
        if (waitid(P_PID, (id_t)p->pid, &info, WEXITED | WNOHANG | WNOWAIT) < 0)
            return errno == EINTR ? 0 : -errno;
        return info.si_pid == p->pid;
    }
    return ready;
}

uint32_t pc_sup_pid(const pc_provider *p) { return (uint32_t)p->pid; }

int64_t pc_sup_read(pc_provider *p, uint8_t errors, uint8_t *bytes, size_t count) {
    ssize_t n = read(errors ? p->errors : p->output, bytes, count);
    return n >= 0 ? n : -(int64_t)(errno == EINTR ? EAGAIN : errno);
}

int64_t pc_sup_write(pc_provider *p, const uint8_t *bytes, size_t count) {
    if (p->input < 0) return -EPIPE;
    ssize_t n = write(p->input, bytes, count > 65536 ? 65536 : count);
    return n >= 0 ? n : -(int64_t)(errno == EINTR ? EAGAIN : errno);
}

void pc_sup_end(pc_provider *p) { close_fd(&p->input); }

void pc_sup_close(pc_provider *p) {
    if (!p) return;
    close_fd(&p->input);
    close_fd(&p->output);
    close_fd(&p->errors);
    close_fd(&p->exited);
    if (p->pid > 1) {
        // Keep the leader's pid pinned through the last group signal.
        siginfo_t info;
        int ret;
        do { ret = waitid(P_PID, (id_t)p->pid, &info, WEXITED | WNOHANG | WNOWAIT); }
        while (ret < 0 && errno == EINTR);
        if (ret < 0 && errno != ECHILD) {
            // Some sandboxes allow waitpid but deny waitid. A zero result
            // still proves a live child. A reaped pid must never be signalled.
            do { ret = waitpid(p->pid, NULL, WNOHANG); } while (ret < 0 && errno == EINTR);
        }
        if (ret == 0) {
            (void)kill(-p->pid, SIGKILL);
            (void)kill(p->pid, SIGKILL);
            while (waitpid(p->pid, NULL, 0) < 0 && errno == EINTR) {}
        }
    }
    free(p);
}
