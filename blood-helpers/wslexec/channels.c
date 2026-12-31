// Readiness, byte streams and the sockets of both services.
#include "kernel.h"
#include <arpa/inet.h>
#include <netinet/in.h>
#include <poll.h>
#include <sys/file.h>
#include <sys/random.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/un.h>
#include <time.h>

typedef struct { int64_t fd; int32_t wanted, ready; } pc_watch;

// 1 is readable, 2 is writable. Errors and hangups are reported as both, so
// the next read or write reports the reason.
int64_t pc_wx_poll(pc_watch *items, size_t count, int32_t timeout) {
    struct pollfd small[64], *set = count <= 64 ? small : calloc(count, sizeof(*set));
    if (!set) return -(int64_t)ENOMEM;
    for (size_t i = 0; i < count; ++i)
        set[i] = (struct pollfd){ (int)items[i].fd, (short)(((items[i].wanted & 1) ? POLLIN : 0) | ((items[i].wanted & 2) ? POLLOUT : 0)), 0 };
    int n = poll(set, (nfds_t)count, timeout);
    int64_t result = n < 0 && errno != EINTR ? -(int64_t)errno : n < 0 ? 0 : n;
    for (size_t i = 0; i < count; ++i) {
        short got = n > 0 ? set[i].revents : 0;
        items[i].ready = (got & (POLLERR | POLLHUP | POLLNVAL)) ? 3 : ((got & POLLIN) ? 1 : 0) | ((got & POLLOUT) ? 2 : 0);
    }
    if (set != small) free(set);
    return result;
}

int64_t pc_wx_read(int64_t fd, uint8_t *out, size_t size) {
    ssize_t n;
    do { n = read((int)fd, out, size); } while (n < 0 && errno == EINTR);
    return pc_result(n);
}

int64_t pc_wx_write(int64_t fd, const uint8_t *data, size_t size) {
    ssize_t n;
    do { n = write((int)fd, data, size); } while (n < 0 && errno == EINTR);
    return pc_result(n);
}

void pc_wx_close(int64_t fd) { if (fd >= 0) close((int)fd); }

// Reopening a pipe gives this process its own nonblocking description. The
// original stays blocking for everyone who shares it. A file never blocks, and
// its own description would have a position of its own next to standard error.
int64_t pc_wx_stdout(void) {
    struct stat info;
    if (!fstat(1, &info) && S_ISREG(info.st_mode)) return -1;
    int fd = open("/proc/self/fd/1", O_WRONLY | O_NONBLOCK | O_CLOEXEC | O_APPEND);
    return fd < 0 ? -1 : fd;
}

int64_t pc_wx_error(int32_t code, uint8_t *out, size_t cap) {
    // strerror_r differs between glibc and musl. strerror is thread-safe in both.
    const char *text = strerror(code);
    size_t size = strnlen(text, cap);
    memcpy(out, text, size);
    return (int64_t)size;
}

static int address(struct sockaddr_un *out, const uint8_t *path, size_t size) {
    memset(out, 0, sizeof(*out));
    if (size >= sizeof(out->sun_path)) return 0;
    out->sun_family = AF_UNIX;
    memcpy(out->sun_path, path, size);
    return 1;
}

int64_t pc_wx_local_listen(const uint8_t *path, size_t size) {
    struct sockaddr_un addr;
    if (!address(&addr, path, size)) return -(int64_t)EINVAL;
    unlink(addr.sun_path);
    int fd = socket(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC | SOCK_NONBLOCK, 0);
    if (fd < 0) return -(int64_t)errno;
    if (!bind(fd, (struct sockaddr *)&addr, sizeof(addr)) && !listen(fd, 128) && !chmod(addr.sun_path, 0600)) return fd;
    int error = errno;
    close(fd);
    return -(int64_t)error;
}

int64_t pc_wx_local_connect(const uint8_t *path, size_t size) {
    struct sockaddr_un addr;
    if (!address(&addr, path, size)) return -(int64_t)EINVAL;
    int fd = socket(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0);
    if (fd < 0) return -(int64_t)errno;
    if (!connect(fd, (struct sockaddr *)&addr, sizeof(addr)) && !fcntl(fd, F_SETFL, O_NONBLOCK)) return fd;
    int error = errno;
    close(fd);
    return -(int64_t)error;
}

// The kernel credential is the authentication. Refuse other users before
// reading a byte. Zero means the peer was refused.
int64_t pc_wx_local_accept(int64_t listener) {
    int fd = accept4((int)listener, NULL, NULL, SOCK_CLOEXEC | SOCK_NONBLOCK);
    if (fd < 0) return -(int64_t)errno;
    struct ucred peer;
    socklen_t size = sizeof(peer);
    if (!getsockopt(fd, SOL_SOCKET, SO_PEERCRED, &peer, &size) && peer.uid == geteuid()) return fd;
    close(fd);
    return 0;
}

