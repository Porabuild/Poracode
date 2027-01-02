#include "win.h"
#include "child.h"

wchar_t *pc_command(pc_launch *a);
wchar_t *pc_environment(pc_launch *a);

typedef struct {
    DWORD pid;
    int cleanup_failed;
    HANDLE job, process, thread, input, output, errors, closing;
    HANDLE writer, write_ready;
    pc_job *capture;
    HPCON console;
    wchar_t *job_name;
    ULONGLONG job_drop_at;
    uint64_t ticks;
    volatile LONG owners, stopping, busy, broken;
    DWORD size;
    uint8_t bytes[16384];
} pc_child;

void pc_ex_init(void) { SetConsoleCtrlHandler(NULL, FALSE); }

void pc_ex_close_bootstrap(void) {
    HANDLE old = GetStdHandle(STD_INPUT_HANDLE);
    if (SetStdHandle(STD_INPUT_HANDLE, NULL)) pc_close_handle(&old);
}

// The writer shares only its pipe, event and bounded buffer with the owner.
// Its reference survives a failed retirement, so emergency cleanup cannot
// free the backing storage under a blocked synchronous WriteFile.
static void release_child(pc_child *p) {
    if (InterlockedDecrement(&p->owners) != 0) return;
    free(p->job_name);
    pc_close_handle(&p->write_ready);
    pc_close_handle(&p->input);
    SecureZeroMemory(p, sizeof(*p));
    free(p);
}

// A blocked anonymous pipe never blocks the authority loop. At most one
// bounded write is in the kernel for this child. The rest stays in Blood.
static DWORD WINAPI write_input(void *arg) {
    pc_child *p = arg;
    while (WaitForSingleObject(p->write_ready, INFINITE) == WAIT_OBJECT_0) {
        if (InterlockedCompareExchange(&p->stopping, 0, 0)) break;
        DWORD at = 0;
        while (at < p->size && !InterlockedCompareExchange(&p->stopping, 0, 0)) {
            DWORD sent;
            if (!WriteFile(p->input, p->bytes + at, p->size - at, &sent, NULL) || !sent) {
                InterlockedExchange(&p->broken, 1);
                break;
            }
            at += sent;
        }
        SecureZeroMemory(p->bytes, p->size);
        InterlockedExchange(&p->busy, 0);
    }
    release_child(p);
    return 0;
}

static DWORD WINAPI shutdown_console(void *arg) {
    ClosePseudoConsole((HPCON)arg);
    return 0;
}

int32_t pc_ex_start(pc_child *p) {
    if (!p->pid || !p->thread || ResumeThread(p->thread) == (DWORD)-1) return 0;
    pc_close_handle(&p->thread);
    return 1;
}

void pc_ex_signal(pc_child *p, int32_t number) {
    (void)number;
    if (p && p->job) {
        pc_capture_current(p->capture);
        TerminateJobObject(p->job, 1);
    }
}

static void stop_writer(pc_child *p) {
    if (!p->writer) return;
    InterlockedExchange(&p->stopping, 1);
    SetEvent(p->write_ready);
    CancelSynchronousIo(p->writer);
}

static int close_console(pc_child *p) {
    if (!p->console) return 1;
    // The closer owns only HPCON. Never give it a pointer to the child.
    p->closing = CreateThread(NULL, 65536, shutdown_console, p->console, 0, NULL);
    if (!p->closing) return 0;
    p->console = NULL;
    return 1;
}

int32_t pc_ex_reap(pc_child *p) {
    if (WaitForSingleObject(p->process, 0) != WAIT_OBJECT_0) return 0;
    stop_writer(p);
    return close_console(p);
}

static int joined(HANDLE worker) {
    if (!worker) return 1;
    DWORD status = WaitForSingleObject(worker, 0);
    return status == WAIT_OBJECT_0 ? 1 : status == WAIT_TIMEOUT ? 0 : -1;
}

void pc_ex_close(pc_child *p) {
    if (!p) return;
    if (p->job && p->process) pc_ex_signal(p, 9);
    stop_writer(p);
    pc_close_handle(&p->writer);
    pc_close_handle(&p->output);
    pc_close_handle(&p->errors);
    if (!close_console(p)) ClosePseudoConsole(p->console);
    // Normal proof requires a joined closer and writer in pc_ex_empty.
    // On emergency cleanup the independent workers can finish after release.
    pc_close_handle(&p->closing);
    pc_capture_stop(p->capture);
    pc_close_handle(&p->thread);
    pc_close_handle(&p->process);
    pc_close_handle(&p->job);
    release_child(p);
}

