// Pin identities when the job reports a new member. A zero active count
// alone is not proof: every historical member must have a signalled handle.
#include "win.h"
#include <stddef.h>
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
    int terminating, capture_incomplete;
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
            if (s->terminating) s->capture_incomplete = 1;
        }
    } else if (s->live < JOB_LIMIT - 1) {
        InterlockedDecrement(&handle_count);
        if (s->terminating) s->capture_incomplete = 1;
    } else if (s->terminating) {
        s->capture_incomplete = 1;
    }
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
    if (s->thread) {
        SetThreadPriority(s->thread, THREAD_PRIORITY_TIME_CRITICAL);
        return s;
    }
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
        list.returned != list.assigned || list.returned > JOB_LIMIT) {
        EnterCriticalSection(&s->mutex);
        s->capture_incomplete = 1;
        LeaveCriticalSection(&s->mutex);
        return;
    }
    for (DWORD i = 0; i < list.returned; ++i) record(s, (DWORD)list.ids[i]);
}

// Returns 1 if exact proof, 0 if still active/exiting, -1 on error,
// -2 if ActiveProcesses == 0 and all captured handles + root are signaled
// but TotalProcesses != captured (caller may drop KILL_ON_JOB_CLOSE job handle
// and verify OpenJobObjectW == ERROR_FILE_NOT_FOUND).
int32_t pc_all_ended(pc_job *s) {
    if (!s) return -1;
    JOBOBJECT_BASIC_ACCOUNTING_INFORMATION info;
    if (!QueryInformationJobObject(s->job, JobObjectBasicAccountingInformation, &info, sizeof(info), NULL)) return -1;
    if (info.ActiveProcesses) return 0;
    EnterCriticalSection(&s->mutex);
    if (!s->root) {
        LeaveCriticalSection(&s->mutex);
        return info.TotalProcesses ? -1 : 1;
    }
    int ok = 1;
    for (DWORD i = 0; i <= s->live; ++i) {
        HANDLE process = i == s->live ? s->root : s->members[i].process;
        DWORD status = WaitForSingleObject(process, 0);
        if (status != WAIT_OBJECT_0) {
            ok = status == WAIT_TIMEOUT ? 0 : -1;
            break;
        }
    }
    if (ok == 1) {
        uint64_t captured = (uint64_t)s->settled + s->live + 1;
        if (s->capture_incomplete || captured != info.TotalProcesses) ok = -2;
    }
    LeaveCriticalSection(&s->mutex);
    return ok;
}

