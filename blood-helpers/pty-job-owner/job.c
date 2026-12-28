// Win32 calls of the job owner. Failures are negative system error codes.
// UPSTREAM(blood/static-msvc-crt): match the static CRT that windows_release.py selects.
#undef _DLL
#ifndef _WIN32_WINNT
#define _WIN32_WINNT 0x0A00
#endif
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <stddef.h>
#include <stdint.h>

static int64_t failure(void) {
    DWORD error = GetLastError();
    return error ? -(int64_t)error : -(int64_t)ERROR_GEN_FAILURE;
}

static HANDLE handle(int64_t value) { return (HANDLE)(intptr_t)value; }

int64_t pc_jo_open(uint32_t access, uint32_t pid) {
    HANDLE process = OpenProcess(access, FALSE, pid);
    return process ? (int64_t)(intptr_t)process : failure();
}

// The last handle to this job ends every process in it.
int64_t pc_jo_create(void) {
    HANDLE job = CreateJobObjectW(NULL, NULL);
    if (!job) return failure();
    JOBOBJECT_EXTENDED_LIMIT_INFORMATION limits = {0};
    limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
    if (SetInformationJobObject(job, JobObjectExtendedLimitInformation, &limits, sizeof(limits))) return (int64_t)(intptr_t)job;
    int64_t error = failure();
    CloseHandle(job);
    return error;
}

int32_t pc_jo_running(int64_t process) { return WaitForSingleObject(handle(process), 0) == WAIT_TIMEOUT; }

int64_t pc_jo_birth(int64_t process) {
    FILETIME created, exited, kernel, user;
    if (!GetProcessTimes(handle(process), &created, &exited, &kernel, &user)) return failure();
    return (int64_t)(((uint64_t)created.dwHighDateTime << 32) | created.dwLowDateTime);
}

int64_t pc_jo_assign(int64_t job, int64_t process) { return AssignProcessToJobObject(handle(job), handle(process)) ? 0 : failure(); }

// End every process, then wait until the kernel counts none.
int64_t pc_jo_retire(int64_t job) {
    if (!TerminateJobObject(handle(job), ERROR_CANCELLED)) return failure();
    for (;;) {
        JOBOBJECT_BASIC_ACCOUNTING_INFORMATION count;
        if (!QueryInformationJobObject(handle(job), JobObjectBasicAccountingInformation, &count, sizeof(count), NULL)) return failure();
        if (!count.ActiveProcesses) return 0;
        Sleep(5);
    }
}

static DWORD WINAPI follow_parent(void *parent) {
    WaitForSingleObject(parent, INFINITE);
    ExitProcess(1);
}

// Takes the handle. This process does not outlive the parent.
int64_t pc_jo_follow(int64_t parent) {
    HANDLE thread = CreateThread(NULL, 65536, follow_parent, handle(parent), 0, NULL);
    if (!thread) return failure();
    CloseHandle(thread);
    return 0;
}

void pc_jo_close(int64_t value) { CloseHandle(handle(value)); }

// Without a standard output there is nobody to tell, which is no failure.
int64_t pc_jo_write(const uint8_t *data, size_t size) {
    HANDLE out = GetStdHandle(STD_OUTPUT_HANDLE);
    if (!out || out == INVALID_HANDLE_VALUE) return 0;
    while (size) {
        DWORD count = 0;
        if (!WriteFile(out, data, (DWORD)size, &count, NULL)) return GetLastError() == ERROR_INVALID_HANDLE ? 0 : failure();
        if (!count) return -(int64_t)ERROR_WRITE_FAULT;
        data += count;
        size -= count;
    }
    return 0;
}

int64_t pc_jo_error(uint32_t code, uint8_t *out, size_t cap) {
    wchar_t text[1024];
    DWORD count = FormatMessageW(FORMAT_MESSAGE_FROM_SYSTEM | FORMAT_MESSAGE_IGNORE_INSERTS, NULL, code, 0, text, 1024, NULL);
    while (count && (text[count - 1] == L'\n' || text[count - 1] == L'\r' || text[count - 1] == L' ')) --count;
    int size = count ? WideCharToMultiByte(CP_UTF8, 0, text, (int)count, (char *)out, (int)cap, NULL, NULL) : 0;
    return size;
}
