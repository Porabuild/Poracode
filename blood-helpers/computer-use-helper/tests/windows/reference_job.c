// Verification only. The unmodified Rust backend prewarms Get-StartApps
// on a detached thread. Its PowerShell process can retain the host's pipe
// ends even after the host has returned success. Bound descendants to this
// invocation without reading or writing any of the stream being compared.
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <stdlib.h>
#include <string.h>
#include <wchar.h>

static int run(HANDLE job) {
    wchar_t path[32768];
    const wchar_t name[] = L"poracode-computer-use.exe";
    DWORD count = GetModuleFileNameW(NULL, path, ARRAYSIZE(path));
    if (!count || count >= ARRAYSIZE(path)) return 86;
    wchar_t *base = wcsrchr(path, L'\\');
    if (!base) return 86;
    ++base;
    if ((size_t)(base - path) + ARRAYSIZE(name) > ARRAYSIZE(path)) return 86;
    memcpy(base, name, sizeof(name));

    // Assign the job before the first instruction can create a child. Only
    // this fixture's process tree belongs to the job. The job handle itself
    // is not inheritable.
    STARTUPINFOW start = {0};
    start.cb = sizeof(start);
    start.dwFlags = STARTF_USESTDHANDLES;
    start.hStdInput = GetStdHandle(STD_INPUT_HANDLE);
    start.hStdOutput = GetStdHandle(STD_OUTPUT_HANDLE);
    start.hStdError = GetStdHandle(STD_ERROR_HANDLE);
    HANDLE stdio[] = {start.hStdInput, start.hStdOutput, start.hStdError};
    for (size_t j = 0; j < ARRAYSIZE(stdio); ++j) {
        if (stdio[j] && stdio[j] != INVALID_HANDLE_VALUE &&
            !SetHandleInformation(stdio[j], HANDLE_FLAG_INHERIT, HANDLE_FLAG_INHERIT))
            return 86;
    }
    PROCESS_INFORMATION process = {0};
    // The executable path is fixed to our frozen sibling. Preserve the
    // caller's arguments verbatim without parsing them through a shell.
    LPWSTR command = _wcsdup(GetCommandLineW());
    if (!command) return 86;
    BOOL ok = CreateProcessW(path, command, NULL, NULL, TRUE, CREATE_NO_WINDOW | CREATE_SUSPENDED, NULL, NULL,
                             &start, &process);
    free(command);
    if (!ok) return 86;
    DWORD status = 86;
    if (!AssignProcessToJobObject(job, process.hProcess) || ResumeThread(process.hThread) == (DWORD)-1) {
        TerminateProcess(process.hProcess, 86);
        WaitForSingleObject(process.hProcess, INFINITE);
    } else if (WaitForSingleObject(process.hProcess, INFINITE) == WAIT_OBJECT_0) {
        if (!GetExitCodeProcess(process.hProcess, &status)) status = 86;
    }
    CloseHandle(process.hThread);
    CloseHandle(process.hProcess);
    return (int)status;
}

int main(void) {
    HANDLE job = CreateJobObjectW(NULL, NULL);
    if (!job) return 86;
    JOBOBJECT_EXTENDED_LIMIT_INFORMATION limits = {0};
    limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
    int result = 86;
    if (SetInformationJobObject(job, JobObjectExtendedLimitInformation, &limits, sizeof(limits)))
        result = run(job);
    CloseHandle(job);
    return result;
}
