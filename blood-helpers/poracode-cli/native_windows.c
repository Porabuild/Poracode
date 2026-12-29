// Processes and notifications of Windows. See system.h.
#include "win32.h"
#include <tlhelp32.h>

int64_t pc_cli_own_pid(void) { return GetCurrentProcessId(); }

int64_t pc_cli_alive(uint32_t pid) {
    if (!pid) return 0;
    HANDLE process = OpenProcess(SYNCHRONIZE, FALSE, pid);
    if (!process) return GetLastError() != ERROR_INVALID_PARAMETER;
    int64_t alive = WaitForSingleObject(process, 0) != WAIT_OBJECT_0;
    CloseHandle(process);
    return alive;
}

int64_t pc_cli_parent(uint32_t pid) {
    HANDLE list = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
    if (list == INVALID_HANDLE_VALUE) return failed();
    PROCESSENTRY32W entry = {.dwSize = sizeof entry};
    int64_t found = -ERROR_NOT_FOUND;
    for (BOOL more = Process32FirstW(list, &entry); more; more = Process32NextW(list, &entry))
        if (entry.th32ProcessID == pid) { found = entry.th32ParentProcessID; break; }
    CloseHandle(list);
    return found;
}

int64_t pc_cli_image(uint32_t pid, uint8_t *out, size_t size) {
    HANDLE process = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, pid);
    if (!process) return failed();
    wchar_t *path = malloc(LONGEST * sizeof *path);
    DWORD count = LONGEST;
    int64_t code = path && QueryFullProcessImageNameW(process, 0, path, &count) ? give(path, count, out, size) : failed();
    free(path);
    CloseHandle(process);
    return code;
}

int64_t pc_cli_process(uint32_t pid, int64_t *facts, size_t count) { (void)pid; (void)facts; (void)count; return -ERROR_NOT_SUPPORTED; }

int64_t pc_cli_retired(uint32_t pid, uint64_t wait_ms) {
    HANDLE process = OpenProcess(SYNCHRONIZE, FALSE, pid);
    if (process) {
        DWORD ended = WaitForSingleObject(process, wait_ms > INT_MAX ? INT_MAX : (DWORD)wait_ms);
        CloseHandle(process);
        return ended != WAIT_OBJECT_0;
    }
    ULONGLONG start = GetTickCount64();
    while (pc_cli_alive(pid)) {
        ULONGLONG passed = GetTickCount64() - start;
        if (passed > wait_ms) return 1;
        Sleep(wait_ms - passed < 100 ? (DWORD)(wait_ms - passed) : 100);
    }
    return 0;
}

int64_t pc_cli_account(uint8_t *out, size_t size) { (void)out; (void)size; return -1; }

int64_t pc_cli_route(uint32_t address, uint16_t port, uint8_t *out, size_t size) {
    WSADATA data;
    int code = WSAStartup(MAKEWORD(2, 2), &data);
    if (code) return -code;
    struct sockaddr_in own = {.sin_family = AF_INET}, remote = {.sin_family = AF_INET};
    int len = sizeof own;
    char shown[INET_ADDRSTRLEN];
    remote.sin_addr.s_addr = htonl(address);
    remote.sin_port = htons(port);
    SOCKET item = socket(AF_INET, SOCK_DGRAM, 0);
    int64_t result = -WSAENOTSOCK;
    if (item != INVALID_SOCKET) {
        if (!bind(item, (struct sockaddr *)&own, sizeof own) && !connect(item, (struct sockaddr *)&remote, sizeof remote) &&
            !getsockname(item, (struct sockaddr *)&own, &len) && inet_ntop(AF_INET, &own.sin_addr, shown, sizeof shown)) {
            size_t count = strlen(shown);
            if (count <= size) { memcpy(out, shown, count); result = (int64_t)count; }
        } else result = -(int64_t)WSAGetLastError();
        closesocket(item);
    }
    WSACleanup();
    return result;
}

int64_t pc_cli_watch_open(const uint8_t *path, size_t len) {
    wchar_t *folder = path_of(path, len);
    if (!folder) return failed();
    HANDLE watch = FindFirstChangeNotificationW(folder, FALSE, FILE_NOTIFY_CHANGE_FILE_NAME | FILE_NOTIFY_CHANGE_SIZE | FILE_NOTIFY_CHANGE_LAST_WRITE);
    int64_t code = handle(watch);
    free(folder);
    return code;
}

int64_t pc_cli_watch_wait(int64_t watch, uint32_t wait_ms) {
    if (WaitForSingleObject(item_of(watch), wait_ms) != WAIT_OBJECT_0) return 0;
    FindNextChangeNotification(item_of(watch));
    return 1;
}

int64_t pc_cli_watch_close(int64_t watch) { return FindCloseChangeNotification(item_of(watch)) ? 0 : failed(); }

// Whether this x64 program runs on a machine with an ARM processor.
int64_t pc_cli_emulated(void) {
    USHORT own = 0, machine = 0;
    return IsWow64Process2(GetCurrentProcess(), &own, &machine) && machine == IMAGE_FILE_MACHINE_ARM64;
}

// Whether this terminal has the rights of an administrator.
int64_t pc_cli_elevated(void) {
    HANDLE token;
    TOKEN_ELEVATION found = {0};
    DWORD size = 0;
    if (!OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &token)) return 0;
    BOOL known = GetTokenInformation(token, TokenElevation, &found, sizeof found, &size);
    CloseHandle(token);
    return known && found.TokenIsElevated;
}

int64_t pc_cli_supported(void) {
#ifdef _M_X64
    return 1;
#else
    return 0;
#endif
}
