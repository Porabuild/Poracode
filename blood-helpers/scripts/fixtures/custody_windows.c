// Compile only into a disposable fixture. Use real job and pipe handles,
// with a deterministic process-time failure for the negative proof paths.
#include "../../execd/win.h"
#include <stdio.h>
#include "../../execd/socket_windows.c"
#include "../../execd/argv_windows.c"

static int missing_time;
static uint64_t test_creation(HANDLE h) { return missing_time ? 0 : pc_creation(h); }
#define pc_creation test_creation
#include "../../execd/jobs_windows.c"
static int missing_capture, delayed;
static int test_complete(pc_job *s) {
    if (missing_capture) return -1;
    int state = pc_all_ended(s);
    if (delayed && state == 1) { delayed = 0; return 0; }
    return state;
}
#define pc_all_ended test_complete
#include "../../execd/child_windows.c"
#undef pc_all_ended
#undef pc_creation

#define CHECK(test) do { if (!(test)) { fprintf(stderr, "custody fixture line %d failed (%lu)\n", \
    __LINE__, GetLastError()); return 1; } } while (0)

static int listener(void) {
    char name[128];
    snprintf(name, sizeof(name), "\\\\.\\pipe\\bh-accept-%lu", GetCurrentProcessId());
    local_listener *l = (local_listener *)(intptr_t)pc_ipc_listen(name);
    CHECK(l);
    HANDLE peers[2];
    channel *channels[2];
    for (int i = 0; i < 2; ++i) {
        peers[i] = CreateFileW(l->path, GENERIC_READ | GENERIC_WRITE, 0, NULL, OPEN_EXISTING, 0, NULL);
        CHECK(peers[i] != INVALID_HANDLE_VALUE);
        CHECK(WaitForSingleObject(l->accept.hEvent, 3000) == WAIT_OBJECT_0);
        int64_t accepted = pc_ipc_accept(l);
        CHECK(accepted > 0);
        channels[i] = (channel *)(intptr_t)accepted;
        if (i == 0) {
            CHECK(l->pending && CancelIoEx(l->next, &l->accept));
            CHECK(WaitForSingleObject(l->accept.hEvent, 3000) == WAIT_OBJECT_0);
            CHECK(pc_ipc_accept(l) == 0 && l->pending);
        }
    }
    for (int i = 0; i < 2; ++i) {
        pc_ipc_close(channels[i]);
        CloseHandle(peers[i]);
    }
    pc_ipc_stop(l);
    return 0;
}

static int proof(void) {
    char name[128];
    snprintf(name, sizeof(name), "Local\\bh-absent-%lu", GetCurrentProcessId());
    CHECK(pc_all_ended(NULL) == -1);
    missing_time = 1;
    CHECK(!pc_ex_reconcile(name, GetCurrentProcessId(), 1));
    missing_time = 0;
    HANDLE job = CreateJobObjectW(NULL, NULL);
    CHECK(job);
    JOBOBJECT_EXTENDED_LIMIT_INFORMATION limits = {0};
    limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
    CHECK(SetInformationJobObject(job, JobObjectExtendedLimitInformation, &limits, sizeof(limits)));
    pc_job *tracker = pc_capture(job);
    CHECK(tracker);
    // Create only a second instance of this test program.
    wchar_t file[32768], cmd[] = L"fixture child";
    DWORD length = GetModuleFileNameW(NULL, file, 32768);
    CHECK(length && length < 32768);
    STARTUPINFOW si = {0};
    si.cb = sizeof(si);
    PROCESS_INFORMATION pi = {0};
    CHECK(CreateProcessW(file, cmd, NULL, NULL, FALSE, CREATE_SUSPENDED | CREATE_NO_WINDOW,
                         NULL, NULL, &si, &pi));
    if (!AssignProcessToJobObject(job, pi.hProcess)) {
        TerminateProcess(pi.hProcess, 1);
        WaitForSingleObject(pi.hProcess, 3000);
        return 2;
    }
    record(tracker, pi.dwProcessId);
    pc_capture_root(tracker, pi.dwProcessId, pi.hProcess);
    CHECK(pc_all_ended(tracker) == 0);
    CHECK(ResumeThread(pi.hThread) != (DWORD)-1);
    CHECK(WaitForSingleObject(pi.hProcess, 3000) == WAIT_OBJECT_0);
    pc_capture_current(tracker);
    record(tracker, pi.dwProcessId);
    // A signalled process need not have left ActiveProcesses on the same
    // kernel tick. Mirror the controller's poll while the job remains live.
    ULONGLONG until = GetTickCount64() + 3000;
    int state;
    while ((state = pc_all_ended(tracker)) == 0 && GetTickCount64() < until) Sleep(1);
    if (state != 1) {
        JOBOBJECT_BASIC_ACCOUNTING_INFORMATION summary;
        CHECK(QueryInformationJobObject(job, JobObjectBasicAccountingInformation, &summary, sizeof(summary), NULL));
        fprintf(stderr, "proof=%d assigned=%lu active=%lu tracked=%lu settled=%lu\n",
            state, summary.TotalProcesses, summary.ActiveProcesses, tracker->live, tracker->settled);
    }
    CHECK(state == 1);
    pc_capture_stop(tracker);
    CHECK(!handle_count);
    CloseHandle(pi.hThread);
    CloseHandle(pi.hProcess);
    CloseHandle(job);

    // Failing to read creation evidence after CreateProcess must not publish
    // a positive retirement when the job proof is unavailable.
    char program[32768], bytes[33100];
    CHECK(WideCharToMultiByte(CP_UTF8, 0, file, -1, program, sizeof(program), NULL, NULL) > 0);
    int n = snprintf(bytes, sizeof(bytes), "%s%c.%c%s%cchild", name, 0, 0, program, 0);
    CHECK(n > 0 && (size_t)n < sizeof(bytes));
    missing_time = 1;
    for (int missing = 1; missing >= 0; --missing) {
        missing_capture = missing;
        delayed = !missing;
        int64_t result = pc_ex_spawn((const uint8_t *)bytes, (size_t)n + 1, 2, 0, 1, 80, 24, 1);
        CHECK(result > 0);
        pc_child *reservation = (pc_child *)(intptr_t)result;
        CHECK(!pc_ex_pid(reservation) && !pc_ex_start(reservation));
        until = GetTickCount64() + 3000;
        while ((state = pc_ex_empty(reservation)) == 0 && GetTickCount64() < until) Sleep(1);
        CHECK(state == (missing ? -1 : 1) && !delayed);
        pc_ex_close(reservation);
        CHECK(!handle_count);
    }
    missing_time = 0;
    CHECK(!handle_count);
    pc_child *p = calloc(1, sizeof(*p));
    CHECK(p);
    p->owners = 1;
    p->closing = CreateEventW(NULL, TRUE, FALSE, NULL);
    CHECK(p->closing && joined(p->closing) == 0);
    pc_ex_close(p);
    return 0;
}

int main(int argc, char **argv) {
    (void)argv;
    if (argc > 1) return 0;
    return listener() || proof();
}
