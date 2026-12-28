// Programs on Windows. See system.h. The caller passes the complete command
// line as the only entry of the arguments, and the program as a path.
#include "win32.h"

static wchar_t *wide_block(const uint8_t *data, size_t len, int *chars) {
    *chars = len ? MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, (const char *)data, (int)len, NULL, 0) : 0;
    wchar_t *out = calloc((size_t)*chars + 1, sizeof *out);
    if (out && *chars) MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, (const char *)data, (int)len, out, *chars);
    return out;
}

static int by_name(const void *a, const void *b) {
    const wchar_t *left = *(wchar_t *const *)a, *right = *(wchar_t *const *)b;
    size_t left_len = wcscspn(left + 1, L"=") + 1, right_len = wcscspn(right + 1, L"=") + 1;
    return CompareStringOrdinal(left, (int)left_len, right, (int)right_len, TRUE) - CSTR_EQUAL;
}

// This environment with changes, sorted the way that the system expects it.
static wchar_t *surroundings(const uint8_t *data, size_t len, int clear) {
    int chars = 0;
    wchar_t *changes = wide_block(data, len, &chars), *own = clear ? NULL : GetEnvironmentStringsW(), *out = NULL, **list = NULL;
    size_t most = 0, used = 0, total = 1;
    for (wchar_t *at = own; at && *at; at += wcslen(at) + 1) ++most;
    for (int i = 0; i < chars; ++i) most += !changes[i];
    if (changes) list = calloc(most + 1, sizeof *list);
    if (list) {
        for (wchar_t *at = own; at && *at; at += wcslen(at) + 1) {
            size_t name = wcscspn(at + 1, L"=") + 1;
            int changed = 0;
            for (int i = 0; i < chars && !changed; i += (int)wcslen(changes + i) + 1) {
                size_t other = wcscspn(changes + i, L"=");
                changed = CompareStringOrdinal(at, (int)name, changes + i, (int)other, TRUE) == CSTR_EQUAL;
            }
            if (!changed) list[used++] = at;
        }
        for (int i = 0; i < chars; i += (int)wcslen(changes + i) + 1) if (wcschr(changes + i, L'=')) list[used++] = changes + i;
        qsort(list, used, sizeof *list, by_name);
        for (size_t i = 0; i < used; ++i) total += wcslen(list[i]) + 1;
        out = calloc(total + 1, sizeof *out);
        for (size_t i = 0, at = 0; out && i < used; ++i) {
            size_t count = wcslen(list[i]) + 1;
            memcpy(out + at, list[i], count * sizeof *out);
            at += count;
        }
    }
    free(list);
    free(changes);
    if (own) FreeEnvironmentStringsW(own);
    if (!out) SetLastError(ERROR_NOT_ENOUGH_MEMORY);
    return out;
}

static HANDLE inherited(DWORD which) {
    HANDLE own = GetStdHandle(which), copy = NULL;
    if (own && own != INVALID_HANDLE_VALUE)
        DuplicateHandle(GetCurrentProcess(), own, GetCurrentProcess(), &copy, 0, TRUE, DUPLICATE_SAME_ACCESS);
    return copy;
}