// A failed, reserved launch still owns a job. Leave it on the controller
// until its handles signal AND job accounting catches up. A zero PID marks
// an unstartable reservation, never a process that can be resumed.
static void cancel_launch(pc_child *p) {
    pc_capture_current(p->capture);
    p->pid = 0;
    p->cleanup_failed = !TerminateJobObject(p->job, 1);
    stop_writer(p);
    pc_close_handle(&p->output);
    pc_close_handle(&p->errors);
    if (!close_console(p)) p->cleanup_failed = 1;
}

int64_t pc_ex_spawn(const uint8_t *bytes, size_t size, uint64_t argc, uint64_t envc,
                    uint8_t mode, uint16_t cols, uint16_t rows, uint8_t gated) {
    pc_launch a;
    if (!pc_arguments(&a, bytes, size, argc, envc)) return 0;
    wchar_t *job = pc_wide(a.job), *cwd = pc_wide(a.cwd);
    wchar_t *cmd = pc_command(&a), *env = pc_environment(&a);
    free(a.argv);
    pc_child *p = calloc(1, sizeof(*p));
    if (p) p->owners = 1;
    HANDLE in = NULL, out = NULL, err = NULL;
    LPPROC_THREAD_ATTRIBUTE_LIST attrs = NULL;
    BOOL initialized = FALSE;
    DWORD flags = EXTENDED_STARTUPINFO_PRESENT | CREATE_UNICODE_ENVIRONMENT | CREATE_SUSPENDED;
    STARTUPINFOEXW si = {0};
    si.StartupInfo.cb = sizeof(si);
    si.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
    int success = 0, reserved = 0;
    if (!p || !job || !cwd || !cmd || !env || !*job) goto done;
    p->job_name = job;
    job = NULL;
    SetLastError(ERROR_SUCCESS);
    p->job = CreateJobObjectW(NULL, p->job_name);
    // Never set limits on, resume, or terminate a job that we did not create.
    if (!p->job || GetLastError() == ERROR_ALREADY_EXISTS) goto done;
    reserved = 1;
    p->capture = pc_capture(p->job);
    if (!p->capture) goto done;
    JOBOBJECT_EXTENDED_LIMIT_INFORMATION limits = {0};
    limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
    if (!SetInformationJobObject(p->job, JobObjectExtendedLimitInformation, &limits, sizeof(limits))) goto done;
    if (!CreatePipe(&in, &p->input, NULL, 0) || !CreatePipe(&p->output, &out, NULL, 0)) goto done;
    SIZE_T length = 0;
    InitializeProcThreadAttributeList(NULL, 2, 0, &length);
    if (!length || !(attrs = malloc(length)) || !InitializeProcThreadAttributeList(attrs, 2, 0, &length)) goto done;
    initialized = TRUE;
    si.lpAttributeList = attrs;
    if (!UpdateProcThreadAttribute(attrs, 0, PROC_THREAD_ATTRIBUTE_JOB_LIST, &p->job, sizeof(HANDLE), NULL, NULL)) goto done;
    HANDLE handles[3] = {in, out, NULL};
    if (!mode) {
        COORD dimensions = {(SHORT)cols, (SHORT)rows};
        if (FAILED(CreatePseudoConsole(dimensions, in, out, 0, &p->console))) goto done;
        pc_close_handle(&in);
        pc_close_handle(&out);
        if (!UpdateProcThreadAttribute(attrs, 0, PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE,
                                       p->console, sizeof(HPCON), NULL, NULL)) goto done;
    } else {
        flags |= CREATE_NO_WINDOW;
        si.StartupInfo.dwFlags |= STARTF_USESHOWWINDOW;
        si.StartupInfo.wShowWindow = SW_HIDE;
        if (mode == 3) {
            if (!CreatePipe(&p->errors, &err, NULL, 0)) goto done;
        } else if (mode != 2) {
            err = CreateFileW(L"NUL", GENERIC_WRITE, FILE_SHARE_READ | FILE_SHARE_WRITE, NULL,
                              OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, NULL);
            if (err == INVALID_HANDLE_VALUE) goto done;
        }
        handles[2] = mode == 2 ? out : err;
        si.StartupInfo.hStdInput = in;
        si.StartupInfo.hStdOutput = out;
        si.StartupInfo.hStdError = handles[2];
        size_t count = mode == 2 ? 2 : 3;
        for (size_t i = 0; i < count; ++i) {
            if (!SetHandleInformation(handles[i], HANDLE_FLAG_INHERIT, HANDLE_FLAG_INHERIT)) goto done;
        }
        if (!UpdateProcThreadAttribute(attrs, 0, PROC_THREAD_ATTRIBUTE_HANDLE_LIST, handles,
                                       count * sizeof(HANDLE), NULL, NULL)) goto done;
    }
    PROCESS_INFORMATION process = {0};
    if (!CreateProcessW(NULL, cmd, NULL, NULL, mode != 0, flags, env, cwd, &si.StartupInfo, &process)) goto done;
    p->process = process.hProcess;
    p->pid = process.dwProcessId;
    p->thread = process.hThread;
    pc_capture_root(p->capture, p->pid, p->process);
    if (!(p->ticks = pc_creation(p->process))) goto done;
    p->write_ready = CreateEventW(NULL, FALSE, FALSE, NULL);
    if (!p->write_ready) goto done;
    InterlockedIncrement(&p->owners);
    p->writer = CreateThread(NULL, 65536, write_input, p, 0, NULL);
    if (!p->writer) { release_child(p); goto done; }
    if (!gated && !pc_ex_start(p)) goto done;
    success = 1;
done:
    if (initialized) DeleteProcThreadAttributeList(attrs);
    free(attrs);
    free(job);
    free(cmd);
    free(cwd);
    free(env);
    pc_close_handle(&in);
    pc_close_handle(&out);
    pc_close_handle(&err);
    if (!success) {
        if (!reserved || !gated) { pc_ex_close(p); return 0; }
        cancel_launch(p);
    }
    return (int64_t)(intptr_t)p;
}

