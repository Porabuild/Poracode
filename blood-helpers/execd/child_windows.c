#include "win.h"
#include "child.h"

wchar_t *pc_command(pc_launch *a);
wchar_t *pc_environment(pc_launch *a);

typedef struct {
    DWORD pid;
    HANDLE job, process, thread, input, output, errors, closing;
    HANDLE writer, write_ready;
    pc_job *capture;
    HPCON console;
    uint64_t ticks;
    volatile LONG stopping, busy, broken;
    DWORD size;
    uint8_t bytes[16384];
} pc_child;

void pc_ex_init(void) { SetConsoleCtrlHandler(NULL, FALSE); }

void pc_ex_close_bootstrap(void) {
    HANDLE old = GetStdHandle(STD_INPUT_HANDLE);
    if (SetStdHandle(STD_INPUT_HANDLE, NULL)) pc_close_handle(&old);
}

// A blocked anonymous pipe never blocks the authority loop. At most one
// bounded write is in the kernel for this child. The rest stays in Blood.
static DWORD WINAPI write_input(void *arg) {
    pc_child *p = arg;
    while (WaitForSingleObject(p->write_ready, INFINITE) == WAIT_OBJECT_0) {
        if (InterlockedCompareExchange(&p->stopping, 0, 0)) break;
        DWORD at = 0;
        while (at < p->size) {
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
    return 0;
}

static DWORD WINAPI shutdown_console(void *arg) {
    ClosePseudoConsole((HPCON)arg);
    return 0;
}

int32_t pc_ex_start(pc_child *p) {
    if (!p->thread || ResumeThread(p->thread) == (DWORD)-1) return 0;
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

int32_t pc_ex_reap(pc_child *p) {
    if (WaitForSingleObject(p->process, 0) != WAIT_OBJECT_0) return 0;
    if (p->console) {
        // ClosePseudoConsole may synchronously flush output. Its reader is
        // the authority loop, so let that loop drain while the close runs.
        p->closing = CreateThread(NULL, 65536, shutdown_console, p->console, 0, NULL);
        if (!p->closing) return 0;
        p->console = NULL;
    }
    return 1;
}

void pc_ex_close(pc_child *p) {
    if (!p) return;
    if (p->job && p->process) {
        pc_ex_signal(p, 9);
        WaitForSingleObject(p->process, 1000);
    }
    if (p->writer) {
        InterlockedExchange(&p->stopping, 1);
        SetEvent(p->write_ready);
        while (WaitForSingleObject(p->writer, 10) == WAIT_TIMEOUT) CancelSynchronousIo(p->writer);
        pc_close_handle(&p->writer);
    }
    pc_close_handle(&p->write_ready);
    pc_close_handle(&p->input);
    pc_close_handle(&p->output);
    pc_close_handle(&p->errors);
    if (p->console) ClosePseudoConsole(p->console);
    if (p->closing) {
        WaitForSingleObject(p->closing, INFINITE);
        pc_close_handle(&p->closing);
    }
    pc_capture_stop(p->capture);
    pc_close_handle(&p->thread);
    pc_close_handle(&p->process);
    pc_close_handle(&p->job);
    SecureZeroMemory(p, sizeof(*p));
    free(p);
}

int64_t pc_ex_spawn(const uint8_t *bytes, size_t size, uint64_t argc, uint64_t envc,
                    uint8_t mode, uint16_t cols, uint16_t rows, uint8_t gated) {
    pc_launch a;
    if (!pc_arguments(&a, bytes, size, argc, envc)) return 0;
    wchar_t *job = pc_wide(a.job), *cwd = pc_wide(a.cwd);
    wchar_t *cmd = pc_command(&a), *env = pc_environment(&a);
    free(a.argv);
    pc_child *p = calloc(1, sizeof(*p));
    HANDLE in = NULL, out = NULL, err = NULL;
    LPPROC_THREAD_ATTRIBUTE_LIST attrs = NULL;
    BOOL initialized = FALSE;
    DWORD flags = EXTENDED_STARTUPINFO_PRESENT | CREATE_UNICODE_ENVIRONMENT | CREATE_SUSPENDED;
    STARTUPINFOEXW si = {0};
    si.StartupInfo.cb = sizeof(si);
    si.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
    int success = 0, reserved = 0;
    if (!p || !job || !cwd || !cmd || !env || !*job) goto done;
    SetLastError(ERROR_SUCCESS);
    p->job = CreateJobObjectW(NULL, job);
    // Never set limits on, resume, or terminate a job that we did not create.
    if (!p->job || GetLastError() == ERROR_ALREADY_EXISTS) goto done;
    reserved = 1;
    p->capture = pc_capture(p->job);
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
    if (!(p->ticks = pc_creation(p->process))) goto done;
    p->write_ready = CreateEventW(NULL, FALSE, FALSE, NULL);
    if (!p->write_ready || !(p->writer = CreateThread(NULL, 65536, write_input, p, 0, NULL))) goto done;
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
    if (!success) { pc_ex_close(p); return reserved ? -1 : 0; }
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
    if (!n) return -2;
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
    if (WaitForSingleObject(p->process, 0) != WAIT_OBJECT_0) return 0;
    return pc_all_ended(p->capture);
}

void pc_ex_wait(pc_child *p, int32_t input, int32_t writing, int32_t timeout) {
    (void)p; (void)input; (void)writing;
    Sleep(timeout > 1 ? 1 : (DWORD)timeout);
}

int32_t pc_ex_stop(pc_child *p, int32_t number) {
    pc_ex_signal(p, number);
    return 1;
}
