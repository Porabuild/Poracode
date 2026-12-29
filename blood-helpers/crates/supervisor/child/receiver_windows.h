// UPSTREAM(blood/io-child-readiness): synchronous anonymous pipes do not
// expose a waitable data-ready event. Arm one read only when the owner
// wants a wakeup. A completed block remains private until fully consumed.
#ifndef PC_SUP_RECEIVER_WINDOWS_H
#define PC_SUP_RECEIVER_WINDOWS_H

enum { CHILD_OUTPUT, CHILD_ERRORS, HOST_INPUT, RECEIVERS };

typedef struct {
    HANDLE source, requested, ready, thread;
    volatile LONG owners, stopping;
    // Only the owner arms and drains. The worker writes count, error
    // and data before signalling ready, then waits for the next request.
    BOOL armed, pipe;
    DWORD at, count, error;
    // Match the structured stderr reader. A smaller armed read would split
    // a single diagnostic's multibyte scalar at the 4 KiB boundary.
    uint8_t data[8192];
} pc_receiver;

static void release_receiver(pc_receiver *r) {
    if (InterlockedDecrement(&r->owners)) return;
    pc_close_handle(&r->source);
    pc_close_handle(&r->requested);
    pc_close_handle(&r->ready);
    SecureZeroMemory(r, sizeof(*r));
    HeapFree(GetProcessHeap(), 0, r);
}

static DWORD WINAPI receive_pipe(void *arg) {
    pc_receiver *r = arg;
    while (WaitForSingleObject(r->requested, INFINITE) == WAIT_OBJECT_0) {
        do {
            if (InterlockedCompareExchange(&r->stopping, 0, 0)) goto done;
            DWORD count = 0;
            BOOL ok = ReadFile(r->source, r->data, sizeof(r->data), &count, NULL);
            r->error = ok ? ERROR_SUCCESS : GetLastError();
            // Reserve ERROR_SEM_TIMEOUT for an unsignalled ready event.
            if (r->error == ERROR_SEM_TIMEOUT) r->error = ERROR_READ_FAULT;
            r->count = count;
            // A successful empty pipe write is not EOF. A closed byte
            // pipe reports ERROR_BROKEN_PIPE or ERROR_PIPE_NOT_CONNECTED.
        } while (r->pipe && !r->error && !r->count);
        SetEvent(r->ready);
    }
done:
    release_receiver(r);
    return 0;
}

static pc_receiver *open_receiver(HANDLE source) {
    DWORD error;
    pc_receiver *r = HeapAlloc(GetProcessHeap(), HEAP_ZERO_MEMORY, sizeof(*r));
    if (!r) {
        SetLastError(ERROR_NOT_ENOUGH_MEMORY);
        return NULL;
    }
    HANDLE self = GetCurrentProcess();
    r->owners = 1;
    if (!DuplicateHandle(self, source, self, &r->source, 0, FALSE, DUPLICATE_SAME_ACCESS)) goto failed;
    r->pipe = GetFileType(r->source) == FILE_TYPE_PIPE;
    r->requested = CreateEventW(NULL, FALSE, FALSE, NULL);
    if (!r->requested) goto failed;
    r->ready = CreateEventW(NULL, TRUE, FALSE, NULL);
    if (!r->ready) goto failed;
    InterlockedIncrement(&r->owners);
    r->thread = CreateThread(NULL, 65536, receive_pipe, r, STACK_SIZE_PARAM_IS_A_RESERVATION, NULL);
    if (!r->thread) {
        InterlockedDecrement(&r->owners);
        goto failed;
    }
    return r;
failed:
    error = GetLastError();
    release_receiver(r);
    SetLastError(error);
    return NULL;
}

static BOOL arm_receiver(pc_receiver **slot, HANDLE source) {
    if (!*slot) *slot = open_receiver(source);
    pc_receiver *r = *slot;
    if (!r) return FALSE;
    if (r->armed) return TRUE;
    if (!ResetEvent(r->ready)) return FALSE;
    r->at = 0;
    r->armed = SetEvent(r->requested);
    return r->armed;
}

// Signal all three before joining any. A second cancellation covers the
// race between the stop check and entry to ReadFile. In an abnormal OS
// failure an outstanding read owns its storage and duplicate handle only,
// never a pointer back into the provider or the caller's buffers.
static void stop_receivers(pc_receiver **slots) {
    HANDLE threads[RECEIVERS];
    DWORD n = 0;
    for (DWORD i = 0; i < RECEIVERS; ++i) {
        pc_receiver *r = slots[i];
        if (!r) continue;
        InterlockedExchange(&r->stopping, 1);
        SetEvent(r->requested);
        threads[n++] = r->thread;
    }
    if (!n) return;
    for (int attempt = 0; attempt < 32; ++attempt) {
        for (DWORD i = 0; i < n; ++i) CancelSynchronousIo(threads[i]);
        if (WaitForMultipleObjects(n, threads, TRUE, 2) != WAIT_TIMEOUT) break;
    }
    for (DWORD i = 0; i < RECEIVERS; ++i) {
        if (!slots[i]) continue;
        pc_close_handle(&slots[i]->thread);
        release_receiver(slots[i]);
    }
}

static int64_t read_result(DWORD error) {
    if (error == ERROR_BROKEN_PIPE || error == ERROR_PIPE_NOT_CONNECTED) return 0;
    return -(int64_t)(error ? error : ERROR_INVALID_PARAMETER);
}

static int64_t pending_bytes(pc_receiver *r, DWORD timeout) {
    DWORD status = WaitForSingleObject(r->ready, timeout);
    if (status == WAIT_TIMEOUT) return -(int64_t)ERROR_SEM_TIMEOUT;
    if (status != WAIT_OBJECT_0) return read_result(GetLastError());
    if (r->error) return read_result(r->error);
    return r->count - r->at;
}

static int64_t consume_receiver(pc_receiver *r, uint8_t *out, size_t size) {
    int64_t n = pending_bytes(r, 0);
    if (n <= 0) return n;
    DWORD take = size < (size_t)n ? (DWORD)size : (DWORD)n;
    memcpy(out, r->data + r->at, take);
    r->at += take;
    if (r->at == r->count) r->armed = FALSE;
    return take;
}

#endif