int32_t pc_job_absent(const wchar_t *name) {
    if (!name || !*name) return -1;
    HANDLE h = OpenJobObjectW(JOB_OBJECT_QUERY, FALSE, name);
    if (!h) return GetLastError() == ERROR_FILE_NOT_FOUND ? 1 : -1;
    CloseHandle(h);
    return 0;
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

#ifndef STATUS_INFO_LENGTH_MISMATCH
#define STATUS_INFO_LENGTH_MISMATCH ((LONG)0xC0000004L)
#endif

// Fixed NT kernel ABI layout for SYSTEM_PROCESS_INFORMATION header fields.
typedef struct {
    ULONG NextEntryOffset;
    ULONG NumberOfThreads;
    LARGE_INTEGER WorkingSetPrivateSize;
    ULONG HardFaultCount;
    ULONG NumberOfThreadsHighWatermark;
    ULONGLONG CycleTime;
    LARGE_INTEGER CreateTime;
    LARGE_INTEGER UserTime;
    LARGE_INTEGER KernelTime;
    struct { USHORT Length; USHORT MaximumLength; PWSTR Buffer; } ImageName;
    LONG BasePriority;
    HANDLE UniqueProcessId;
} pc_sys_proc_info;
typedef struct { char pad; pc_sys_proc_info info; } pc_sys_proc_align;

// Fallback when OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION) fails with
// ERROR_ACCESS_DENIED (e.g., PID reused by a protected/elevated process).
// Returns 1 if PID found (*out_ticks populated), 0 if PID absent, -1 on error.
static int pc_query_pid_creation_nt(DWORD pid, uint64_t *out_ticks) {
    typedef LONG (WINAPI *query_fn)(ULONG, PVOID, ULONG, PULONG);
    query_fn query = (query_fn)(void *)GetProcAddress(GetModuleHandleW(L"ntdll.dll"), "NtQuerySystemInformation");
    if (!query) return -1;
    ULONG size = 65536;
    for (int attempt = 0; attempt < 12; ++attempt) {
        uint8_t *buf = calloc(1, size);
        if (!buf) return -1;
        ULONG needed = 0;
        LONG st = query(5 /* SystemProcessInformation */, buf, size, &needed);
        if (st == STATUS_INFO_LENGTH_MISMATCH) {
            free(buf);
            ULONG grown = needed > size ? needed + 65536 : size * 2;
            if (grown <= size || grown > 64U * 1024U * 1024U) return -1;
            size = grown;
            continue;
        }
        if (st < 0) { free(buf); return -1; }
        size_t written = (size_t)needed < (size_t)size ? (size_t)needed : (size_t)size;
        size_t offset = 0;
        int found = 0;
        while (offset + sizeof(pc_sys_proc_info) <= written) {
            if (offset % offsetof(pc_sys_proc_align, info) != 0) { free(buf); return -1; }
            const pc_sys_proc_info *info = (const pc_sys_proc_info *)(buf + offset);
            if ((DWORD)(uintptr_t)info->UniqueProcessId == pid) {
                if (info->CreateTime.QuadPart <= 0) { free(buf); return -1; }
                *out_ticks = (uint64_t)info->CreateTime.QuadPart;
                found = 1;
                break;
            }
            if (!info->NextEntryOffset) break;
            if (info->NextEntryOffset > written - offset) { free(buf); return -1; }
            offset += info->NextEntryOffset;
        }
        free(buf);
        return found;
    }
    return -1;
}

static int pc_query_job_pids(HANDLE object, DWORD **out_pids, DWORD *out_count) {
    int retries = 3;
    size_t cap = 64;
    for (;;) {
        size_t bytes = offsetof(JOBOBJECT_BASIC_PROCESS_ID_LIST, ProcessIdList) + cap * sizeof(ULONG_PTR);
        JOBOBJECT_BASIC_PROCESS_ID_LIST *list = malloc(bytes);
        if (!list) return 0;
        if (!QueryInformationJobObject(object, JobObjectBasicProcessIdList, list, (DWORD)bytes, NULL)) {
            DWORD err = GetLastError();
            free(list);
            if (err != ERROR_MORE_DATA || cap >= 65536) return 0;
            cap *= 2;
            continue;
        }
        DWORD assigned = list->NumberOfAssignedProcesses;
        DWORD returned = list->NumberOfProcessIdsInList;
        if (returned > assigned || assigned > cap) { free(list); return 0; }
        if (returned < assigned) {
            free(list);
            if (retries-- <= 0) return 0;
            Sleep(5);
            continue;
        }
        DWORD *pids = returned ? malloc(returned * sizeof(DWORD)) : NULL;
        if (returned && !pids) { free(list); return 0; }
        for (DWORD i = 0; i < returned; ++i) pids[i] = (DWORD)list->ProcessIdList[i];
        free(list);
        *out_pids = pids;
        *out_count = returned;
        return 1;
    }
}

// Recovery has no completion-port history. Pin current membership, terminate the
// job, wait for active members + ActiveProcesses == 0, and if TotalProcesses
// exceeds pinned members due to historic exited children, close our job handle
// and prove kernel absence (OpenJobObjectW == ERROR_FILE_NOT_FOUND) + root exit.
int32_t pc_ex_reconcile(const char *job, uint32_t pid, uint64_t ticks, uint32_t wait_ms) {
    wchar_t *name = pc_wide(job);
    if (!name) return 0;
    HANDLE root = NULL, foreign = NULL, object = NULL;
    HANDLE *retained = NULL;
    DWORD *job_pids = NULL;
    DWORD used = 0, job_pid_count = 0;
    int ok = 0, live = 0, reused = 0, root_in_job = 0;
    if (pid) {
        HANDLE q = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, pid);
        if (!q) {
            DWORD err = GetLastError();
            if (err == ERROR_ACCESS_DENIED) {
                uint64_t nt_created = 0;
                int nt_res = pc_query_pid_creation_nt(pid, &nt_created);
                if (nt_res < 0) goto done;
                if (nt_res == 1) {
                    if (!ticks || !nt_created || nt_created == ticks) goto done;
                    reused = 1;
                }
            } else if (err != ERROR_INVALID_PARAMETER) {
                goto done;
            }
        } else {
            uint64_t created = pc_creation(q);
            if (!created) { CloseHandle(q); goto done; }
            if (ticks && created != ticks) {
                foreign = q;
                reused = 1;
            } else if (!ticks) {
                CloseHandle(q);
                goto done;
            } else {
                CloseHandle(q);
                root = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | SYNCHRONIZE, FALSE, pid);
                if (!root) {
                    if (GetLastError() != ERROR_INVALID_PARAMETER) goto done;
                } else {
                    uint64_t verify = pc_creation(root);
                    if (!verify) goto done;
                    if (verify != ticks) {
                        foreign = root;
                        root = NULL;
                        reused = 1;
                    } else {
                        DWORD status = WaitForSingleObject(root, 0);
                        if (status != WAIT_OBJECT_0 && status != WAIT_TIMEOUT) goto done;
                        live = status == WAIT_TIMEOUT;
                    }
                }
            }
        }
    }
    object = OpenJobObjectW(JOB_OBJECT_QUERY | JOB_OBJECT_TERMINATE, FALSE, name);
    if (!object) {
        if (GetLastError() != ERROR_FILE_NOT_FOUND || !pid || !ticks) goto done;
        if (reused || !live) { ok = 1; goto done; }
        DWORD root_wait = wait_ms < 1000 ? wait_ms : 1000;
        ok = root && WaitForSingleObject(root, root_wait) == WAIT_OBJECT_0;
        goto done;
    }
    if (!wait_ms) goto done;
    // If reused == true, verify the foreign process is NOT inside our named job
    // before terminating the job (contradictory claim -> fail closed).
    if (reused && foreign) {
        BOOL inside = FALSE;
        if (!IsProcessInJob(foreign, object, &inside) || inside) goto done;
    }
    if (!reused && root) {
        BOOL inside = FALSE;
        if (!IsProcessInJob(root, object, &inside)) goto done;
        if (inside) root_in_job = 1;
        else if (live) goto done;
    }
    int capture_incomplete = 0;
    if (!pc_query_job_pids(object, &job_pids, &job_pid_count)) {
        if (reused && !foreign) goto done;
        capture_incomplete = 1;
        job_pids = NULL;
        job_pid_count = 0;
    }
    if (reused) {
        for (DWORD i = 0; i < job_pid_count; ++i) {
            if (job_pids[i] == pid) goto done;
        }
    }
    size_t max_handles = (size_t)job_pid_count + (root_in_job ? 1 : 0);
    if (max_handles) {
        retained = calloc(max_handles, sizeof(HANDLE));
        if (!retained) goto done;
    }
    if (root_in_job) {
        HANDLE dup = NULL;
        if (!DuplicateHandle(GetCurrentProcess(), root, GetCurrentProcess(), &dup, 0, FALSE, DUPLICATE_SAME_ACCESS)) goto done;
        retained[used++] = dup;
    }
    for (DWORD i = 0; i < job_pid_count; ++i) {
        if (root_in_job && job_pids[i] == pid) continue;
        HANDLE h = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | SYNCHRONIZE, FALSE, job_pids[i]);
        BOOL member = FALSE;
        if (!h || !IsProcessInJob(h, object, &member) || !member) {
            pc_close_handle(&h);
            // A short-lived child can exit or be reused between querying job
            // PIDs and OpenProcess. Keep terminating and prove kernel absence.
            capture_incomplete = 1;
            continue;
        }
        retained[used++] = h;
    }
    if (!TerminateJobObject(object, 1)) goto done;
    ULONGLONG deadline = GetTickCount64() + (ULONGLONG)wait_ms;
    for (DWORD i = 0; i < used; ++i) {
        ULONGLONG now = GetTickCount64();
        DWORD remaining = now < deadline ? (DWORD)(deadline - now) : 0;
        if (WaitForSingleObject(retained[i], remaining) != WAIT_OBJECT_0) goto done;
    }
    JOBOBJECT_BASIC_ACCOUNTING_INFORMATION info;
    for (;;) {
        if (!QueryInformationJobObject(object, JobObjectBasicAccountingInformation, &info, sizeof(info), NULL)) goto done;
        if (!info.ActiveProcesses) break;
        if (GetTickCount64() >= deadline) goto done;
        Sleep(5);
    }
    if (!capture_incomplete && info.TotalProcesses == used) {
        ok = 1;
        goto done;
    }
    // Historic exited children made TotalProcesses > used while ActiveProcesses == 0.
    // Drop our KILL_ON_JOB_CLOSE handle and prove kernel absence of the named job.
    pc_close_handle(&object);
    for (;;) {
        int32_t absent = pc_job_absent(name);
        if (absent < 0) goto done;
        if (absent == 1) break;
        if (GetTickCount64() >= deadline) goto done;
        Sleep(5);
    }
    if (reused || !root) {
        ok = 1;
    } else {
        ULONGLONG now = GetTickCount64();
        DWORD remaining = now < deadline ? (DWORD)(deadline - now) : 0;
        ok = WaitForSingleObject(root, remaining) == WAIT_OBJECT_0;
    }
done:
    for (DWORD i = 0; i < used; ++i) CloseHandle(retained[i]);
    free(retained);
    free(job_pids);
    pc_close_handle(&object);
    pc_close_handle(&foreign);
    pc_close_handle(&root);
    free(name);
    return ok;
}
