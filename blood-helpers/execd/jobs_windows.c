// Pin identities when the job reports a new member. A zero active count
// alone is not proof: every historical member must have a signalled handle.
#include "win.h"
#define JOB_LIMIT 256
#define GLOBAL_LIMIT 1024
static volatile LONG handle_count;
typedef struct { DWORD pid; HANDLE process; } member;
struct pc_job {
    HANDLE job, port, thread;
    CRITICAL_SECTION mutex;
    // The launcher owns this handle until after pc_capture_stop. Counting it
    // separately prevents a late completion packet from settling it twice.
    HANDLE root;
    DWORD root_pid, live, settled;
    int terminating;
    member members[JOB_LIMIT];
};

static void settle(pc_job *s) {
    if (!s->root || s->terminating) return;
    for (DWORD i = 0; i < s->live;) {
        if (WaitForSingleObject(s->members[i].process, 0) != WAIT_OBJECT_0) { ++i; continue; }
        pc_close_handle(&s->members[i].process);
        InterlockedDecrement(&handle_count);
        ++s->settled;
        s->members[i] = s->members[--s->live];
    }
}

static void record(pc_job *s, DWORD pid) {
    if (!pid) return;
    EnterCriticalSection(&s->mutex);
    if (pid == s->root_pid) { LeaveCriticalSection(&s->mutex); return; }
    for (DWORD n = 0; n < s->live; ++n) {
        if (s->members[n].pid == pid) { LeaveCriticalSection(&s->mutex); return; }
    }
    settle(s);
    if (s->live < JOB_LIMIT - 1 && InterlockedIncrement(&handle_count) <= GLOBAL_LIMIT) {
        HANDLE process = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | SYNCHRONIZE, FALSE, pid);
        BOOL inside = FALSE;
        if (process && IsProcessInJob(process, s->job, &inside) && inside) {
            s->members[s->live++] = (member){pid, process};
        } else {
            pc_close_handle(&process);
            InterlockedDecrement(&handle_count);
        }
    } else if (s->live < JOB_LIMIT - 1) InterlockedDecrement(&handle_count);
    LeaveCriticalSection(&s->mutex);
}

static DWORD WINAPI capture_loop(void *arg) {
    pc_job *s = arg;
    for (;;) {
        DWORD code;
        ULONG_PTR key;
        OVERLAPPED *detail;
        if (!GetQueuedCompletionStatus(s->port, &code, &key, &detail, INFINITE) || !key) break;
        if (code == JOB_OBJECT_MSG_NEW_PROCESS) record(s, (DWORD)(uintptr_t)detail);
    }
    return 0;
}

pc_job *pc_capture(HANDLE job) {
    pc_job *s = calloc(1, sizeof(*s));
    if (!s) return NULL;
    InitializeCriticalSection(&s->mutex);
    s->job = job;
    s->port = CreateIoCompletionPort(INVALID_HANDLE_VALUE, NULL, 0, 1);
    JOBOBJECT_ASSOCIATE_COMPLETION_PORT port = {s, s->port};
    if (!s->port || !SetInformationJobObject(job, JobObjectAssociateCompletionPortInformation, &port, sizeof(port))) goto fail;
    s->thread = CreateThread(NULL, 65536, capture_loop, s, 0, NULL);
    if (s->thread) return s;
fail:
    pc_capture_stop(s);
    return NULL;
}

void pc_capture_root(pc_job *s, DWORD pid, HANDLE process) {
    EnterCriticalSection(&s->mutex);
    s->root_pid = pid;
    s->root = process;
    // JOB_OBJECT_MSG_NEW_PROCESS may arrive before CreateProcessW returns.
    for (DWORD i = 0; i < s->live; ++i) {
        if (s->members[i].pid != pid) continue;
        pc_close_handle(&s->members[i].process);
        InterlockedDecrement(&handle_count);
        s->members[i] = s->members[--s->live];
        break;
    }
    LeaveCriticalSection(&s->mutex);
}

void pc_capture_current(pc_job *s) {
    if (!s) return;
    EnterCriticalSection(&s->mutex);
    s->terminating = 1;
    LeaveCriticalSection(&s->mutex);
    struct { DWORD assigned, returned; ULONG_PTR ids[JOB_LIMIT]; } list;
    if (!QueryInformationJobObject(s->job, JobObjectBasicProcessIdList, &list, sizeof(list), NULL) ||
        list.returned != list.assigned || list.returned > JOB_LIMIT) return;
    for (DWORD i = 0; i < list.returned; ++i) record(s, (DWORD)list.ids[i]);
}

