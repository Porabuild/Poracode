// Disposable stand-in for a reference that exits before catalog discovery.
// The child has no work beyond retaining both inherited pipe handles.
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <stdio.h>
#include <string.h>

int main(int argc, char **argv) {
    if (argc != 2) return 85;
    if (!strcmp(argv[1], "hold")) {
        Sleep(10000);
        return 0;
    }
    if (strcmp(argv[1], "fixture argument") || getchar() != 'q') return 85;
    wchar_t file[32768], cmd[] = L"fixture hold";
    DWORD count = GetModuleFileNameW(NULL, file, ARRAYSIZE(file));
    if (!count || count >= ARRAYSIZE(file)) return 85;
    STARTUPINFOW si = {0};
    si.cb = sizeof(si);
    si.dwFlags = STARTF_USESTDHANDLES;
    si.hStdInput = GetStdHandle(STD_INPUT_HANDLE);
    si.hStdOutput = GetStdHandle(STD_OUTPUT_HANDLE);
    si.hStdError = GetStdHandle(STD_ERROR_HANDLE);
    PROCESS_INFORMATION process = {0};
    if (!CreateProcessW(file, cmd, NULL, NULL, TRUE, CREATE_NO_WINDOW, NULL, NULL, &si, &process)) return 85;
    CloseHandle(process.hThread);
    CloseHandle(process.hProcess);
    fputs("reply", stdout);
    fputs("diagnostic", stderr);
    return 37;
}
