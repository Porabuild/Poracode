// UPSTREAM(blood/windows-pipe-write): use synchronous, nonblocking handles.
// UPSTREAM(blood/windows-child-exit): the linear Blood owner keeps the raw
// process handle and the job alive until both output streams are drained.
// Reuse the executor’s single implementation of Win32 quoting and the
// sorted Unicode environment block. The build stages these files together.
#include "argv_windows.c"
#include "receiver_windows.h"

typedef struct {
    DWORD pid;
    HANDLE job, process, input, output, errors;
    pc_receiver *readers[RECEIVERS];
} pc_provider;

static int64_t last_error(void) {
    DWORD error = GetLastError();
    return -(int64_t)(error ? error : ERROR_INVALID_PARAMETER);
}

void pc_sup_kill(pc_provider *p) {
    TerminateJobObject(p->job, 1);
}

void pc_sup_close(pc_provider *p) {
    if (!p) return;
    if (p->process) pc_sup_kill(p);
    stop_receivers(p->readers);
    pc_close_handle(&p->input);
    pc_close_handle(&p->output);
    pc_close_handle(&p->errors);
    pc_close_handle(&p->process);
    pc_close_handle(&p->job);
    free(p);
}

static HANDLE diagnostic_stream(void) {
    HANDLE source = GetStdHandle(STD_ERROR_HANDLE);
    if (!source || source == INVALID_HANDLE_VALUE) {
        return CreateFileW(L"NUL", GENERIC_WRITE, FILE_SHARE_READ | FILE_SHARE_WRITE,
                           NULL, OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, NULL);
    }
    HANDLE copy = NULL, self = GetCurrentProcess();
    if (!DuplicateHandle(self, source, self, &copy, 0, FALSE, DUPLICATE_SAME_ACCESS)) return NULL;
    return copy;
}

// A kernel job attribute binds every descendant from creation. Only the
// three selected stdio handles may cross the process boundary.
enum streams { INHERIT_ERRORS, CAPTURE_ALL, PROBE };

static int64_t start(pc_provider *p, wchar_t *cmd, wchar_t *cwd, wchar_t *env, uint8_t streams) {
    HANDLE handles[3] = {NULL, NULL, NULL};
    SIZE_T length = 0;
    STARTUPINFOEXW si = {0};
    si.StartupInfo.cb = sizeof(si);
    si.StartupInfo.dwFlags = STARTF_USESTDHANDLES | STARTF_USESHOWWINDOW;
    si.StartupInfo.wShowWindow = SW_HIDE;
    JOBOBJECT_EXTENDED_LIMIT_INFORMATION limits = {0};
    limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
    DWORD mode = PIPE_READMODE_BYTE | PIPE_NOWAIT;
    DWORD flags = EXTENDED_STARTUPINFO_PRESENT | CREATE_UNICODE_ENVIRONMENT;
    flags |= streams == PROBE ? DETACHED_PROCESS : (CREATE_NO_WINDOW | CREATE_NEW_PROCESS_GROUP);
    PROCESS_INFORMATION process = {0};
    int initialized = 0;
    int64_t result = 0;
    p->job = CreateJobObjectW(NULL, NULL);
    if (!p->job || !SetInformationJobObject(p->job, JobObjectExtendedLimitInformation, &limits, sizeof(limits))) goto done;
    if (!CreatePipe(&p->output, &handles[1], NULL, 65536)) goto done;
    if (streams == PROBE) {
        handles[0] = CreateFileW(L"NUL", GENERIC_READ, FILE_SHARE_READ | FILE_SHARE_WRITE,
                                 NULL, OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, NULL);
        if (handles[0] == INVALID_HANDLE_VALUE) goto done;
        handles[2] = CreateFileW(L"NUL", GENERIC_WRITE, FILE_SHARE_READ | FILE_SHARE_WRITE,
                                 NULL, OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, NULL);
        if (handles[2] == INVALID_HANDLE_VALUE) goto done;
    } else {
        if (!CreatePipe(&handles[0], &p->input, NULL, 16384) ||
            !SetNamedPipeHandleState(p->input, &mode, NULL, NULL)) goto done;
        if (streams == CAPTURE_ALL) {
            if (!CreatePipe(&p->errors, &handles[2], NULL, 8192)) goto done;
        } else {
            handles[2] = diagnostic_stream();
            if (!handles[2] || handles[2] == INVALID_HANDLE_VALUE) goto done;
        }
    }
    for (size_t i = 0; i < 3; ++i) {
        if (!SetHandleInformation(handles[i], HANDLE_FLAG_INHERIT, HANDLE_FLAG_INHERIT)) goto done;
    }
    si.StartupInfo.hStdInput = handles[0];
    si.StartupInfo.hStdOutput = handles[1];
    si.StartupInfo.hStdError = handles[2];
    InitializeProcThreadAttributeList(NULL, 2, 0, &length);
    if (!length || !(si.lpAttributeList = malloc(length))) goto done;
    if (!InitializeProcThreadAttributeList(si.lpAttributeList, 2, 0, &length)) goto done;
    initialized = 1;
    if (!UpdateProcThreadAttribute(si.lpAttributeList, 0, PROC_THREAD_ATTRIBUTE_JOB_LIST,
                                   &p->job, sizeof(HANDLE), NULL, NULL) ||
        !UpdateProcThreadAttribute(si.lpAttributeList, 0, PROC_THREAD_ATTRIBUTE_HANDLE_LIST,
                                   handles, sizeof(handles), NULL, NULL)) goto done;
    if (!CreateProcessW(NULL, cmd, NULL, NULL, TRUE, flags, env, cwd, &si.StartupInfo, &process)) goto done;
    p->pid = process.dwProcessId;
    p->process = process.hProcess;
    CloseHandle(process.hThread);
    result = (int64_t)(intptr_t)p;
done:
    if (!result) result = last_error();
    if (initialized) DeleteProcThreadAttributeList(si.lpAttributeList);
    free(si.lpAttributeList);
    for (size_t i = 0; i < 3; ++i) pc_close_handle(&handles[i]);
    return result;
}

