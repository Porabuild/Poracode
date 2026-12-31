// Filesystem events only. Routing, filtering, rescan, and debounce are owned
// by the Blood watch service. Read returns 0 (idle), -2 (rescan), or -1 (I/O).
#ifdef _WIN32
// UPSTREAM(blood/static-msvc-crt): match the static CRT that windows_release.py selects.
#undef _DLL
#endif
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#ifdef _WIN32
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <wchar.h>

typedef struct {
    HANDLE directory;
    OVERLAPPED operation;
    DWORD offset, length;
    uint8_t bytes[65536];
    int waiting;
} monitor;

static int submit(monitor *w) {
    ResetEvent(w->operation.hEvent);
    w->length = w->offset = 0;
    w->waiting = ReadDirectoryChangesW(w->directory, w->bytes, sizeof(w->bytes), TRUE,
        FILE_NOTIFY_CHANGE_FILE_NAME | FILE_NOTIFY_CHANGE_DIR_NAME |
        FILE_NOTIFY_CHANGE_ATTRIBUTES | FILE_NOTIFY_CHANGE_SIZE |
        FILE_NOTIFY_CHANGE_LAST_WRITE | FILE_NOTIFY_CHANGE_CREATION |
        FILE_NOTIFY_CHANGE_SECURITY, NULL, &w->operation, NULL) != 0;
    return w->waiting;
}

int64_t pc_watch_open(const char *root) {
    wchar_t path[32768];
    if (!MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, root, -1, path, 32768)) return -1;
    HANDLE dir = CreateFileW(path, FILE_LIST_DIRECTORY, FILE_SHARE_READ | FILE_SHARE_WRITE |
        FILE_SHARE_DELETE, NULL, OPEN_EXISTING, FILE_FLAG_OVERLAPPED | FILE_FLAG_BACKUP_SEMANTICS, NULL);
    if (dir == INVALID_HANDLE_VALUE) return -1;
    monitor *w = calloc(1, sizeof(*w));
    if (!w) { CloseHandle(dir); return -1; }
    w->directory = dir;
    w->operation.hEvent = CreateEventW(NULL, TRUE, FALSE, NULL);
    if (!w->operation.hEvent || !submit(w)) {
        if (w->operation.hEvent) CloseHandle(w->operation.hEvent);
        CloseHandle(dir);
        free(w);
        return -1;
    }
    return (int64_t)(intptr_t)w;
}

int64_t pc_watch_read(monitor *w, uint8_t *out, size_t cap) {
    if (w->waiting) {
        if (!GetOverlappedResult(w->directory, &w->operation, &w->length, FALSE)) {
            DWORD error = GetLastError();
            if (error == ERROR_IO_INCOMPLETE) return 0;
            if (error != ERROR_NOTIFY_ENUM_DIR) return -1;
            w->length = 0;
        }
        w->waiting = 0;
        if (w->length == 0) return submit(w) ? -2 : -1;
    }
    if (w->offset >= w->length) return -1;
    FILE_NOTIFY_INFORMATION *item = (FILE_NOTIFY_INFORMATION *)(w->bytes + w->offset);
    int n = WideCharToMultiByte(CP_UTF8, WC_ERR_INVALID_CHARS, item->FileName,
        (int)(item->FileNameLength / sizeof(wchar_t)), (char *)out, (int)cap, NULL, NULL);
    if (item->NextEntryOffset) w->offset += item->NextEntryOffset;
    else if (!submit(w)) return -1;
    return n > 0 ? n : -2;
}

void pc_watch_close(monitor *w) {
    if (w->waiting) {
        CancelIoEx(w->directory, &w->operation);
        DWORD transferred;
        GetOverlappedResult(w->directory, &w->operation, &transferred, TRUE);
    }
    CloseHandle(w->operation.hEvent);
    CloseHandle(w->directory);
    free(w);
}

int32_t pc_watch_wait(const int64_t *handles, size_t n, int32_t timeout) {
    HANDLE events[MAXIMUM_WAIT_OBJECTS];
    DWORD count = (DWORD)(n > MAXIMUM_WAIT_OBJECTS ? MAXIMUM_WAIT_OBJECTS : n);
    for (DWORD i = 0; i < count; ++i) events[i] = ((monitor *)(intptr_t)handles[i])->operation.hEvent;
    // Synchronous inherited pipe handles cannot be polled with the directory
    // events. Bound the time to observe a command or stdin EOF.
    DWORD ms = timeout < 0 || timeout > 50 ? 50 : (DWORD)timeout;
    if (!count) { Sleep(ms); return 0; }
    return WaitForMultipleObjects(count, events, FALSE, ms) == WAIT_FAILED ? -1 : 0;
}

