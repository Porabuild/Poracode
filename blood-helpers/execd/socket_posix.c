#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/un.h>
#include <unistd.h>

typedef struct {
    int fd;
    struct sockaddr_un address;
    dev_t device;
    ino_t inode;
} local_listener;

static int prepare_fd(int fd) {
    int flags = fcntl(fd, F_GETFL);
    return flags >= 0 && !fcntl(fd, F_SETFL, flags | O_NONBLOCK) && !fcntl(fd, F_SETFD, FD_CLOEXEC);
}

static int stale_endpoint(struct sockaddr_un *address) {
    struct stat old;
    if (lstat(address->sun_path, &old)) return errno == ENOENT;
    if (!S_ISSOCK(old.st_mode) || old.st_uid != geteuid()) return 0;
    int fd = socket(AF_UNIX, SOCK_STREAM, 0);
    if (fd < 0) return 0;
    int stale = prepare_fd(fd) && connect(fd, (struct sockaddr *)address, sizeof(*address)) < 0 &&
                errno == ECONNREFUSED;
    close(fd);
    struct stat now;
    return stale && !lstat(address->sun_path, &now) && now.st_dev == old.st_dev && now.st_ino == old.st_ino &&
           unlink(address->sun_path) == 0;
}

int64_t pc_ipc_listen(const char *path) {
    local_listener *l = calloc(1, sizeof(*l));
    if (!l) return 0;
    l->fd = socket(AF_UNIX, SOCK_STREAM, 0);
    if (l->fd < 0 || !prepare_fd(l->fd) || strlen(path) >= sizeof(l->address.sun_path)) goto fail;
    l->address.sun_family = AF_UNIX;
#ifdef __APPLE__
    l->address.sun_len = sizeof(l->address);
#endif
    memcpy(l->address.sun_path, path, strlen(path) + 1);
    if (!stale_endpoint(&l->address)) goto fail;
    mode_t mode = umask(0077);
    int rc = bind(l->fd, (struct sockaddr *)&l->address, sizeof(l->address));
    umask(mode);
    if (rc) goto fail;
    struct stat st;
    if (lstat(path, &st) || !S_ISSOCK(st.st_mode) || st.st_uid != geteuid()) goto fail;
    l->device = st.st_dev;
    l->inode = st.st_ino;
    if (chmod(path, 0600) || listen(l->fd, 16)) { unlink(path); goto fail; }
    return (int64_t)(intptr_t)l;
fail:
    if (l->fd >= 0) close(l->fd);
    free(l);
    return 0;
}

int64_t pc_ipc_accept(local_listener *l) {
    int fd = accept(l->fd, NULL, NULL);
    if (fd < 0) return errno == EAGAIN || errno == EWOULDBLOCK || errno == EINTR ||
                        errno == ECONNABORTED || errno == ECONNRESET ? 0 : -1;
#ifdef __APPLE__
    uid_t uid;
    gid_t gid;
    int same = !getpeereid(fd, &uid, &gid) && uid == geteuid();
#else
    struct ucred info;
    socklen_t len = sizeof(info);
    int same = !getsockopt(fd, SOL_SOCKET, SO_PEERCRED, &info, &len) && len == sizeof(info) && info.uid == geteuid();
#endif
    if (!same || !prepare_fd(fd)) { close(fd); return 0; }
    return (int64_t)fd + 1;
}

int64_t pc_ipc_read(int64_t handle, uint8_t *bytes, size_t cap) {
    ssize_t n = read((int)(handle - 1), bytes, cap);
    if (n >= 0) return n;
    return errno == EAGAIN || errno == EWOULDBLOCK || errno == EINTR ? -2 : -1;
}

int64_t pc_ipc_write(int64_t handle, const uint8_t *bytes, size_t size) {
    ssize_t n = write((int)(handle - 1), bytes, size);
    if (n >= 0) return n;
    return errno == EAGAIN || errno == EWOULDBLOCK || errno == EINTR ? 0 : -1;
}

void pc_ipc_wait(local_listener *l, const uint8_t *handles, size_t n, int32_t timeout) {
    struct pollfd waits[17] = {{l->fd, POLLIN, 0}};
    size_t count = 1;
    while (n >= 9 && count < 17) {
        uint64_t h;
        memcpy(&h, handles, 8);
        waits[count++] = (struct pollfd){(int)(h - 1), POLLIN | (handles[8] ? POLLOUT : 0), 0};
        handles += 9;
        n -= 9;
    }
    poll(waits, (nfds_t)count, timeout);
}
void pc_ipc_close(int64_t handle) { close((int)(handle - 1)); }
void pc_ipc_stop(local_listener *l) {
    close(l->fd);
    struct stat st;
    if (!lstat(l->address.sun_path, &st) && st.st_dev == l->device && st.st_ino == l->inode)
        unlink(l->address.sun_path);
    free(l);
}