int64_t pc_sup_launch(const uint8_t *bytes, size_t size, uint64_t argc, uint64_t envc,
                      uint8_t streams, uint8_t inherit_env) {
    pc_launch a;
    if (streams > PROBE || (inherit_env && streams != PROBE)) return -(int64_t)ERROR_INVALID_PARAMETER;
    if (!pc_arguments(&a, bytes, size, argc, envc)) return -(int64_t)ERROR_INVALID_PARAMETER;
    wchar_t *cmd = pc_command(&a), *cwd = pc_wide(a.cwd), *env = pc_environment(&a);
    free(a.argv);
    pc_provider *p = calloc(1, sizeof(*p));
    int64_t result = -(int64_t)ERROR_INVALID_PARAMETER;
    if (p && cmd && cwd && (*cwd || streams == PROBE) && env) {
        result = start(p, cmd, *cwd ? cwd : NULL, inherit_env ? NULL : env, streams);
    }
    if (result <= 0) pc_sup_close(p);
    free(cmd);
    free(cwd);
    free(env);
    return result;
}

uint32_t pc_sup_pid(const pc_provider *p) { return p->pid; }

int64_t pc_sup_status(const pc_provider *p) {
    DWORD code;
    DWORD status = WaitForSingleObject(p->process, 0);
    if (status == WAIT_TIMEOUT) return -1;
    if (status != WAIT_OBJECT_0 || !GetExitCodeProcess(p->process, &code)) return -2;
    return code;
}

void pc_sup_end(pc_provider *p) { pc_close_handle(&p->input); }

int64_t pc_sup_write(pc_provider *p, const uint8_t *data, size_t size) {
    if (!p->input) return -(int64_t)ERROR_BROKEN_PIPE;
    DWORD sent = 0;
    DWORD take = size > 16384 ? 16384 : (DWORD)size;
    // The byte pipe may report a short success including zero. The caller
    // retains the remaining span and continues reading stdout and stderr.
    return WriteFile(p->input, data, take, &sent, NULL) ? (int64_t)sent : last_error();
}

int64_t pc_sup_peek(pc_provider *p, uint8_t errors, uint32_t ms) {
    HANDLE pipe = errors ? p->errors : p->output;
    if (!pipe) return 0;
    pc_receiver **slot = &p->readers[errors ? CHILD_ERRORS : CHILD_OUTPUT];
    if (!*slot || !(*slot)->armed) {
        // The owner can read an already available burst directly. Never
        // peek on a handle while a synchronous read is outstanding.
        DWORD available = 0;
        if (!PeekNamedPipe(pipe, NULL, 0, NULL, &available, NULL)) return read_result(GetLastError());
        if (available) return available;
        if (!ms) return -(int64_t)ERROR_SEM_TIMEOUT;
        if (!arm_receiver(slot, pipe)) return last_error();
    }
    return pending_bytes(*slot, ms);
}