int32_t pc_all_ended(pc_job *s) {
    if (!s) return -1;
    JOBOBJECT_BASIC_ACCOUNTING_INFORMATION info;
    if (!QueryInformationJobObject(s->job, JobObjectBasicAccountingInformation, &info, sizeof(info), NULL)) return -1;
    if (info.ActiveProcesses) return 0;
    EnterCriticalSection(&s->mutex);
    uint64_t captured = (uint64_t)s->settled + s->live + (s->root ? 1 : 0);
    int ok = captured == info.TotalProcesses ? 1 : -1;
    for (DWORD i = 0; ok == 1 && i <= s->live; ++i) {
        HANDLE process = i == s->live ? s->root : s->members[i].process;
        if (!process) { if (info.TotalProcesses) ok = -1; break; }
        DWORD status = WaitForSingleObject(process, 0);
        if (status != WAIT_OBJECT_0) ok = status == WAIT_TIMEOUT ? 0 : -1;
    }
    LeaveCriticalSection(&s->mutex);
    return ok;
}

void pc_capture_stop(pc_job *s) {
    if (!s) return;
    if (s->thread) {
        if (!PostQueuedCompletionStatus(s->port, 0, 0, NULL)) pc_close_handle(&s->port);
        WaitForSingleObject(s->thread, INFINITE);
        pc_close_handle(&s->thread);
    }
    pc_close_handle(&s->port);
    for (DWORD i = 0; i < s->live; ++i) {
        pc_close_handle(&s->members[i].process);
        InterlockedDecrement(&handle_count);
    }
    DeleteCriticalSection(&s->mutex);
    free(s);
}

// Recovery has no completion-port history. Pin the current membership and
// compare to job accounting. Any earlier, uncaptured member vetoes proof.
int32_t pc_ex_reconcile(const char *job, uint32_t pid, uint64_t ticks) {
    wchar_t *name = pc_wide(job);
    if (!name) return 0;
    HANDLE root = NULL, object = NULL;
    HANDLE retained[JOB_LIMIT];
    DWORD used = 0;
    int ok = 0, live = 0;
    if (pid) {
        root = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | SYNCHRONIZE, FALSE, pid);
        if (!root && GetLastError() != ERROR_INVALID_PARAMETER) goto done;
        if (root) {
            DWORD status = WaitForSingleObject(root, 0);
            if (status != WAIT_OBJECT_0 && status != WAIT_TIMEOUT) goto done;
            live = status == WAIT_TIMEOUT;
        }
    }
    object = OpenJobObjectW(JOB_OBJECT_QUERY | JOB_OBJECT_TERMINATE, FALSE, name);
    if (!object) {
        if (GetLastError() != ERROR_FILE_NOT_FOUND || !pid || !ticks) goto done;
        if (!live) { ok = 1; goto done; }
        uint64_t created = pc_creation(root);
        if (!created) goto done;
        ok = created != ticks || WaitForSingleObject(root, 1000) == WAIT_OBJECT_0;
        goto done;
    }
    if (live) {
        BOOL inside = FALSE;
        if (!ticks || pc_creation(root) != ticks || !IsProcessInJob(root, object, &inside) || !inside) goto done;
    }
    struct { DWORD assigned, returned; ULONG_PTR ids[JOB_LIMIT]; } list;
    if (!QueryInformationJobObject(object, JobObjectBasicProcessIdList, &list, sizeof(list), NULL) ||
        list.assigned != list.returned || list.returned > JOB_LIMIT) goto done;
    while (used < list.returned) {
        HANDLE h = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | SYNCHRONIZE, FALSE, (DWORD)list.ids[used]);
        BOOL member = FALSE;
        if (!h || !IsProcessInJob(h, object, &member) || !member) {
            pc_close_handle(&h);
            goto done;
        }
        retained[used++] = h;
    }
    if (!TerminateJobObject(object, 1)) goto done;
    ULONGLONG deadline = GetTickCount64() + 5000;
    for (DWORD i = 0; i < used; ++i) {
        ULONGLONG now = GetTickCount64();
        DWORD remaining = now < deadline ? (DWORD)(deadline - now) : 0;
        if (WaitForSingleObject(retained[i], remaining) != WAIT_OBJECT_0) goto done;
    }
    JOBOBJECT_BASIC_ACCOUNTING_INFORMATION info;
    if (!QueryInformationJobObject(object, JobObjectBasicAccountingInformation, &info, sizeof(info), NULL)) goto done;
    ok = info.TotalProcesses == used && !info.ActiveProcesses;
done:
    for (DWORD i = 0; i < used; ++i) CloseHandle(retained[i]);
    pc_close_handle(&object);
    pc_close_handle(&root);
    free(name);
    return ok;
}
