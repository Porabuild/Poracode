#include "win.h"
#include <sddl.h>
#include <string.h>

// The named pipe is local, protected by an explicit owner-only DACL, and
// checked again against the connecting process token and interactive session.
typedef struct {
    wchar_t *path;
    TOKEN_USER *owner;
    PSECURITY_DESCRIPTOR descriptor;
    DWORD session;
    HANDLE next;
    OVERLAPPED accept;
    int pending;
} local_listener;

typedef struct {
    OVERLAPPED io;
    BOOL pending;
    uint8_t data[65536];
} pipe_io;
typedef struct { HANDLE h; pipe_io rx, tx; } channel;

static TOKEN_USER *user(HANDLE process) {
    HANDLE token;
    if (!OpenProcessToken(process, TOKEN_QUERY, &token)) return NULL;
    DWORD len = 0;
    GetTokenInformation(token, TokenUser, NULL, 0, &len);
    TOKEN_USER *data = len >= sizeof(TOKEN_USER) ? calloc(1, len) : NULL;
    if (data && !GetTokenInformation(token, TokenUser, data, len, &len)) { free(data); data = NULL; }
    CloseHandle(token);
    return data;
}

static int trusted(HANDLE h, local_listener *l) {
    ULONG pid = 0;
    DWORD session = 0;
    if (!GetNamedPipeClientProcessId(h, &pid) || !pid ||
        !ProcessIdToSessionId(pid, &session) || session != l->session) return 0;
    HANDLE p = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, pid);
    if (!p) return 0;
    TOKEN_USER *peer = user(p);
    int same = peer && EqualSid(l->owner->User.Sid, peer->User.Sid);
    free(peer);
    CloseHandle(p);
    return same;
}

static int listen_next(local_listener *l, int first) {
    SECURITY_ATTRIBUTES security = {sizeof(security), l->descriptor, FALSE};
    DWORD flags = PIPE_ACCESS_DUPLEX | FILE_FLAG_OVERLAPPED | (first ? FILE_FLAG_FIRST_PIPE_INSTANCE : 0);
    l->next = CreateNamedPipeW(l->path, flags, PIPE_TYPE_BYTE | PIPE_READMODE_BYTE | PIPE_REJECT_REMOTE_CLIENTS,
                               PIPE_UNLIMITED_INSTANCES, 65536, 65536, 0, &security);
    if (l->next == INVALID_HANDLE_VALUE) return 0;
    HANDLE event = l->accept.hEvent;
    ResetEvent(event);
    memset(&l->accept, 0, sizeof(l->accept));
    l->accept.hEvent = event;
    l->pending = 0;
    if (ConnectNamedPipe(l->next, &l->accept)) return 1;
    DWORD code = GetLastError();
    if (code == ERROR_PIPE_CONNECTED) return 1;
    if (code != ERROR_IO_PENDING) { pc_close_handle(&l->next); return 0; }
    l->pending = 1;
    return 1;
}

static void cancel(HANDLE h, OVERLAPPED *op) {
    DWORD done;
    CancelIoEx(h, op);
    GetOverlappedResult(h, op, &done, TRUE);
}

void pc_ipc_stop(local_listener *l) {
    if (l->pending) cancel(l->next, &l->accept);
    pc_close_handle(&l->accept.hEvent);
    pc_close_handle(&l->next);
    if (l->descriptor) LocalFree(l->descriptor);
    free(l->owner);
    free(l->path);
    free(l);
}

int64_t pc_ipc_listen(const char *path) {
    local_listener *l = calloc(1, sizeof(*l));
    if (!l) return 0;
    LPWSTR sid = NULL;
    wchar_t acl[512];
    l->path = pc_wide(path);
    l->owner = user(GetCurrentProcess());
    l->accept.hEvent = CreateEventW(NULL, TRUE, FALSE, NULL);
    if (!l->path || !l->owner || !l->accept.hEvent ||
        !ProcessIdToSessionId(GetCurrentProcessId(), &l->session) ||
        !ConvertSidToStringSidW(l->owner->User.Sid, &sid)) goto fail;
    int n = swprintf(acl, 512, L"O:%lsD:P(A;;GA;;;%ls)", sid, sid);
    LocalFree(sid);
    if (n <= 0 || n >= 512 ||
        !ConvertStringSecurityDescriptorToSecurityDescriptorW(acl, SDDL_REVISION_1, &l->descriptor, NULL) ||
        !listen_next(l, 1)) goto fail;
    return (int64_t)(intptr_t)l;
fail:
    pc_ipc_stop(l);
    return 0;
}