int32_t pc_watch_add(monitor *w, const char *path) { (void)w; (void)path; return 0; }

#else
#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <unistd.h>
#ifdef __APPLE__
#include <CoreServices/CoreServices.h>
#include <dispatch/dispatch.h>
#include <pthread.h>

#define RING 1024
typedef struct {
    int fd, wake;
    FSEventStreamRef stream;
    dispatch_queue_t queue;
    pthread_mutex_t lock;
    char *items[RING];
    size_t read_index, count;
    int overflow, failure;
} monitor;

static void changes(ConstFSEventStreamRef stream, void *ctx, size_t count,
                    void *paths, const FSEventStreamEventFlags *flags,
                    const FSEventStreamEventId *ids) {
    (void)stream;
    (void)ids;
    monitor *w = ctx;
    pthread_mutex_lock(&w->lock);
    int wake = !w->count && !w->overflow && !w->failure;
    for (size_t i = 0; i < count; ++i) {
        if (flags[i] & (kFSEventStreamEventFlagMustScanSubDirs |
                        kFSEventStreamEventFlagUserDropped | kFSEventStreamEventFlagKernelDropped |
                        kFSEventStreamEventFlagRootChanged)) w->overflow = 1;
        if (w->count == RING) { w->overflow = 1; break; }
        const char *name = ((const char **)paths)[i];
        if (!name || strlen(name) > 32768) { w->overflow = 1; continue; }
        char *copy = strdup(name);
        if (!copy) { w->failure = 1; break; }
        w->items[(w->read_index + w->count++) % RING] = copy;
    }
    if (wake && (w->count || w->overflow || w->failure)) {
        char c = 1;
        ssize_t result;
        do { result = write(w->wake, &c, 1); } while (result == -1 && errno == EINTR);
        if (result < 0 && errno != EAGAIN) w->failure = 1;
    }
    pthread_mutex_unlock(&w->lock);
}

static void barrier(void *p) { (void)p; }

void pc_watch_close(monitor *w) {
    if (w->stream) {
        FSEventStreamStop(w->stream);
        FSEventStreamInvalidate(w->stream);
        dispatch_sync_f(w->queue, NULL, barrier);
        FSEventStreamRelease(w->stream);
    }
    if (w->queue) dispatch_release(w->queue);
    close(w->fd);
    close(w->wake);
    for (size_t i = 0; i < w->count; ++i) free(w->items[(w->read_index + i) % RING]);
    pthread_mutex_destroy(&w->lock);
    free(w);
}

int64_t pc_watch_open(const char *root) {
    monitor *w = calloc(1, sizeof(*w));
    if (!w) return -1;
    int pipefd[2];
    if (pipe(pipefd) < 0) { free(w); return -1; }
    w->fd = pipefd[0];
    w->wake = pipefd[1];
    pthread_mutex_init(&w->lock, NULL);
    for (int i = 0; i < 2; ++i) {
        if (fcntl(pipefd[i], F_SETFL, O_NONBLOCK) < 0 || fcntl(pipefd[i], F_SETFD, FD_CLOEXEC) < 0) {
            pc_watch_close(w); return -1;
        }
    }
    CFStringRef path = CFStringCreateWithCString(NULL, root, kCFStringEncodingUTF8);
    if (!path) { pc_watch_close(w); return -1; }
    CFArrayRef paths = CFArrayCreate(NULL, (const void **)&path, 1, &kCFTypeArrayCallBacks);
    CFRelease(path);
    if (!paths) { pc_watch_close(w); return -1; }
    w->queue = dispatch_queue_create("poracode.git.watch", DISPATCH_QUEUE_SERIAL);
    FSEventStreamContext context = {0, w, NULL, NULL, NULL};
    if (w->queue) w->stream = FSEventStreamCreate(NULL, changes, &context, paths,
        kFSEventStreamEventIdSinceNow, 0.075, kFSEventStreamCreateFlagFileEvents |
        kFSEventStreamCreateFlagNoDefer | kFSEventStreamCreateFlagWatchRoot);
    CFRelease(paths);
    if (!w->stream) { pc_watch_close(w); return -1; }
    FSEventStreamSetDispatchQueue(w->stream, w->queue);
    if (!FSEventStreamStart(w->stream)) { pc_watch_close(w); return -1; }
    return (int64_t)(intptr_t)w;
}