int64_t pc_sup_read(pc_provider *p, uint8_t errors, uint8_t *out, size_t size) {
    pc_receiver *r = p->readers[errors ? CHILD_ERRORS : CHILD_OUTPUT];
    if (r && r->armed) return consume_receiver(r, out, size);
    HANDLE pipe = errors ? p->errors : p->output;
    DWORD count = 0;
    // The linear owner is the sole reader. Never ask for more than peeked.
    return ReadFile(pipe, out, (DWORD)size, &count, NULL) ? (int64_t)count : read_result(GetLastError());
}

// Only the dedicated framed service consumes host input, after bootstrap.
// Neither host input nor a pending child read waits for the other to finish.
int64_t pc_sup_host_read(pc_provider *p, uint8_t *out, size_t size) {
    if (!size) return -1;
    pc_receiver **slot = &p->readers[HOST_INPUT];
    HANDLE source = GetStdHandle(STD_INPUT_HANDLE);
    // Keep an already available burst on the same thread. A dormant worker
    // cannot consume bytes between this peek and read.
    if ((!*slot || !(*slot)->armed) && GetFileType(source) == FILE_TYPE_PIPE) {
        DWORD available = 0;
        if (!PeekNamedPipe(source, NULL, 0, NULL, &available, NULL))
            return read_result(GetLastError()) == 0 ? 0 : -1;
        if (!available) return -2;
        DWORD take = size < available ? (DWORD)size : available;
        DWORD count = 0;
        if (!ReadFile(source, out, take, &count, NULL))
            return read_result(GetLastError()) == 0 ? 0 : -1;
        return count;
    }
    if (!arm_receiver(slot, source)) return -1;
    int64_t result = consume_receiver(*slot, out, size);
    if (result == -(int64_t)ERROR_SEM_TIMEOUT) return -2;
    return result < 0 ? -1 : result;
}

// UPSTREAM(blood/io-child-readiness): wake on requested streams and leader
// exit. PIPE_NOWAIT writers have no event of their own, so retry a short
// write after at most one timer tick. An idle reader has no periodic timer.
int32_t pc_sup_wait(pc_provider *p, uint32_t interests, int32_t timeout_ms) {
    if (!p || timeout_ms < -1 || (interests & ~63u)) return -ERROR_INVALID_PARAMETER;
    const uint32_t bits[] = {1, 2, 16};
    HANDLE source[] = {p->output, p->errors, GetStdHandle(STD_INPUT_HANDLE)};
    HANDLE events[RECEIVERS + 1];
    DWORD count = 0;
    for (DWORD i = 0; i < RECEIVERS; ++i) {
        if (!(interests & bits[i])) continue;
        if (!source[i]) return 1;
        if (!arm_receiver(&p->readers[i], source[i])) return (int32_t)last_error();
        events[count++] = p->readers[i]->ready;
    }
    if (interests & 8) events[count++] = p->process;
    DWORD delay = timeout_ms < 0 ? INFINITE : (DWORD)timeout_ms;
    BOOL retry = (interests & (4 | 32)) != 0;
    if (retry && delay > 1) delay = 1;
    if (!count) {
        if (delay == INFINITE) return -ERROR_INVALID_PARAMETER;
        if (delay) Sleep(delay);
        return retry;
    }
    DWORD result = WaitForMultipleObjects(count, events, FALSE, delay);
    if (result == WAIT_FAILED) return (int32_t)last_error();
    return result == WAIT_TIMEOUT ? retry : 1;
}

int32_t pc_sup_file_exists(const uint8_t *path, size_t size) {
    char *utf8 = malloc(size + 1);
    if (!utf8) return 0;
    memcpy(utf8, path, size);
    utf8[size] = '\0';
    wchar_t *wide = pc_wide(utf8);
    free(utf8);
    if (!wide) return 0;
    DWORD attrs = GetFileAttributesW(wide);
    free(wide);
    return attrs != INVALID_FILE_ATTRIBUTES && (attrs & FILE_ATTRIBUTE_DIRECTORY) == 0 ? 1 : 0;
}
