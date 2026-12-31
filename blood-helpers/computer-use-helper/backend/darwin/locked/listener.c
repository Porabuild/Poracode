#include "guard.h"
#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <stdio.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/un.h>
#include <time.h>
#include <unistd.h>

static int listener = -1, peer = -1;
static struct sockaddr_un address;
static struct stat identity;

static bool owns_socket(void) {
    struct stat current;
    return !lstat(address.sun_path, &current) && S_ISSOCK(current.st_mode) &&
           current.st_dev == identity.st_dev && current.st_ino == identity.st_ino;
}

void cu_close_listener(void) {
    if (peer >= 0) close(peer);
    peer = -1;
    if (listener < 0) return;
    close(listener);
    listener = -1;
    if (owns_socket()) unlink(address.sun_path);
}

static int listen_in(const char *dir, uid_t uid) {
    if (listener >= 0 && owns_socket()) return listener;
    cu_close_listener();
    int length;
    struct stat st;
    if (lstat(dir, &st) || !S_ISDIR(st.st_mode) || st.st_uid != uid || (st.st_mode & 07777) != 0700)
        return -1;
    address.sun_family = AF_UNIX;
    address.sun_len = sizeof(address);
    length = snprintf(address.sun_path, sizeof(address.sun_path), "%s/helper.sock", dir);
    if (length <= 0 || (size_t)length >= sizeof(address.sun_path)) return -1;
    if (!lstat(address.sun_path, &st)) {
        if (!S_ISSOCK(st.st_mode) || st.st_uid != uid) return -1;
        // Don't unlink a live helper. Refuse an indeterminate socket as well.
        int test = socket(AF_UNIX, SOCK_STREAM, 0);
        if (test < 0) return -1;
        bool stale = fcntl(test, F_SETFL, O_NONBLOCK) == 0 &&
                     connect(test, (struct sockaddr *)&address, sizeof(address)) < 0 && errno == ECONNREFUSED;
        close(test);
        identity = st;
        if (!stale || !owns_socket() || unlink(address.sun_path)) return -1;
    } else if (errno != ENOENT)
        return -1;
    int fd = socket(AF_UNIX, SOCK_STREAM, 0);
    if (fd < 0) return -1;
    if (fcntl(fd, F_SETFD, FD_CLOEXEC) || fcntl(fd, F_SETFL, O_NONBLOCK) ||
        bind(fd, (struct sockaddr *)&address, sizeof(address)) || lstat(address.sun_path, &identity)) {
        close(fd);
        return -1;
    }
    listener = fd;
    if (chmod(address.sun_path, 0600) || listen(fd, 4)) {
        cu_close_listener();
        return -1;
    }
    return fd;
}

int cu_listen(void) {
    uid_t uid = getuid();
    char dir[sizeof(address.sun_path)];
    int length =
        snprintf(dir, sizeof(dir), "/Library/Application Support/Poracode/LockedComputerUse/run/%u", uid);
    if (length <= 0 || (size_t)length >= sizeof(dir)) return -1;
    return listen_in(dir, uid);
}

static int accept_from(uid_t expected_uid) {
    if (peer >= 0) {
        close(peer);
        peer = -1;
    }
    int fd = accept(listener, NULL, NULL);
    if (fd < 0) return 0;
    uid_t uid;
    gid_t gid;
    int on = 1;
    struct timeval limit = {0, 200000};
    if (getpeereid(fd, &uid, &gid) || uid != expected_uid || fcntl(fd, F_SETFD, FD_CLOEXEC) ||
        fcntl(fd, F_SETFL, 0) || setsockopt(fd, SOL_SOCKET, SO_NOSIGPIPE, &on, sizeof(on)) ||
        setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &limit, sizeof(limit)) ||
        setsockopt(fd, SOL_SOCKET, SO_SNDTIMEO, &limit, sizeof(limit))) {
        close(fd);
        return 0;
    }
    peer = fd;
    char line[64];
    size_t n = 0;
    uint64_t deadline = clock_gettime_nsec_np(CLOCK_MONOTONIC) + 200000000;
    while (n < sizeof(line)) {
        uint64_t now = clock_gettime_nsec_np(CLOCK_MONOTONIC);
        if (now >= deadline) return GUARD_INVALID;
        struct pollfd ready = {fd, POLLIN, 0};
        if (poll(&ready, 1, (int)((deadline - now) / 1000000)) <= 0 ||
            recv(fd, line + n, 1, MSG_DONTWAIT) != 1)
            return GUARD_INVALID;
        if (line[n++] == '\n') break;
    }
    return n == 10 && !memcmp(line, "CONSUME 1\n", 10) ? GUARD_CONSUME : GUARD_INVALID;
}

int cu_accept(void) {
    return accept_from(0);
}

int cu_write_reply(const uint8_t *bytes, size_t n) {
    if (peer < 0) return 0;
    bool ok = n <= 256 && write(peer, bytes, n) == (ssize_t)n;
    close(peer);
    peer = -1;
    return ok;
}