uint32_t pc_ex_pid(const pc_child *p) { return p->pid; }
uint64_t pc_ex_ticks(const pc_child *p) { return p->ticks; }

int64_t pc_ex_read(pc_child *p, uint8_t errors, uint8_t *data, size_t size) {
    HANDLE pipe = errors ? p->errors : p->output;
    if (!pipe) return 0;
    DWORD n = 0;
    if (!PeekNamedPipe(pipe, NULL, 0, NULL, &n, NULL)) {
        DWORD code = GetLastError();
        return code == ERROR_BROKEN_PIPE || code == ERROR_PIPE_NOT_CONNECTED ? 0 : -1;
    }
    if (!n || !size) return -2;
    if (n > size) n = (DWORD)size;
    return ReadFile(pipe, data, n, &n, NULL) ? (int64_t)n : -1;
}

int64_t pc_ex_write(pc_child *p, const uint8_t *data, size_t size) {
    if (InterlockedCompareExchange(&p->broken, 0, 0)) return -1;
    if (!size || InterlockedCompareExchange(&p->busy, 1, 0)) return 0;
    if (size > sizeof(p->bytes)) size = sizeof(p->bytes);
    memcpy(p->bytes, data, size);
    p->size = (DWORD)size;
    if (!SetEvent(p->write_ready)) return -1;
    return (int64_t)size;
}

int32_t pc_ex_resize(pc_child *p, uint16_t cols, uint16_t rows) {
    COORD size = {(SHORT)cols, (SHORT)rows};
    return p->console && SUCCEEDED(ResizePseudoConsole(p->console, size));
}

int64_t pc_ex_exited(pc_child *p) {
    DWORD code;
    DWORD status = WaitForSingleObject(p->process, 0);
    if (status == WAIT_TIMEOUT) return -1;
    if (status != WAIT_OBJECT_0 || !GetExitCodeProcess(p->process, &code)) return -2;
    return code;
}

int32_t pc_ex_empty(pc_child *p) {
    if (p->cleanup_failed) return -1;
    int root = joined(p->process);
    if (root != 1) return root;
    if (p->console) return -1;
    int writer = joined(p->writer);
    if (!writer) stop_writer(p);
    if (writer != 1) return writer;
    int closer = joined(p->closing);
    if (closer != 1) return closer;
    if (!p->job) {
        if (!p->job_drop_at) return -1;
        int32_t absent = pc_job_absent(p->job_name);
        if (absent == 1) return joined(p->process) == 1 ? 1 : -1;
        if (absent < 0 || GetTickCount64() >= p->job_drop_at + 5000) return -1;
        return 0;
    }
    int32_t ended = pc_all_ended(p->capture);
    if (ended != -2) return ended;
    // ActiveProcesses == 0 and all captured handles + root are signaled, only
    // TotalProcesses mismatched due to an uncaptured transient child. Drop our
    // KILL_ON_JOB_CLOSE handle and prove kernel absence of the named job.
    pc_capture_stop(p->capture);
    p->capture = NULL;
    pc_close_handle(&p->job);
    p->job_drop_at = GetTickCount64();
    if (!p->job_drop_at) p->job_drop_at = 1;
    int32_t absent = pc_job_absent(p->job_name);
    if (absent == 1) return joined(p->process) == 1 ? 1 : -1;
    return absent < 0 ? -1 : 0;
}

void pc_ex_wait(pc_child *p, int32_t input, int32_t writing, int32_t timeout) {
    (void)p; (void)input; (void)writing;
    Sleep(timeout > 1 ? 1 : (DWORD)timeout);
}

int32_t pc_ex_stop(pc_child *p, int32_t number) {
    (void)number;
    if (!p->job) return p->job_drop_at != 0;
    pc_capture_current(p->capture);
    return TerminateJobObject(p->job, 1) != 0;
}