int64_t pc_watch_read(monitor *w, uint8_t *out, size_t cap) {
    pthread_mutex_lock(&w->lock);
    int64_t n = 0;
    if (w->failure) n = -1;
    else if (w->overflow) { n = -2; w->overflow = 0; }
    else if (w->count) {
        char *name = w->items[w->read_index];
        w->read_index = (w->read_index + 1) % RING;
        --w->count;
        size_t length = strlen(name);
        if (length > cap) n = -2;
        else { memcpy(out, name, length); n = (int64_t)length; }
        free(name);
    }
    if (!w->count && !w->overflow) { char bytes[16]; (void)read(w->fd, bytes, sizeof(bytes)); }
    pthread_mutex_unlock(&w->lock);
    return n;
}
int32_t pc_watch_add(monitor *w, const char *path) { (void)w; (void)path; return 0; }

#else
#include <sys/inotify.h>

typedef struct {
    int fd;
    size_t count, used, pos;
    char **names;
    union { struct inotify_event align; char data[65536]; } queue;
} monitor;

int32_t pc_watch_add(monitor *w, const char *path) {
    int wd = inotify_add_watch(w->fd, path, IN_ONLYDIR | IN_DONT_FOLLOW | IN_CREATE |
        IN_DELETE | IN_DELETE_SELF | IN_ATTRIB | IN_MODIFY | IN_MOVE | IN_MOVE_SELF | IN_CLOSE_WRITE);
    if (wd < 0) return errno == ENOENT ? 0 : -1;
    if ((size_t)wd >= w->count) {
        size_t n = (size_t)wd + 128;
        if (n > 4194304) return -1;
        char **next = realloc(w->names, n * sizeof(char *));
        if (!next) return -1;
        memset(next + w->count, 0, (n - w->count) * sizeof(char *));
        w->count = n;
        w->names = next;
    }
    free(w->names[wd]);
    w->names[wd] = strdup(path);
    return w->names[wd] ? 1 : -1;
}

void pc_watch_close(monitor *w) {
    close(w->fd);
    for (size_t i = 0; i < w->count; ++i) free(w->names[i]);
    free(w->names);
    free(w);
}

int64_t pc_watch_open(const char *root) {
    monitor *w = calloc(1, sizeof(*w));
    if (!w) return -1;
    w->fd = inotify_init1(IN_NONBLOCK | IN_CLOEXEC);
    if (w->fd < 0 || pc_watch_add(w, root) <= 0) { pc_watch_close(w); return -1; }
    return (int64_t)(intptr_t)w;
}

int64_t pc_watch_read(monitor *w, uint8_t *out, size_t cap) {
    for (;;) {
        if (w->pos == w->used) {
            ssize_t n = read(w->fd, w->queue.data, sizeof(w->queue.data));
            if (n < 0 && errno == EINTR) continue;
            if (n < 0 && errno == EAGAIN) return 0;
            if (n <= 0) return -1;
            w->used = (size_t)n;
            w->pos = 0;
        }
        const struct inotify_event *e = (const struct inotify_event *)(w->queue.data + w->pos);
        w->pos += sizeof(*e) + e->len;
        if (e->mask & IN_Q_OVERFLOW) return -2;
        if (e->wd < 0 || (size_t)e->wd >= w->count || !w->names[e->wd]) continue;
        if (e->mask & IN_IGNORED) { free(w->names[e->wd]); w->names[e->wd] = NULL; continue; }
        const char *name = w->names[e->wd];
        size_t n = strlen(name);
        size_t m = e->len ? strlen(e->name) : 0;
        if (n + m + 1 > cap) return -2;
        memcpy(out, name, n);
        if (m) {
            if (n && name[n - 1] != '/') out[n++] = '/';
            memcpy(out + n, e->name, m);
            n += m;
        }
        return (int64_t)n;
    }
}
#endif

int32_t pc_watch_wait(const int64_t *handles, size_t n, int32_t timeout) {
    if (n > INT32_MAX) return -1;
    struct pollfd local[32];
    struct pollfd *set = n < 32 ? local : calloc(n + 1, sizeof(*set));
    if (!set) return -1;
    set[0] = (struct pollfd){STDIN_FILENO, POLLIN, 0};
    for (size_t i = 0; i < n; ++i) {
        monitor *w = (monitor *)(intptr_t)handles[i];
        set[i + 1] = (struct pollfd){w->fd, POLLIN, 0};
#ifndef __APPLE__
        if (w->pos < w->used) timeout = 0;
#endif
    }
    int result = poll(set, (nfds_t)(n + 1), timeout);
    if (result < 0 && errno == EINTR) result = 0;
    if (set != local) free(set);
    return result;
}
#endif