void pc_ipc_close(channel *c) {
    if (c->rx.pending) cancel(c->h, &c->rx.io);
    if (c->tx.pending) cancel(c->h, &c->tx.io);
    pc_close_handle(&c->rx.io.hEvent);
    pc_close_handle(&c->tx.io.hEvent);
    pc_close_handle(&c->h);
    SecureZeroMemory(c, sizeof(*c));
    free(c);
}

int64_t pc_ipc_accept(local_listener *l) {
    if (l->pending) {
        DWORD ignored;
        if (!GetOverlappedResult(l->next, &l->accept, &ignored, FALSE)) {
            if (GetLastError() == ERROR_IO_INCOMPLETE) return 0;
            l->pending = 0;
            // Keep the old instance pinned until its replacement exists.
            // FIRST_PIPE_INSTANCE belongs only to the initial reservation.
            HANDLE failed = l->next;
            l->next = NULL;
            int listening = listen_next(l, 0);
            pc_close_handle(&failed);
            return listening ? 0 : -1;
        }
        l->pending = 0;
    }
    HANDLE h = l->next;
    l->next = NULL;
    if (!listen_next(l, 0)) { CloseHandle(h); return -1; }
    if (!trusted(h, l)) { CloseHandle(h); return 0; }
    channel *c = calloc(1, sizeof(*c));
    if (!c) { CloseHandle(h); return 0; }
    c->h = h;
    c->rx.io.hEvent = CreateEventW(NULL, TRUE, FALSE, NULL);
    c->tx.io.hEvent = CreateEventW(NULL, TRUE, FALSE, NULL);
    if (!c->rx.io.hEvent || !c->tx.io.hEvent) { pc_ipc_close(c); return 0; }
    return (int64_t)(intptr_t)c;
}

static int64_t transfer(channel *c, pipe_io *op, uint8_t *out, const uint8_t *in, size_t cap) {
    DWORD n = 0;
    if (!op->pending) {
        HANDLE event = op->io.hEvent;
        ResetEvent(event);
        memset(&op->io, 0, sizeof(op->io));
        op->io.hEvent = event;
        DWORD offered = (DWORD)(cap < sizeof(op->data) ? cap : sizeof(op->data));
        if (in) memcpy(op->data, in, offered);
        BOOL ok = in ? WriteFile(c->h, op->data, offered, &n, &op->io)
                     : ReadFile(c->h, op->data, offered, &n, &op->io);
        if (!ok) {
            if (GetLastError() != ERROR_IO_PENDING) return -1;
            op->pending = TRUE;
        }
    }
    if (op->pending) {
        if (!GetOverlappedResult(c->h, &op->io, &n, FALSE)) {
            if (GetLastError() == ERROR_IO_INCOMPLETE) return in ? 0 : -2;
            op->pending = FALSE;
            return -1;
        }
        op->pending = FALSE;
    }
    if (n > cap) return -1;
    if (out) memcpy(out, op->data, n);
    return n;
}
int64_t pc_ipc_read(channel *c, uint8_t *bytes, size_t cap) { return transfer(c, &c->rx, bytes, NULL, cap); }
int64_t pc_ipc_write(channel *c, const uint8_t *bytes, size_t size) { return transfer(c, &c->tx, NULL, bytes, size); }
void pc_ipc_wait(local_listener *l, const uint8_t *p, size_t n, int32_t ms) {
    HANDLE handles[33];
    if (!l->pending) return;
    DWORD count = 0;
    handles[count++] = l->accept.hEvent;
    while (n >= 9 && count <= 31) {
        channel *c;
        memcpy(&c, p, sizeof(c));
        if (c->rx.pending) handles[count++] = c->rx.io.hEvent;
        if (c->tx.pending) handles[count++] = c->tx.io.hEvent;
        p += 9;
        n -= 9;
    }
    WaitForMultipleObjects(count, handles, FALSE, (DWORD)ms);
}