void pc_wx_finish_writing(int64_t fd) { shutdown((int)fd, SHUT_WR); }

int64_t pc_wx_loopback_listen(uint16_t *port) {
    int fd = socket(AF_INET, SOCK_STREAM | SOCK_CLOEXEC | SOCK_NONBLOCK, 0), yes = 1;
    if (fd < 0) return -(int64_t)errno;
    struct sockaddr_in addr = { .sin_family = AF_INET, .sin_addr.s_addr = htonl(INADDR_LOOPBACK) };
    socklen_t size = sizeof(addr);
    setsockopt(fd, SOL_SOCKET, SO_REUSEADDR, &yes, sizeof(yes));
    if (!bind(fd, (struct sockaddr *)&addr, size) && !listen(fd, 1024) && !getsockname(fd, (struct sockaddr *)&addr, &size)) {
        *port = ntohs(addr.sin_port);
        return fd;
    }
    int error = errno;
    close(fd);
    return -(int64_t)error;
}

// The date header of a reply. The C locale has the names HTTP requires.
int64_t pc_wx_date(uint8_t *out, size_t cap) {
    time_t now = time(NULL);
    struct tm parts;
    return gmtime_r(&now, &parts) ? (int64_t)strftime((char *)out, cap, "%a, %d %b %Y %H:%M:%S GMT", &parts) : 0;
}

int64_t pc_wx_accept(int64_t listener) { return pc_result(accept4((int)listener, NULL, NULL, SOCK_CLOEXEC | SOCK_NONBLOCK)); }

int64_t pc_wx_dial(const uint8_t *host, size_t size, uint16_t port) {
    char text[64];
    struct sockaddr_in addr = { .sin_family = AF_INET, .sin_port = htons(port) };
    if (size >= sizeof(text)) return -(int64_t)EINVAL;
    memcpy(text, host, size);
    text[size] = 0;
    if (inet_pton(AF_INET, text, &addr.sin_addr) != 1) return -(int64_t)EINVAL;
    int fd = socket(AF_INET, SOCK_STREAM | SOCK_CLOEXEC | SOCK_NONBLOCK, 0);
    if (fd < 0) return -(int64_t)errno;
    if (!connect(fd, (struct sockaddr *)&addr, sizeof(addr)) || errno == EINPROGRESS) return fd;
    int error = errno;
    close(fd);
    return -(int64_t)error;
}

int64_t pc_wx_connected(int64_t fd) {
    int error = 0;
    socklen_t size = sizeof(error);
    if (getsockopt((int)fd, SOL_SOCKET, SO_ERROR, &error, &size)) return -(int64_t)errno;
    return -(int64_t)error;
}

// Hold the spawn lock of the daemon.
int64_t pc_wx_lock(const char *path) {
    int fd = open(path, O_RDWR | O_CREAT | O_CLOEXEC, 0600);
    if (fd < 0) return -(int64_t)errno;
    int result;
    do { result = flock(fd, LOCK_EX); } while (result && errno == EINTR);
    if (!result) return fd;
    int error = errno;
    close(fd);
    return -(int64_t)error;
}

int64_t pc_wx_private(const char *path) { return pc_result(chmod(path, 0700)); }

// Double fork, so the daemon neither leads a session nor belongs to the
// launcher. It keeps none of the launcher's descriptors.
int64_t pc_wx_detach(void) {
    char self[PATH_MAX];
    ssize_t n = readlink("/proc/self/exe", self, sizeof(self) - 1);
    if (n < 0) return -(int64_t)errno;
    self[n] = 0;
    pid_t pid = fork();
    if (pid < 0) return -(int64_t)errno;
    if (!pid) {
        if (setsid() < 0) _exit(1);
        pid_t second = fork();
        if (second) _exit(second < 0);
        int null = open("/dev/null", O_RDWR | O_CLOEXEC);
        if (null < 0 || dup2(null, 0) < 0 || dup2(null, 1) < 0 || dup2(null, 2) < 0) _exit(1);
        if (chdir("/")) { /* The daemon never uses a relative path. */ }
        execl(self, self, "--daemon-v2", (char *)NULL);
        _exit(1);
    }
    while (waitpid(pid, NULL, 0) < 0 && errno == EINTR) {}
    return 0;
}

int64_t pc_wx_random(uint8_t *out, size_t size) { return pc_result(getrandom(out, size, 0)); }