int64_t pc_cli_spawn(const uint8_t *program, size_t program_len, const uint8_t *args, size_t args_len,
                     const uint8_t *env, size_t env_len, uint8_t clear, const uint8_t *folder, size_t folder_len,
                     const uint8_t *streams, size_t stream_count, uint8_t group, uint32_t creation,
                     int64_t *handles, size_t handle_count) {
    static const DWORD which[3] = {STD_INPUT_HANDLE, STD_OUTPUT_HANDLE, STD_ERROR_HANDLE};
    (void)group;
    if (stream_count != 3 || handle_count < 4 || !args_len) return -ERROR_INVALID_PARAMETER;
    SECURITY_ATTRIBUTES shared = {sizeof shared, NULL, TRUE};
    HANDLE theirs[3] = {0}, ours[3] = {0}, passed[3];
    SIZE_T passed_count = 0, size = 0;
    STARTUPINFOEXW start = {.StartupInfo = {.cb = sizeof start, .dwFlags = STARTF_USESTDHANDLES}};
    PROCESS_INFORMATION child = {0};
    int64_t code = 0;
    int unused;
    wchar_t *path = wide(program, program_len), *line = wide_block(args, args_len, &unused), *where = wide(folder, folder_len);
    wchar_t *block = env_len || clear ? surroundings(env, env_len, clear) : NULL;
    if (!path || !line || !where || ((env_len || clear) && !block)) code = failed();
    for (int i = 0; i < 3 && !code; ++i) {
        handles[i] = -1;
        if (streams[i] == STREAM_NULL) {
            theirs[i] = CreateFileW(L"NUL", i ? GENERIC_WRITE : GENERIC_READ, SHARE_ALL, &shared, OPEN_EXISTING, 0, NULL);
            if (theirs[i] == INVALID_HANDLE_VALUE) { theirs[i] = NULL; code = failed(); }
        } else if (streams[i] == STREAM_PIPE) {
            // The buffer takes the largest request at once.
            HANDLE from, to;
            if (!CreatePipe(&from, &to, NULL, 131072)) { code = failed(); break; }
            theirs[i] = i ? to : from;
            ours[i] = i ? from : to;
            if (!SetHandleInformation(theirs[i], HANDLE_FLAG_INHERIT, HANDLE_FLAG_INHERIT)) code = failed();
        } else theirs[i] = inherited(which[i]);
        if (theirs[i]) passed[passed_count++] = theirs[i];
    }
    if (!code) {
        start.StartupInfo.hStdInput = theirs[0];
        start.StartupInfo.hStdOutput = theirs[1];
        start.StartupInfo.hStdError = theirs[2];
        // Only the three streams reach the child, never another pipe of this process.
        InitializeProcThreadAttributeList(NULL, 1, 0, &size);
        start.lpAttributeList = malloc(size);
        if (!start.lpAttributeList || !InitializeProcThreadAttributeList(start.lpAttributeList, 1, 0, &size)) {
            code = failed();
            free(start.lpAttributeList);
            start.lpAttributeList = NULL;
        } else if (passed_count && !UpdateProcThreadAttribute(start.lpAttributeList, 0, PROC_THREAD_ATTRIBUTE_HANDLE_LIST, passed,
                                                              passed_count * sizeof *passed, NULL, NULL)) code = failed();
    }
    if (!code && !CreateProcessW(path, line, NULL, NULL, passed_count != 0, creation | CREATE_UNICODE_ENVIRONMENT | EXTENDED_STARTUPINFO_PRESENT,
                                 block, folder_len ? where : NULL, &start.StartupInfo, &child)) code = failed();
    if (start.lpAttributeList) { DeleteProcThreadAttributeList(start.lpAttributeList); free(start.lpAttributeList); }
    for (int i = 0; i < 3; ++i) {
        if (theirs[i]) CloseHandle(theirs[i]);
        if (ours[i] && code) CloseHandle(ours[i]);
        else if (ours[i]) handles[i] = (int64_t)(intptr_t)ours[i];
    }
    free(path); free(line); free(where); free(block);
    if (code) return code;
    CloseHandle(child.hThread);
    handles[3] = child.dwProcessId;
    return (int64_t)(intptr_t)child.hProcess;
}

int64_t pc_cli_replace(const uint8_t *program, size_t program_len, const uint8_t *args, size_t args_len, const uint8_t *env, size_t env_len) {
    (void)program; (void)program_len; (void)args; (void)args_len; (void)env; (void)env_len;
    return -ERROR_NOT_SUPPORTED;
}

int64_t pc_cli_ready(const int64_t *files, size_t count, uint32_t wait_ms) {
    ULONGLONG start = GetTickCount64();
    if (count > 62) return -ERROR_INVALID_PARAMETER;
    for (;;) {
        int64_t found = 0;
        for (size_t i = 0; i < count; ++i) {
            DWORD available = 0;
            // A failure is an end, which the next read reports.
            if (!PeekNamedPipe(item_of(files[i]), NULL, 0, NULL, &available, NULL) || available) found |= (int64_t)1 << i;
        }
        ULONGLONG passed = GetTickCount64() - start;
        if (found || passed >= wait_ms) return found;
        Sleep(wait_ms - passed > 4 ? 4 : (DWORD)(wait_ms - passed));
    }
}

int64_t pc_cli_wait(int64_t child, int64_t wait_ms, int64_t *status, size_t count) {
    DWORD code = 0;
    if (count < 3) return -ERROR_INVALID_PARAMETER;
    DWORD ended = WaitForSingleObject(item_of(child), wait_ms < 0 ? INFINITE : wait_ms > INT_MAX ? INT_MAX : (DWORD)wait_ms);
    if (ended == WAIT_TIMEOUT) return 0;
    if (ended != WAIT_OBJECT_0 || !GetExitCodeProcess(item_of(child), &code)) return failed();
    CloseHandle(item_of(child));
    status[0] = code;
    status[1] = status[2] = 0;
    return 1;
}

int64_t pc_cli_kill(int64_t child) { return TerminateProcess(item_of(child), 1) ? 0 : failed(); }

static volatile LONG forwarded;

static BOOL WINAPI forward(DWORD event) {
    if (event != CTRL_C_EVENT && event != CTRL_BREAK_EVENT) return FALSE;
    // The child leads its own group, so the event reaches it and not this process.
    if (forwarded) GenerateConsoleCtrlEvent(CTRL_BREAK_EVENT, (DWORD)forwarded);
    return TRUE;
}

int64_t pc_cli_forward_start(void) { return SetConsoleCtrlHandler(forward, TRUE) ? 0 : failed(); }
void pc_cli_forward_to(uint32_t pid) { InterlockedExchange(&forwarded, (LONG)pid); }
